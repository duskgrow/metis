import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import type {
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
      key?: string;
      code?: string;
      clientX?: number;
      clientY?: number;
    } = {},
  ) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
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
        get: (_t, prop) => {
          if (typeof prop !== "string") return undefined;
          const attr = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
          return this.attrs.get(attr);
        },
        set: (_t, prop, val) => {
          if (typeof prop !== "string") return false;
          const attr = `data-${prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
          this.attrs.set(attr, String(val));
          return true;
        },
      },
    );
  }

  get className(): string {
    return this.attrs.get("class") ?? "";
  }

  set className(v: string) {
    this.attrs.set("class", v);
  }

  get id(): string {
    return this.attrs.get("id") ?? "";
  }

  set id(v: string) {
    this.attrs.set("id", v);
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    if (name === "value") this.value = String(value);
    if (name === "disabled") this.disabled = true;
    if (name === "tabindex") this.tabIndex = Number(value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.has(name) ? this.attrs.get(name)! : null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === "disabled") this.disabled = false;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  matches(selector: string): boolean {
    return matchSelector(this, selector);
  }

  closest(selector: string): MiniElement | null {
    let cur: MiniElement | null = this;
    while (cur) {
      if (matchSelector(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (matchSelector(child, selector)) out.push(child);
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

  getBoundingClientRect() {
    return {
      left: 24,
      top: 40,
      right: 120,
      bottom: 66,
      width: 96,
      height: 26,
      x: 24,
      y: 40,
      toJSON: () => ({}),
    };
  }

  focus(): void {
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
      this.dispatchEvent(new MiniEvent("focus", { bubbles: false }));
      this.dispatchEvent(new MiniEvent("focusin", { bubbles: true }));
    }
  }

  blur(): void {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
      this.dispatchEvent(new MiniEvent("blur", { bubbles: false }));
    }
  }

  select(): void {}
  scrollIntoView(): void {}

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent(
      new MiniEvent("click", { bubbles: true, cancelable: true }),
    );
  }
}

class MiniText extends MiniNode {
  constructor(data: string, ownerDocument: MiniDocument | null) {
    super(3, "#text", ownerDocument);
    this.nodeValue = data;
  }
}

class MiniComment extends MiniNode {
  constructor(data: string, ownerDocument: MiniDocument | null) {
    super(8, "#comment", ownerDocument);
    this.nodeValue = data;
  }
}

class MiniDocumentFragment extends MiniNode {
  constructor(ownerDocument: MiniDocument | null) {
    super(11, "#document-fragment", ownerDocument);
  }
}

class MiniDocument extends MiniNode {
  readonly documentElement: MiniElement;
  readonly head: MiniElement;
  readonly body: MiniElement;
  activeElement: MiniElement;
  defaultView: MiniWindow | null = null;

  constructor() {
    super(9, "#document", null);
    this.documentElement = new MiniElement("html", this);
    this.head = new MiniElement("head", this);
    this.body = new MiniElement("body", this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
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

  createTextNode(text: string): MiniText {
    return new MiniText(text, this);
  }

  createComment(text: string): MiniComment {
    return new MiniComment(text, this);
  }

  createDocumentFragment(): MiniDocumentFragment {
    return new MiniDocumentFragment(this);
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
  readonly innerWidth = 1280;
  readonly innerHeight = 800;
  readonly navigator = { platform: "Linux x86_64", userAgent: "NodeTest" };
  readonly Node = MiniNode;
  readonly Element = MiniElement;
  readonly HTMLElement = MiniElement;
  readonly Event = MiniEvent;
  readonly HTMLIFrameElement = class HTMLIFrameElement {};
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
  private nextTimerId = 1;
  readonly setTimeout = (_fn: () => void, _delay = 0): number =>
    this.nextTimerId++;
  readonly clearTimeout = (_id: number): void => {};
  readonly setInterval = (_fn: () => void, _delay = 0): number =>
    this.nextTimerId++;
  readonly clearInterval = (_id: number): void => {};
  readonly requestAnimationFrame = (cb: (ts: number) => void) => {
    cb(0);
    return this.nextTimerId++;
  };
  readonly cancelAnimationFrame = () => {};
  readonly matchMedia = () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  readonly getSelection = () => ({
    rangeCount: 0,
    anchorNode: null,
    focusNode: null,
    anchorOffset: 0,
    focusOffset: 0,
  });

  constructor(doc: MiniDocument) {
    super();
    this.document = doc;
    doc.defaultView = this;
  }
}

function installMiniDom(): { win: MiniWindow; restore: () => void } {
  const doc = new MiniDocument();
  const win = new MiniWindow(doc);
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const patch = (key: string, value: unknown) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  };
  patch("window", win);
  patch("document", doc);
  patch("navigator", win.navigator);
  patch("HTMLElement", MiniElement);
  patch("Element", MiniElement);
  patch("Node", MiniNode);
  patch("Event", MiniEvent);
  patch("MouseEvent", MiniEvent);
  patch("KeyboardEvent", MiniEvent);
  patch("HTMLIFrameElement", win.HTMLIFrameElement);
  patch("localStorage", win.localStorage);
  patch("requestAnimationFrame", win.requestAnimationFrame);
  patch("cancelAnimationFrame", win.cancelAnimationFrame);
  patch("IS_REACT_ACT_ENVIRONMENT", true);
  patch("CSS", { escape: (s: string) => s.replace(/([^\w-])/g, "\\$1") });

  return {
    win,
    restore: () => {
      for (const [key, desc] of saved.entries()) {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

const bootDom = installMiniDom();
const React = (await import("react")).default;
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { TopBar } = await import("../renderer/components/TopBar.tsx");
const { Sidebar, effectiveWorkBinding, partitionIndependentSessions } =
  await import("../renderer/components/Sidebar.tsx");
const { buildSubagentForest } = await import(
  "../renderer/components/sidebar-subagent-utils.ts"
);
bootDom.restore();

function makeHost(overrides: Partial<HostNode> = {}): HostNode {
  return {
    id: "local",
    name: "nixos-desktop",
    isLocal: true,
    status: "online",
    lifecycle: "active",
    endpoint: "127.0.0.1:4190",
    projects: ["metis"],
    workspaceEntries: [
      {
        id: "ws-metis",
        project: "metis",
        cwd: "/work/metis",
        isGitRepo: true,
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
    hostName: "nixos-desktop",
    isRemote: false,
    project: "metis",
    workspaceId: "ws-metis",
    cwd: "/work/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    updatedAtMs: 1_000,
    telemetry: {
      hostName: "nixos-desktop",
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

function makeWork(
  id: WorkId,
  overrides: Partial<WorkRecordDto> = {},
): WorkRecordDto {
  return {
    id,
    title: `Work ${id}`,
    summary: "",
    status: "active",
    risk: "low",
    autonomy: "manual",
    cadence: "ad_hoc",
    parentId: null,
    workspaceMountId: null,
    traits: { workspaces: ["metis"] },
    expectedOutputs: [],
    acceptanceChecks: [],
    createdAt: "2026-12-27T00:00:00Z",
    updatedAt: "2026-12-27T00:00:00Z",
    ...overrides,
  } as unknown as WorkRecordDto;
}

function makeSnapshot(
  overrides: Partial<DesktopSnapshot> = {},
): DesktopSnapshot {
  return {
    fixture: "normal",
    isLiveMode: false,
    zoomFactor: 1,
    themePreference: "dark",
    defaultDensity: "comfortable",
    hiddenHostIds: [],
    effortByModel: {},
    modelCatalogByNode: {},
    providersByNode: {},
    mcpServersByNode: {},
    mcpCatalogByNode: {},
    externalEnginesByNode: {},
    quotaByNodeSource: {},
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
    workByNode: {},
    identityFingerprint: "test-fp",
    hubUrl: "",
    hubConnected: false,
    directNodes: [],
    settingsByNode: {},
    terminals: [],
    gitStatusByCwd: {},
    worktreesByRepo: {},
    lastUndoArchive: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. TopBar 5-Level Interactive Breadcrumb & Searchable Pickers
// ---------------------------------------------------------------------------

test("TopBar renders permanent 5-level breadcrumb with unified Compass root, single-machine icon-only host, pendingWorkId detach, inline rename, subagent role, and › searchable pickers", () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const workA = makeWork("wrk_uiux", { title: "界面UIUX优化", status: "active" });
  const workDone = makeWork("wrk_done", { title: "旧任务", status: "done" });
  const mainSession = makeSession("s-main", {
    title: "重构顶栏与侧栏",
    status: "idle",
  });
  const subSession = makeSession("s-sub", {
    title: "Explore TopBar",
    origin: "subagent",
    parentSessionId: "s-main",
    roleId: "explorer",
    roleName: "探索调研员",
  });
  const draftBound = makeSession("draft-work-1", {
    isDraft: true,
    pendingWorkId: workA.id,
    title: "新会话",
  });
  const indepSession = makeSession("s-indep", {
    title: "随手问答",
    status: "idle",
  });

  const snap = makeSnapshot({
    hosts: [
      makeHost({
        workspaceEntries: [
          {
            id: "ws-metis",
            project: "metis",
            cwd: "/work/metis",
            isGitRepo: true,
            pathExists: true,
          },
          {
            id: "ws-internal-chief",
            project: "chief",
            cwd: "/home/u/.metis/work/chief",
            isGitRepo: false,
            pathExists: true,
          },
        ],
      }),
    ],
    sessions: [mainSession, subSession, indepSession],
    activeSessionId: mainSession.id,
    workByNode: {
      local: {
        status: "ready",
        works: [workA, workDone],
        bridge: {
          connectedClusters: [],
          standaloneWorks: [],
          sessionBindings: { [mainSession.id]: workA.id },
          pendingInteractions: [],
        },
      },
    },
  });

  const events: string[] = [];
  const renderTopBar = (
    props: Partial<React.ComponentProps<typeof TopBar>>,
  ) => {
    act(() => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(TopBar, {
            snapshot: snap,
            activeSession: mainSession,
            canvasMode: "session",
            sidebarOpen: true,
            diffPanelOpen: false,
            terminalOpen: false,
            onToggleSidebar: () => {},
            onToggleDiffPanel: () => {},
            onToggleTerminal: () => {},
            onOpenCommandPalette: () => {},
            onSelectAttentionSession: (id) => events.push(`session:${id}`),
            onSelectWorkLedger: () => events.push("overview"),
            onSelectWorkId: (wid) => events.push(`work:${wid}`),
            onRenameSession: (sid, title) =>
              events.push(`rename:${sid}:${title}`),
            onDetachDraftWork: (sid) => events.push(`detach:${sid}`),
            onSelectProject: (p, h) => events.push(`project:${h}:${p}`),
            ...props,
          }),
        ),
      );
    });
  };

  try {
    // A. L0 work_ledger unscoped: [🧭 全局总览] with unified Compass icon
    renderTopBar({ canvasMode: "work_ledger", activeSession: null });
    const overviewBtn = container.querySelector(
      '[data-testid="topbar-crumb-overview"]',
    )!;
    assert.ok(overviewBtn);
    assert.ok(overviewBtn.textContent.includes("全局总览"));
    assert.ok(overviewBtn.querySelector(".lucide-compass"));
    assert.equal(container.querySelector('[data-testid="topbar-crumb-project"]'), null);

    // B. L2 work_item: [🧭] › [💻 icon only] › [metis] › [界面UIUX优化]
    renderTopBar({
      canvasMode: "work_item",
      activeSession: null,
      selectedWorkId: workA.id,
      selectedWorkHostId: "local",
    });
    const hostBtn = container.querySelector('[data-testid="topbar-crumb-host"]')!;
    assert.ok(hostBtn);
    assert.equal(
      hostBtn.textContent.trim(),
      "",
      "single-machine healthy host segment must show compact icon only (no hostname text)",
    );
    assert.equal(
      container.querySelector('[data-testid="topbar-crumb-project"]')?.textContent,
      "metis",
    );
    assert.ok(
      container
        .querySelector('[data-testid="topbar-crumb-work"]')
        ?.textContent.includes("界面UIUX优化"),
    );

    // C. L3 session (work-bound): 5 levels + inline rename + ›₂ whitelist picker
    renderTopBar({ canvasMode: "session", activeSession: mainSession });
    const sessionBtn = container.querySelector(
      '[data-testid="topbar-crumb-session"]',
    )!;
    assert.equal(sessionBtn.textContent, "重构顶栏与侧栏");

    // Clicking session title enters inline rename
    act(() => {
      sessionBtn.click();
    });
    const renameInput = container.querySelector(
      '[data-testid="topbar-crumb-rename-input"]',
    );
    assert.ok(renameInput, "clicking active non-draft session title must enter inline rename");

    // Clicking ›₂ project separator opens SearchablePickerPopover filtered by !isInternalMetisControlCwd
    const sepProj = container.querySelector(
      '[data-testid="topbar-crumb-sep-project"]',
    )!;
    act(() => {
      sepProj.click();
    });
    const projectPicker = win.document.querySelector(
      '[data-testid="topbar-picker-project"]',
    );
    assert.ok(projectPicker, "clicking ›₂ must open project SearchablePickerPopover");
    assert.ok(projectPicker.textContent.includes("metis"));
    assert.equal(
      projectPicker.textContent.includes("chief"),
      false,
      "project picker must exclude internal .metis/work/chief path",
    );

    // Clicking ›₃ work separator lists pinned 独立对话 + active works + done works
    const sepWork = container.querySelector(
      '[data-testid="topbar-crumb-sep-work"]',
    )!;
    act(() => {
      sepWork.click();
    });
    const workPicker = win.document.querySelector(
      '[data-testid="topbar-picker-work"]',
    );
    assert.ok(workPicker);
    assert.ok(workPicker.textContent.includes("独立对话"));
    assert.ok(workPicker.textContent.includes("界面UIUX优化"));
    assert.ok(workPicker.textContent.includes("旧任务"));

    // D. pendingWorkId draft shows Work title + compact × detach button
    renderTopBar({
      canvasMode: "session",
      activeSession: draftBound,
      snapshot: { ...snap, draftSession: draftBound, activeSessionId: null },
    });
    assert.ok(
      container
        .querySelector('[data-testid="topbar-crumb-work"]')
        ?.textContent.includes("界面UIUX优化"),
    );
    const detachBtn = container.querySelector(
      '[data-testid="topbar-crumb-detach-work"]',
    )!;
    assert.ok(detachBtn, "pendingWorkId draft must expose compact × detach button");
    act(() => {
      detachBtn.click();
    });
    assert.deepEqual(events, ["detach:draft-work-1"]);

    // E. Independent conversation shows 独立对话 at level 4
    renderTopBar({ canvasMode: "session", activeSession: indepSession });
    assert.equal(
      container.querySelector('[data-testid="topbar-crumb-work"]')?.textContent,
      "独立对话",
    );

    // F. Subagent session shows parent title + compact ↳ subagent role badge
    renderTopBar({ canvasMode: "session", activeSession: subSession });
    assert.equal(
      container.querySelector('[data-testid="topbar-crumb-session"]')?.textContent,
      "重构顶栏与侧栏",
    );
    const subBadge = container.querySelector(
      '[data-testid="topbar-crumb-subagent"]',
    )!;
    assert.ok(subBadge);
    assert.ok(subBadge.textContent.includes("↳"));
    assert.ok(subBadge.textContent.includes("探索调研员"));

    // G. Multi-machine host shows hostName text
    const multiSnap = makeSnapshot({
      hosts: [
        makeHost({ id: "local", name: "nixos-desktop", isLocal: true }),
        makeHost({ id: "gpu-box", name: "gpu-box", isLocal: false }),
      ],
      sessions: [
        makeSession("s-remote", {
          hostId: "gpu-box",
          hostName: "gpu-box",
          isRemote: true,
        }),
      ],
    });
    renderTopBar({
      snapshot: multiSnap,
      canvasMode: "session",
      activeSession: multiSnap.sessions[0]!,
    });
    assert.ok(
      container
        .querySelector('[data-testid="topbar-crumb-host"]')
        ?.textContent.includes("gpu-box"),
    );
  } finally {
    act(() => {
      root.unmount();
    });
    restore();
  }
});

// ---------------------------------------------------------------------------
// 2. Sidebar Frame-0 Draft Binding, Whitelist, Cold Collapse (>6), Delete & Declutter
// ---------------------------------------------------------------------------

test("Sidebar hides HostScopeHeader on single host, removes mode toggle & archive/packs footer, binds pendingWorkId draft at frame 0, enforces workspace whitelist, cold-collapses >6 independent chats, and replaces archive with delete", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const bridge = createMockBridge("normal");
  const deletedCalls: Array<{ id: string; force?: boolean }> = [];
  const registeredCwds: Array<{ hostId: string; cwd?: string }> = [];
  bridge.deleteSession = async (id, opts) => {
    deletedCalls.push({ id, force: opts?.force });
    return { ok: true };
  };
  bridge.createWorkspace = async (hostId, cwd) => {
    registeredCwds.push({ hostId, cwd });
    return { ok: true, cwd, project: "legacy-app" };
  };

  const workA = makeWork("wrk_draft_target", {
    title: "草稿归位验证",
    status: "active",
  });
  const draftForWork = makeSession("draft-bound-0", {
    isDraft: true,
    pendingWorkId: workA.id,
    title: "新会话",
  });

  // Verify pure helper effectiveWorkBinding
  assert.equal(effectiveWorkBinding(draftForWork, {}), workA.id);
  assert.equal(
    effectiveWorkBinding(makeSession("s-normal"), { "s-normal": workA.id }),
    workA.id,
  );

  // Verify pure helper partitionIndependentSessions (>6 idle + 1 running)
  const nineSessions: SessionItem[] = [
    makeSession("s-run", { status: "running", updatedAtMs: 900 }),
    ...Array.from({ length: 8 }, (_, idx) =>
      makeSession(`s-idle-${idx + 1}`, {
        status: "idle",
        updatedAtMs: 800 - idx * 10,
      }),
    ),
  ];
  const part = partitionIndependentSessions(
    nineSessions,
    buildSubagentForest(nineSessions),
    { activeSessionAncestorIds: new Set(), hasFilterQuery: false },
  );
  assert.equal(part.visible.length, 7, "1 running + 6 recent idle stay visible");
  assert.equal(part.older.length, 2, "remaining 2 older idle sessions fold into 更早对话");
  assert.equal(part.autoExpandOlder, false);

  const snapWithDraft = makeSnapshot({
    hosts: [makeHost()],
    sessions: [
      // Legacy unmatched-cwd session (must NOT synthesize top-level workspace!)
      makeSession("s-legacy-unmatched", {
        title: "Old Home Dir Chat",
        project: "legacy-app",
        workspaceId: undefined,
        cwd: "/tmp/legacy-app",
        status: "idle",
      }),
      // Internal .metis/work/chief session (must be dropped completely!)
      makeSession("s-internal-chief", {
        title: "Internal Chief",
        project: "chief",
        workspaceId: undefined,
        cwd: "/home/u/.metis/work/chief",
        status: "idle",
      }),
    ],
    draftSession: draftForWork,
    activeSessionId: null,
    workByNode: {
      local: {
        status: "ready",
        works: [workA],
        bridge: {
          connectedClusters: [],
          standaloneWorks: [],
          sessionBindings: {},
          pendingInteractions: [],
        },
      },
    },
  });

  const renderSidebar = (
    snap: DesktopSnapshot,
    canvasMode: CanvasMode = "session",
  ) => {
    act(() => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(Sidebar, {
              snapshot: snap,
              canvasMode,
              onSelectTab: () => {},
              onSelectSession: () => {},
              onCreateSession: () => {},
              onOpenSettings: () => {},
              // Deprecated props still accepted for Wave-2 App.tsx compat
              onOpenPacks: () => {},
              installedPacksCount: 2,
              onOpenArchiveView: () => {},
              onArchiveToggle: () => {},
            }),
          ),
        ),
      );
    });
  };

  try {
    renderSidebar(snapWithDraft);

    // 1. Single-host hides HostScopeHeader; NO 按项目/按状态; NO 已归档/能力包 footer
    assert.equal(container.querySelector(".host-scope-trigger"), null);
    assert.equal(container.textContent.includes("按项目"), false);
    assert.equal(container.textContent.includes("按状态"), false);
    assert.equal(
      container.querySelector('[data-testid="sidebar-archive-entry"]'),
      null,
    );
    assert.equal(
      container.querySelector('[data-testid="sidebar-packs-trigger"]'),
      null,
    );
    assert.ok(
      container.querySelector('[data-testid="unified-settings-trigger"]'),
    );

    // 2. Frame-0 draft binding: draft renders inside Work subtree, NEVER under 独立对话
    const workSessionsEl = container.querySelector(
      `[data-testid="sidebar-work-sessions-${workA.id}"]`,
    );
    assert.ok(workSessionsEl, "Work with pendingWorkId draft must auto-expand at frame 0");
    assert.ok(
      workSessionsEl.querySelector('[data-session-id="draft-bound-0"]'),
      "pendingWorkId draft must render inside its Work's .sidebar-work-sessions",
    );
    assert.equal(
      container.querySelector('[data-testid="sidebar-unbound-sessions-metis"]'),
      null,
      "独立对话 section must stay hidden when only a work-bound draft exists",
    );

    // 3. Strict workspace whitelist: ONLY 'metis' top-level workspace; NO synthetic 'legacy-app' or 'chief'
    const wsProjects = container
      .querySelectorAll('[data-tree-node-kind="workspace"]')
      .map((el) => el.getAttribute("data-workspace-project"));
    assert.deepEqual(wsProjects, ["metis"]);
    assert.equal(container.textContent.includes("Internal Chief"), false);

    // Legacy unmatched-cwd session tucked into default-collapsed 未归属目录对话 (1)
    const unmatchedToggle = container.querySelector(
      '[data-testid="sidebar-unmatched-sessions-toggle"]',
    )!;
    assert.ok(unmatchedToggle);
    assert.equal(unmatchedToggle.getAttribute("aria-expanded"), "false");
    assert.ok(unmatchedToggle.textContent.includes("未归属目录对话 (1)"));
    act(() => {
      unmatchedToggle.click();
    });
    const unmatchedRow = container.querySelector(
      '[data-testid="sidebar-unmatched-sessions-list"] [data-session-id="s-legacy-unmatched"]',
    )!;
    assert.ok(unmatchedRow);

    // Right-clicking unmatched session offers 将该目录注册为工作区 + 删除对话
    act(() => {
      unmatchedRow.dispatchEvent(
        new MiniEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 40,
          clientY: 100,
        }),
      );
    });
    const regBtn = container.querySelector(
      '[data-testid="session-ctx-register-workspace"]',
    )!;
    assert.ok(regBtn);
    act(() => {
      regBtn.click();
    });
    assert.deepEqual(registeredCwds, [
      { hostId: "local", cwd: "/tmp/legacy-app" },
    ]);

    // 4. Cold-collapse > 6 independent conversations + delete dialog for busy session
    const snapCold = makeSnapshot({
      hosts: [makeHost()],
      sessions: nineSessions,
      activeSessionId: "s-run",
      workByNode: {},
    });
    renderSidebar(snapCold);

    // 1 running + 6 recent idle visible directly; 2 older folded into 更早对话 (2)
    const olderToggle = container.querySelector(
      '[data-testid="sidebar-older-sessions-toggle-metis"]',
    )!;
    assert.ok(olderToggle, "expected 更早对话 (2) toggle when > 6 idle chats exist");
    assert.equal(olderToggle.getAttribute("aria-expanded"), "false");
    assert.ok(olderToggle.textContent.includes("更早对话 (2)"));
    assert.equal(
      container.querySelector('[data-session-id="s-idle-8"]'),
      null,
      "8th idle chat must be hidden until 更早对话 is expanded",
    );

    // Expanding reveals older sessions
    act(() => {
      olderToggle.click();
    });
    assert.ok(container.querySelector('[data-session-id="s-idle-8"]'));

    // Idle delete hover button calls bridge.deleteSession directly
    const idleRowDeleteBtn = container.querySelector(
      '[data-session-id="s-idle-1"] [data-testid="session-row-delete-btn"]',
    )!;
    assert.ok(idleRowDeleteBtn);
    assert.equal(idleRowDeleteBtn.getAttribute("aria-label"), "删除对话");
    await act(async () => {
      idleRowDeleteBtn.click();
      await Promise.resolve();
    });
    assert.deepEqual(deletedCalls, [{ id: "s-idle-1", force: undefined }]);

    // Running session context menu delete opens ArchiveConfirmModal with delete wording
    const runRow = container.querySelector(
      '.ws-flat-sessions [data-session-id="s-run"]',
    )!;
    act(() => {
      runRow.dispatchEvent(
        new MiniEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 40,
          clientY: 120,
        }),
      );
    });
    const ctxDeleteBtn = container.querySelector(
      '[data-testid="session-ctx-delete"]',
    )!;
    assert.ok(ctxDeleteBtn);
    assert.ok(ctxDeleteBtn.textContent.includes("删除对话"));
    act(() => {
      ctxDeleteBtn.click();
    });
    const confirmModal = container.querySelector(
      '[data-testid="archive-confirm-modal"]',
    )!;
    assert.ok(confirmModal, "deleting a running session must open confirmation modal");
    assert.ok(confirmModal.textContent.includes("停止并删除对话？"));
    assert.ok(confirmModal.textContent.includes("停止并删除"));
  } finally {
    act(() => {
      root.unmount();
    });
    restore();
  }
});

// ---------------------------------------------------------------------------
// 3. Static Guardrail: Zero Raw <select> or <input type="checkbox"> in Stream C
// ---------------------------------------------------------------------------

test("Stream C components contain zero raw <select> or <input type=\"checkbox\"> elements", () => {
  const files = [
    "../renderer/components/TopBar.tsx",
    "../renderer/components/Sidebar.tsx",
    "../renderer/components/SidebarRow.tsx",
    "../renderer/components/HostScopeHeader.tsx",
    "../renderer/components/SessionContextMenu.tsx",
    "../renderer/components/ArchiveConfirmModal.tsx",
    "../renderer/components/GlobalStatusBar.tsx",
  ];
  for (const rel of files) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.equal(
      /<select[\s>]/i.test(src),
      false,
      `${rel} must not contain raw <select>`,
    );
    assert.equal(
      /type\s*=\s*["']checkbox["']/i.test(src),
      false,
      `${rel} must not contain raw checkbox input`,
    );
  }
});

test("F4 regression: TopBar gates inline session rename on canRename (disables for ACP, enables for DSH)", () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  try {
    const localHost = makeHost({ id: "local", name: "local-mac", isLocal: true });
    const acpSession = makeSession("acp-agy-sess-1", {
      title: "ACP Planning Session",
      hostId: "local",
      engineId: "acp:agy",
    });
    const dshSession = makeSession("dsh-sess-1", {
      title: "DSH Coding Session",
      hostId: "local",
    });
    const snapshot = makeSnapshot({
      hosts: [localHost],
      sessions: [acpSession, dshSession],
      activeSessionId: acpSession.id,
      activeHostId: "local",
    });

    const renderWith = (activeSession: SessionItem) =>
      act(() => {
        root.render(
          React.createElement(
            KeyboardProvider,
            null,
            React.createElement(TopBar, {
              snapshot,
              activeSession,
              canvasMode: "session",
              sidebarOpen: true,
              diffPanelOpen: false,
              terminalOpen: false,
              onToggleSidebar: () => {},
              onToggleDiffPanel: () => {},
              onToggleTerminal: () => {},
              onOpenCommandPalette: () => {},
              onSelectAttentionSession: () => {},
            }),
          ),
        );
      });

    // ACP session: canRename is false -> non-renamable span without 点击重命名
    renderWith(acpSession);
    const acpCrumb = container.querySelector('[data-testid="topbar-crumb-session"]');
    assert.ok(acpCrumb);
    assert.equal(acpCrumb.tagName, "SPAN");
    assert.equal(acpCrumb.className.includes("is-renamable"), false);
    assert.equal(acpCrumb.getAttribute("title"), "ACP Planning Session");

    // DSH session: canRename is true -> renamable button
    renderWith(dshSession);
    const dshCrumb = container.querySelector('[data-testid="topbar-crumb-session"]');
    assert.ok(dshCrumb);
    assert.equal(dshCrumb.tagName, "BUTTON");
    assert.equal(dshCrumb.className.includes("is-renamable"), true);
    assert.equal(dshCrumb.getAttribute("title"), "DSH Coding Session（点击重命名）");
  } finally {
    act(() => {
      root.unmount();
    });
    restore();
  }
});

test("F2 regression: App.tsx routes busy-session deletion (incl. ThreadHeader) through DeleteConfirmModal", () => {
  const appSrc = readFileSync(
    new URL("../renderer/App.tsx", import.meta.url),
    "utf8",
  );
  assert.match(appSrc, /setDeleteConfirmSession/);
  assert.match(appSrc, /<DeleteConfirmModal[\s\S]*?handleDeleteSession\(target\.id,\s*\{\s*force:\s*true\s*\}\)/);
  assert.match(appSrc, /isSubtreeBusy\(snapshot\.sessions,\s*sessionId\)/);
});
