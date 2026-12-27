import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import ts from "typescript";
import type {
  DesktopSnapshot,
  WorkEdgeDto,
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

// ---------------------------------------------------------------------------
// Minimal in-process DOM harness for SVG + React 18 interactive tests.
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
  button = 0;
  pointerId = 1;
  clientX = 0;
  clientY = 0;
  deltaY = 0;

  constructor(
    type: string,
    init: {
      bubbles?: boolean;
      cancelable?: boolean;
      ctrlKey?: boolean;
      metaKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
      key?: string;
      code?: string;
      keyCode?: number;
      isComposing?: boolean;
      clientX?: number;
      clientY?: number;
      deltaY?: number;
      relatedTarget?: MiniEventTarget | null;
    } = {},
  ) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = init.cancelable ?? true;
    this.ctrlKey = Boolean(init.ctrlKey);
    this.metaKey = Boolean(init.metaKey);
    this.shiftKey = Boolean(init.shiftKey);
    this.altKey = Boolean(init.altKey);
    this.key = init.key ?? "";
    this.code = init.code ?? "";
    this.keyCode = init.keyCode ?? 0;
    this.isComposing = Boolean(init.isComposing);
    this.clientX = init.clientX ?? 0;
    this.clientY = init.clientY ?? 0;
    this.deltaY = init.deltaY ?? 0;
    this.relatedTarget = init.relatedTarget ?? null;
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
    for (let i = path.length - 1; i >= 0; i -= 1) {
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
      for (let i = 1; i < path.length; i += 1) {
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

  replaceChildren(...nodes: Array<MiniNode | string>): void {
    for (const c of [...this.childNodes]) this.removeChild(c);
    for (const node of nodes) {
      if (typeof node === "string") {
        if (this.ownerDocument) {
          this.appendChild(this.ownerDocument.createTextNode(node));
        }
      } else {
        this.appendChild(node);
      }
    }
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

function matchesSelector(el: MiniElement, selector: string): boolean {
  const trimmed = selector.trim();
  if (!trimmed) return false;
  if (trimmed.includes(",")) {
    return trimmed.split(",").some((part) => matchesSelector(el, part));
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length > 1) {
    const leaf = parts[parts.length - 1]!;
    if (!matchesSelector(el, leaf)) return false;
    const ancestorSel = parts.slice(0, -1).join(" ");
    let cur = el.parentElement;
    while (cur) {
      if (matchesSelector(cur, ancestorSel)) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  let rest = trimmed;
  const tagMatch = /^[a-zA-Z0-9_-]+/.exec(rest);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length > 0) {
    if (rest.startsWith("#")) {
      const m = /^#([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m || el.getAttribute("id") !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith(".")) {
      const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
      if (!m) return false;
      const classes = (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
      if (!classes.includes(m[1]!)) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith("[")) {
      const m =
        /^\[([a-zA-Z0-9_-]+)(?:(\^|\$|\*)?=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(
          rest,
        );
      if (!m) return false;
      const attrName = m[1]!;
      const op = m[2];
      const expected = m[3] ?? m[4] ?? m[5];
      const actual = el.getAttribute(attrName);
      if (expected === undefined) {
        if (actual === null) return false;
      } else if (actual === null) {
        return false;
      } else if (op === "^") {
        if (!actual.startsWith(expected)) return false;
      } else if (op === "$") {
        if (!actual.endsWith(expected)) return false;
      } else if (op === "*") {
        if (!actual.includes(expected)) return false;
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
  selected = false;
  tabIndex = -1;
  clientWidth = 960;
  clientHeight = 520;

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

  get type(): string {
    return this.attrs.get("type") ?? (this.tagName === "INPUT" ? "text" : "");
  }
  set type(val: string) {
    this.attrs.set("type", String(val));
  }

  get options(): MiniElement[] {
    return this.querySelectorAll("option");
  }

  get selectedIndex(): number {
    const opts = this.options;
    const idx = opts.findIndex((o) => o.selected || o.value === this._value);
    return idx >= 0 ? idx : opts.length > 0 ? 0 : -1;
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

  get dataset(): Record<string, string | undefined> {
    const attrs = this.attrs;
    return new Proxy<Record<string, string | undefined>>(
      {},
      {
        get(_t, prop) {
          if (typeof prop !== "string") return undefined;
          const attr = `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
          return attrs.get(attr);
        },
        set(_t, prop, value) {
          if (typeof prop !== "string") return true;
          const attr = `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
          attrs.set(attr, String(value));
          return true;
        },
        deleteProperty(_t, prop) {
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
    return matchesSelector(this, selector);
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
    const visit = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (child.matches(selector)) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  click(): void {
    this.dispatchEvent(new MiniEvent("click", { bubbles: true, cancelable: true }));
  }

  dblclick(): void {
    this.dispatchEvent(
      new MiniEvent("dblclick", { bubbles: true, cancelable: true }),
    );
  }

  focus(): void {
    if (!this.ownerDocument) return;
    const prev = this.ownerDocument.activeElement;
    if (prev === this) return;
    this.ownerDocument.activeElement = this;
    if (prev) {
      prev.dispatchEvent(
        new MiniEvent("focusout", { bubbles: true, relatedTarget: this }),
      );
      prev.dispatchEvent(
        new MiniEvent("blur", { bubbles: false, relatedTarget: this }),
      );
    }
    this.dispatchEvent(
      new MiniEvent("focusin", { bubbles: true, relatedTarget: prev }),
    );
    this.dispatchEvent(
      new MiniEvent("focus", { bubbles: false, relatedTarget: prev }),
    );
  }

  blur(): void {
    if (!this.ownerDocument || this.ownerDocument.activeElement !== this) return;
    this.ownerDocument.activeElement = this.ownerDocument.body;
    this.dispatchEvent(new MiniEvent("focusout", { bubbles: true }));
    this.dispatchEvent(new MiniEvent("blur", { bubbles: false }));
  }

  getBoundingClientRect(): DOMRect {
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: this.clientWidth,
      bottom: this.clientHeight,
      width: this.clientWidth,
      height: this.clientHeight,
      toJSON: () => ({}),
    };
  }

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

  hasFocus(): boolean {
    return true;
  }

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
  private readonly storage = new Map<string, string>();
  readonly localStorage = {
    getItem: (k: string) => this.storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      this.storage.set(k, String(v));
    },
    removeItem: (k: string) => {
      this.storage.delete(k);
    },
    clear: () => {
      this.storage.clear();
    },
  };
  readonly Node = MiniNode;
  readonly Element = MiniElement;
  readonly HTMLElement = MiniElement;
  readonly Event = MiniEvent;
  readonly CustomEvent = class extends MiniEvent {
    readonly detail: unknown;
    constructor(type: string, init?: { detail?: unknown; cancelable?: boolean }) {
      super(type, { cancelable: init?.cancelable });
      this.detail = init?.detail;
    }
  };
  readonly HTMLIFrameElement = class {};

  constructor() {
    super();
    this.document = new MiniDocument(this);
  }

  private nextTimerId = 1;
  private readonly timers = new Map<number, () => void>();

  setTimeout = (fn: () => void, _delay = 0): number => {
    const id = this.nextTimerId++;
    this.timers.set(id, fn);
    return id;
  };
  clearTimeout = (id: number): void => {
    this.timers.delete(id);
  };
  setInterval = (fn: () => void, _delay = 0): number => {
    const id = this.nextTimerId++;
    this.timers.set(id, fn);
    return id;
  };
  clearInterval = (id: number): void => {
    this.timers.delete(id);
  };
  requestAnimationFrame = (cb: (ts: number) => void): number => {
    return this.setTimeout(() => cb(Date.now()), 16);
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
    isCollapsed: true,
    toString: () => "",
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
    "CustomEvent",
    "HTMLIFrameElement",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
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
  define("CustomEvent", win.CustomEvent);
  define("HTMLIFrameElement", win.HTMLIFrameElement);
  define("requestAnimationFrame", win.requestAnimationFrame);
  define("cancelAnimationFrame", win.cancelAnimationFrame);
  define("IS_REACT_ACT_ENVIRONMENT", true);
  return {
    win,
    restore() {
      for (const [k, desc] of saved.entries()) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
}

function setInputValue(el: MiniElement, next: string): void {
  el.focus();
  const setter = Object.getOwnPropertyDescriptor(
    MiniElement.prototype,
    "value",
  )?.set;
  if (setter) setter.call(el, next);
  else el.value = next;
  el.dispatchEvent(new MiniEvent("input", { bubbles: true }));
  el.dispatchEvent(new MiniEvent("change", { bubbles: true }));
  el.dispatchEvent(new MiniEvent("keyup", { bubbles: true, key: "a" }));
}

const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { WorkInteractiveDag } = await import(
  "../renderer/components/WorkInteractiveDag.tsx"
);
const { WorkLedgerView } = await import(
  "../renderer/components/WorkLedgerView.tsx"
);
const { CommandPalette, parsePaletteQuery } = await import(
  "../renderer/components/CommandPalette.tsx"
);
const { App } = await import("../renderer/App.tsx");
const { createDesktopCommands } = await import(
  "../renderer/useDesktopCommands.ts"
);

function makeSampleWorks(): {
  works: WorkRecordDto[];
  edges: WorkEdgeDto[];
} {
  const base = (
    id: WorkId,
    title: string,
    status: WorkRecordDto["status"],
    projectKey: string | null,
  ): WorkRecordDto => ({
    id,
    title,
    status,
    summary: `${title} 摘要`,
    livingSpec: `# ${title}`,
    projectKey,
    workspaceMountId: null,
    priorityScore: 50,
    autonomyLevel: "suggest",
    cadence: "once",
    cadenceState: {},
    traits: {},
    acceptance: ["验证通过"],
    revision: 1,
    createdAt: "2026-12-26T00:00:00.000Z",
    updatedAt: "2026-12-26T01:00:00.000Z",
  });
  const works: WorkRecordDto[] = [
    base("wrk_a", "底层契约设计", "active", "metis"),
    base("wrk_b", "交互图谱画布", "ready", "metis"),
    base("wrk_c", "文档发布检查", "ready", "docs"),
    base("wrk_d", "独立归档整理", "shaping", "notes"),
  ];
  const edges: WorkEdgeDto[] = [
    {
      fromId: "wrk_a",
      toId: "wrk_b",
      kind: "blocks",
      reason: "先定契约",
      createdAt: "2026-12-26T00:10:00.000Z",
    },
    {
      fromId: "wrk_b",
      toId: "wrk_c",
      kind: "blocks",
      reason: "先做画布再发文档",
      createdAt: "2026-12-26T00:20:00.000Z",
    },
    {
      fromId: "wrk_a",
      toId: "wrk_c",
      kind: "contradicts",
      reason: "口径分歧",
      createdAt: "2026-12-26T00:30:00.000Z",
    },
  ];
  return { works, edges };
}

test("P2-D: WorkInteractiveDag renders SVG clusters/edges/readyFrontier, highlights causal chain on focus, and supports keyboard Space/Enter traversal", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const { works, edges } = makeSampleWorks();
  const peeked: WorkId[] = [];
  const selected: WorkId[] = [];
  const viewports: Array<{ panX: number; panY: number; zoom: number }> = [];

  try {
    await act(async () => {
      root.render(
        React.createElement(WorkInteractiveDag, {
          works,
          edges,
          mode: "full",
          direction: "LR",
          readyWorkIds: ["wrk_b"],
          activeWorkIds: ["wrk_a"],
          onPeekWork: (id) => peeked.push(id),
          onSelectWork: (id) => selected.push(id),
          onViewportChange: (vp) => viewports.push(vp),
        }),
      );
    });

    // Clusters, nodes, edges rendered in native SVG
    assert.ok(container.querySelector('[data-testid="work-dag-cluster-metis"]'));
    assert.ok(container.querySelector('[data-testid="work-dag-cluster-docs"]'));
    assert.equal(container.querySelectorAll("[data-work-id]").length, 4);
    assert.equal(container.querySelectorAll("[data-edge-id]").length, 3);

    const nodeB = container.querySelector('[data-testid="work-dag-node-wrk_b"]')!;
    const nodeD = container.querySelector('[data-testid="work-dag-node-wrk_d"]')!;
    assert.equal(nodeB.getAttribute("data-ready-frontier"), "true");

    // Focus wrk_b -> highlights upstream wrk_a & downstream wrk_c, dims unrelated wrk_d
    await act(async () => {
      nodeB.focus();
    });
    assert.equal(
      container
        .querySelector('[data-testid="work-dag-node-wrk_a"]')!
        .getAttribute("data-highlighted"),
      "true",
    );
    assert.equal(
      container
        .querySelector('[data-testid="work-dag-node-wrk_c"]')!
        .getAttribute("data-highlighted"),
      "true",
    );
    assert.equal(nodeD.getAttribute("data-dimmed"), "true");

    // Space triggers peek; Enter triggers L2 open
    await act(async () => {
      nodeB.dispatchEvent(
        new MiniEvent("keydown", { bubbles: true, key: " " }),
      );
      nodeB.dispatchEvent(
        new MiniEvent("keydown", { bubbles: true, key: "Enter" }),
      );
    });
    assert.deepEqual(peeked, ["wrk_b"]);
    assert.deepEqual(selected, ["wrk_b"]);

    // Zoom button updates viewport cleanly
    const zoomInBtn = container.querySelector('button[aria-label="放大图谱"]')!;
    await act(async () => {
      zoomInBtn.click();
    });
    assert.ok(
      viewports.length > 0 && viewports[viewports.length - 1]!.zoom > 1,
      "zoom-in control must increase viewport zoom",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P2-D: WorkLedgerView defaults to scalable List view, switches 1-click to Graph, opens unified WorkStageDrawer with zero viewport displacement, and dismisses via Esc", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const mockBridge = createMockBridge("normal");
  const snap = await mockBridge.getSnapshot();
  const openedInspectorTargets: Array<{ hostId: string; cwd: string }> = [];
  const selectedWorks: Array<WorkId | null> = [];

  try {
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            {
              value: {
                bridge: mockBridge,
                snapshot: snap,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(WorkLedgerView, {
              snapshot: snap,
              selectedWorkId: null,
              onSelectWorkId: (id) => selectedWorks.push(id),
              onSelectSession: () => {},
              onOpenWorkInspector: (target) => openedInspectorTargets.push(target),
            }),
          ),
        ),
      );
      await Promise.resolve();
    });

    // Default tab is scalable List view; 1-click switches to Graph
    assert.equal(
      container
        .querySelector('[data-testid="ledger-tab-list"]')!
        .getAttribute("aria-selected"),
      "true",
    );
    assert.ok(
      container.querySelector('[data-testid="ledger-list-view"]'),
      "L0 must render Macro List view by default",
    );
    await act(async () => {
      container.querySelector('[data-testid="ledger-tab-graph"]')!.click();
      await Promise.resolve();
    });
    assert.equal(
      container
        .querySelector('[data-testid="ledger-tab-graph"]')!
        .getAttribute("aria-selected"),
      "true",
    );
    const dag = container.querySelector('[data-testid="work-interactive-dag"]')!;
    assert.ok(dag, "Graph tab must render WorkInteractiveDag");

    // Zoom in first, then click a node -> unified WorkStageDrawer opens with ZERO viewport displacement
    await act(async () => {
      container.querySelector('button[aria-label="放大图谱"]')!.click();
    });
    const zoomBefore = dag.getAttribute("data-dag-zoom");
    const panXBefore = dag.getAttribute("data-dag-pan-x");
    const panYBefore = dag.getAttribute("data-dag-pan-y");

    const firstNode = container.querySelector('[data-work-id="wrk_bridge_desktop"]')!;
    assert.ok(firstNode, "expected wrk_bridge_desktop node on interactive DAG");
    await act(async () => {
      firstNode.click();
    });

    const drawer = container.querySelector('[data-testid="work-stage-drawer"]');
    assert.ok(drawer, "single-click must open unified Right Micro Stage Drawer");
    assert.equal(dag.getAttribute("data-dag-zoom"), zoomBefore);
    assert.equal(dag.getAttribute("data-dag-pan-x"), panXBefore);
    assert.equal(dag.getAttribute("data-dag-pan-y"), panYBefore);

    // Clicking '查看文件与 Diff' in WorkStageDrawer triggers sessionless Inspector
    const drawerInspectorBtn = drawer!.querySelector(
      '[data-testid="work-stage-open-inspector"]',
    );
    if (drawerInspectorBtn && !drawerInspectorBtn.disabled) {
      await act(async () => {
        drawerInspectorBtn.click();
      });
      assert.equal(openedInspectorTargets.length, 1);
    }

    // Pressing Esc dismisses WorkStageDrawer cleanly without changing viewport
    await act(async () => {
      win.dispatchEvent(
        new MiniEvent("keydown", { bubbles: true, key: "Escape" }),
      );
    });
    assert.equal(
      Boolean(container.querySelector('[data-testid="work-stage-drawer"]')),
      false,
      "Esc must close unified WorkStageDrawer",
    );
    assert.equal(dag.getAttribute("data-dag-zoom"), zoomBefore);

    // Source / Export toggle switches to Mermaid view and back
    await act(async () => {
      container.querySelector('[data-testid="work-graph-source-toggle"]')!.click();
    });
    assert.ok(container.querySelector('[data-testid="work-graph-mermaid-source"]'));
    await act(async () => {
      container.querySelector('[data-testid="work-graph-source-toggle"]')!.click();
    });
    assert.ok(container.querySelector('[data-testid="work-interactive-dag"]'));
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P2-D: CommandPalette supports '事项' group with '!' prefix filter and project subgraph selection", async () => {
  assert.deepEqual(parsePaletteQuery("! 图谱"), { scope: "work", term: "图谱" });

  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const mockBridge = createMockBridge("normal");
  const snap = await mockBridge.getSnapshot();
  const pickedWorks: WorkId[] = [];
  const pickedProjects: string[] = [];

  try {
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(CommandPalette, {
            open: true,
            snapshot: snap,
            theme: "dark",
            onClose: () => {},
            onSelectSession: () => {},
            onSelectWorkId: (id) => pickedWorks.push(id),
            onSelectProject: (project) => pickedProjects.push(project),
            onCreateSession: () => {},
            onOpenSettings: () => {},
            onToggleTheme: () => {},
          }),
        ),
      );
    });

    const input = container.querySelector(".cmdk-input")!;
    assert.ok(input);
    // Filter exclusively to '事项' via '!' prefix
    await act(async () => {
      setInputValue(input, "! ");
    });
    const groupLabels = container
      .querySelectorAll(".cmdk-group-label")
      .map((el) => el.textContent);
    assert.equal(groupLabels.length, 1);
    assert.ok(groupLabels[0]!.includes("事项"));

    // Select first work entry
    await act(async () => {
      container.querySelector(".cmdk-item")!.click();
    });
    assert.equal(pickedWorks.length, 1);

    // Filter to workspaces via '~' prefix -> clicking calls onSelectProject instead of creating a session
    await act(async () => {
      setInputValue(input, "~ metis");
    });
    const wsItem = container.querySelector(".cmdk-item");
    assert.ok(wsItem);
    await act(async () => {
      wsItem!.click();
    });
    assert.ok(pickedProjects.includes("metis"));
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P2-D: Full App L0 -> L2 (1-hop neighborhood + sessionless Inspector) -> L3 (4-level breadcrumb) -> Mod+[ restores exact L0 graph viewport", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const mockBridge = createMockBridge("normal");
  const snap = await mockBridge.getSnapshot();

  try {
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          {
            value: {
              bridge: mockBridge,
              snapshot: snap,
              theme: "dark",
              setTheme: () => {},
            },
          },
          React.createElement(App),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Starts on L0 Overview (List default); switch to Graph tab & adjust zoom
    assert.ok(
      container.querySelector('[data-testid="ledger-list-view"]'),
      "App must start on L0 Macro List view",
    );
    await act(async () => {
      container.querySelector('[data-testid="ledger-tab-graph"]')!.click();
      await Promise.resolve();
    });
    const dag = container.querySelector('[data-testid="work-interactive-dag"]')!;
    assert.ok(dag, "Graph tab must render interactive DAG");
    await act(async () => {
      container.querySelector('button[aria-label="放大图谱"]')!.click();
    });
    const savedZoom = dag.getAttribute("data-dag-zoom");
    assert.notEqual(savedZoom, "1");

    // 2. Double-click node wrk_bridge_desktop -> enters L2 WorkItemHomeView with 1-hop neighborhood DAG
    const nodeDesktop = container.querySelector(
      '[data-testid="work-dag-node-wrk_bridge_desktop"]',
    )!;
    assert.ok(nodeDesktop);
    await act(async () => {
      nodeDesktop.dblclick();
      await Promise.resolve();
      await Promise.resolve();
    });
    const home = container.querySelector('[data-testid="work-item-home-view"]');
    assert.ok(home, "double-click must open L2 WorkItemHomeView");
    assert.ok(
      home!.querySelector('[data-testid="work-home-neighborhood-dag"]'),
      "L2 WorkItemHomeView must embed 1-hop interactive neighborhood DAG",
    );

    // 3. Open sessionless InspectorPane directly from L2 without leaving WorkItemHomeView
    const openInspectorBtn = home!.querySelector(
      '[data-testid="work-home-open-inspector"]',
    );
    assert.ok(
      openInspectorBtn,
      "L2 WorkItemHomeView must expose sessionless 查看文件与 Diff trigger",
    );
    await act(async () => {
      openInspectorBtn!.click();
    });
    const inspector = container.querySelector('[data-testid="inspector-pane"]');
    assert.ok(inspector, "sessionless InspectorPane must mount and be visible on L2");
    assert.ok(
      !inspector!.className.includes("hidden"),
      "InspectorPane must be visible on L2 without entering a session",
    );
    assert.equal(
      inspector!.querySelector('[data-testid="inspector-tab-artifacts"]'),
      null,
      "sessionless InspectorPane must hide session-only artifacts tab",
    );

    // Close inspector before drilling to L3
    await act(async () => {
      inspector!.querySelector('button[aria-label="关闭审阅面板"]')!.click();
    });

    // 4. Drill down from L2 WorkItemHomeView to L3 bound session -> verify 4-level breadcrumb
    const boundSessionBtn = home!.querySelector(
      '[data-testid="work-home-sessions-section"] .bridge-session-link',
    )!;
    assert.ok(boundSessionBtn, "L2 WorkItemHomeView must list bound session link");
    await act(async () => {
      boundSessionBtn.click();
    });
    const bridgeBtn = container.querySelector(
      '[data-testid="thread-work-bridge-btn"]',
    );
    assert.ok(
      bridgeBtn && bridgeBtn.textContent.includes("全局总览"),
      "L3 ThreadHeader must show 全局总览 root breadcrumb",
    );
    assert.ok(
      container.querySelector('[data-testid="thread-crumb-project-btn"]'),
      "L3 ThreadHeader must show clickable <项目> breadcrumb segment",
    );

    // 5. Press Mod+[ twice (L3 -> L2 -> L0) and verify exact L0 zoom restored!
    await act(async () => {
      win.dispatchEvent(
        new MiniEvent("keydown", { bubbles: true, ctrlKey: true, key: "[" }),
      );
    });
    assert.ok(
      container.querySelector('[data-testid="work-item-home-view"]'),
      "first Mod+[ must return from L3 to L2",
    );
    await act(async () => {
      win.dispatchEvent(
        new MiniEvent("keydown", { bubbles: true, ctrlKey: true, key: "[" }),
      );
      await Promise.resolve();
    });
    const restoredDag = container.querySelector(
      '[data-testid="work-interactive-dag"]',
    )!;
    assert.ok(restoredDag, "second Mod+[ must return from L2 to L0");
    assert.equal(
      restoredDag.getAttribute("data-dag-zoom"),
      savedZoom,
      "Mod+[ return to L0 must restore exact memorized graph zoom",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P2 review regressions: DAG drag-pan/click/wheel (P1 #1), Esc overlay guard (P1 #2), and activeWorkIds pulse accuracy (P2 #3)", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const { works, edges } = makeSampleWorks();
  let bgClicks = 0;
  const viewports: Array<{ panX: number; panY: number; zoom: number }> = [];

  try {
    // --- P1 #1: WorkInteractiveDag ---
    await act(async () => {
      root.render(
        React.createElement(WorkInteractiveDag, {
          works,
          edges,
          mode: "full",
          direction: "LR",
          onBackgroundClick: () => {
            bgClicks += 1;
          },
          onViewportChange: (vp) => viewports.push(vp),
        }),
      );
    });

    const svg = container.querySelector("svg.work-dag-svg")!;
    assert.ok(svg, "expected work-dag-svg element");
    assert.equal(
      svg.getAttribute("viewBox"),
      null,
      "SVG must not set viewBox so SVG user units match CSS px 1:1",
    );

    // Native non-passive wheel listener prevents default and updates zoom
    const zoomBeforeWheel = Number(
      container
        .querySelector('[data-testid="work-interactive-dag"]')!
        .getAttribute("data-dag-zoom") ?? "1",
    );
    const wheelEv = new MiniEvent("wheel", {
      bubbles: true,
      cancelable: true,
      deltaY: -120,
      clientX: 200,
      clientY: 160,
    });
    await act(async () => {
      svg.dispatchEvent(wheelEv);
    });
    assert.equal(
      wheelEv.defaultPrevented,
      true,
      "native wheel listener must call preventDefault()",
    );
    assert.ok(
      viewports.length > 0 && viewports.at(-1)!.zoom > zoomBeforeWheel,
      "wheel zoom-in must increase viewport zoom",
    );

    // Drag-pan (>4px) followed by click must NOT invoke onBackgroundClick
    await act(async () => {
      svg.dispatchEvent(
        new MiniEvent("pointerdown", { bubbles: true, clientX: 100, clientY: 100 }),
      );
      svg.dispatchEvent(
        new MiniEvent("pointermove", { bubbles: true, clientX: 160, clientY: 130 }),
      );
      svg.dispatchEvent(
        new MiniEvent("pointerup", { bubbles: true, clientX: 160, clientY: 130 }),
      );
      svg.dispatchEvent(new MiniEvent("click", { bubbles: true }));
    });
    assert.equal(
      bgClicks,
      0,
      "drag-pan must never invoke onBackgroundClick (must not dismiss L1 Peek)",
    );

    // Stationary pointerdown -> pointerup -> click must invoke onBackgroundClick ONCE (not twice)
    await act(async () => {
      svg.dispatchEvent(
        new MiniEvent("pointerdown", { bubbles: true, clientX: 100, clientY: 100 }),
      );
      svg.dispatchEvent(
        new MiniEvent("pointerup", { bubbles: true, clientX: 101, clientY: 100 }),
      );
      svg.dispatchEvent(new MiniEvent("click", { bubbles: true }));
    });
    assert.equal(
      bgClicks,
      1,
      "stationary background click must invoke onBackgroundClick exactly once",
    );

    // --- P1 #2 & P2 #3: WorkLedgerView Esc overlay guard + activeWorkIds pulse ---
    const mockBridge = createMockBridge("normal");
    const baseSnap = await mockBridge.getSnapshot();
    const localState = baseSnap.workByNode!.local!;
    const idleActiveSnap: DesktopSnapshot = {
      ...baseSnap,
      sessions: baseSnap.sessions.map((s) => ({ ...s, status: "idle" })),
      workByNode: {
        ...baseSnap.workByNode,
        local: {
          ...localState,
          bridge: localState.bridge
            ? {
                ...localState.bridge,
                connectedClusters: localState.bridge.connectedClusters.map(
                  (c) => ({
                    ...c,
                    nodes: c.nodes.map((n) => ({
                      ...n,
                      boundSessions: n.boundSessions.map((bs) => ({
                        ...bs,
                        state: "idle",
                      })),
                      activeSubagents: [],
                    })),
                  }),
                ),
                standaloneWorks: localState.bridge.standaloneWorks.map((n) => ({
                  ...n,
                  boundSessions: n.boundSessions.map((bs) => ({
                    ...bs,
                    state: "idle",
                  })),
                  activeSubagents: [],
                })),
              }
            : localState.bridge,
        },
      },
    };

    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            {
              value: {
                bridge: mockBridge,
                snapshot: idleActiveSnap,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(WorkLedgerView, {
              snapshot: {
                ...idleActiveSnap,
                workByNode: {
                  local: {
                    ...idleActiveSnap.workByNode!.local!,
                    works: (idleActiveSnap.workByNode!.local!.works ?? []).map(
                      (w) => ({
                        ...w,
                        liveExecution: w.liveExecution
                          ? { ...w.liveExecution, state: "idle" as const }
                          : null,
                      }),
                    ),
                    bridge: idleActiveSnap.workByNode!.local!.bridge
                      ? {
                          ...idleActiveSnap.workByNode!.local!.bridge,
                          connectedClusters:
                            idleActiveSnap.workByNode!.local!.bridge.connectedClusters.map(
                              (c) => ({
                                ...c,
                                nodes: c.nodes.map((n) => ({
                                  ...n,
                                  work: { ...n.work, liveExecution: null },
                                })),
                              }),
                            ),
                          standaloneWorks:
                            idleActiveSnap.workByNode!.local!.bridge.standaloneWorks.map(
                              (n) => ({
                                ...n,
                                work: { ...n.work, liveExecution: null },
                              }),
                            ),
                        }
                      : undefined,
                  },
                },
              },
              selectedWorkId: null,
              ledgerTab: "graph",
              onSelectWorkId: () => {},
              onSelectSession: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
    });

    // P2 #3: Active-status Work with all sessions idle must NOT pulse as active execution
    const desktopNode = container.querySelector(
      '[data-work-id="wrk_bridge_desktop"]',
    )!;
    assert.ok(desktopNode);
    assert.equal(desktopNode.getAttribute("data-status"), "active");
    assert.equal(
      desktopNode.getAttribute("data-active-execution"),
      null,
      "idle active-status Work must not falsely pulse as active execution",
    );

    // Open unified WorkStageDrawer
    await act(async () => {
      desktopNode.click();
    });
    assert.ok(
      container.querySelector('[data-testid="work-stage-drawer"]'),
      "expected unified WorkStageDrawer to open",
    );

    // P1 #2: While .work-modal-backdrop is mounted, Esc must NOT close WorkStageDrawer
    for (const overlayClass of ["work-modal-backdrop"]) {
      const overlay = win.document.createElement("div");
      overlay.className = overlayClass;
      win.document.body.appendChild(overlay);
      await act(async () => {
        win.dispatchEvent(
          new MiniEvent("keydown", { bubbles: true, key: "Escape" }),
        );
      });
      assert.ok(
        container.querySelector('[data-testid="work-stage-drawer"]'),
        `Esc must NOT dismiss WorkStageDrawer while .${overlayClass} is open`,
      );
      win.document.body.removeChild(overlay);
    }

    // Once foreground overlay is gone, Esc dismisses WorkStageDrawer
    await act(async () => {
      win.dispatchEvent(
        new MiniEvent("keydown", { bubbles: true, key: "Escape" }),
      );
    });
    assert.equal(
      container.querySelector('[data-testid="work-stage-drawer"]'),
      null,
      "Esc must close WorkStageDrawer once foreground overlays are closed",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P2 review regressions: Multi-host Work routing under hostScope === 'all' (P1 #3), Mod+[ input/canNavBack guard (P1 #5), and g m / Inspector gating (P2 #1, P2 #2, P2 #4)", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const mockBridge = createMockBridge("normal");
  const baseSnap = await mockBridge.getSnapshot();
  const localWorkState = baseSnap.workByNode!.local!;

  // Add a remote online host "gpu-1" with its own Work (and a same-ID work to test CommandPalette dedup)
  const remoteWork: WorkRecordDto = {
    id: "wrk_remote_train",
    title: "远端集群训练任务",
    status: "ready",
    summary: "在 GPU 集群执行训练与评估",
    livingSpec: "# 远端集群训练任务",
    projectKey: "ml-trainer",
    workspaceMountId: null,
    priorityScore: 85,
    autonomyLevel: "suggest",
    cadence: "once",
    cadenceState: {},
    traits: {},
    acceptance: ["loss 收敛"],
    revision: 1,
    createdAt: "2026-12-26T00:00:00.000Z",
    updatedAt: "2026-12-26T01:00:00.000Z",
  };
  const sharedIdRemoteWork: WorkRecordDto = {
    ...remoteWork,
    id: "wrk_bridge_desktop",
    title: "远端同名事项副本",
  };
  const multiHostSnap: DesktopSnapshot = {
    ...baseSnap,
    hosts: [
      ...baseSnap.hosts,
      {
        id: "gpu-1",
        name: "GPU 节点",
        kind: "ssh-remote",
        isLocal: false,
        status: "online",
        projects: ["ml-trainer"],
        workspaceEntries: [
          { project: "ml-trainer", cwd: "/srv/ml-trainer" },
        ],
      },
    ],
    workByNode: {
      ...baseSnap.workByNode,
      "gpu-1": {
        status: "ready",
        works: [remoteWork, sharedIdRemoteWork],
        cardsByWorkId: {},
        graph: {
          ok: true,
          direction: "LR",
          works: [remoteWork, sharedIdRemoteWork],
          edges: [],
          readyFrontier: [],
          mermaid: "",
          counts: {
            shaping: 0,
            ready: 2,
            active: 0,
            blocked: 0,
            review: 0,
            done: 0,
            superseded: 0,
            composted: 0,
          },
        },
        bridge: {
          ...localWorkState.bridge!,
          pendingInteractions: [],
          connectedClusters: [],
          standaloneWorks: [
            {
              work: remoteWork,
              card: localWorkState.bridge!.standaloneWorks[0]?.card ??
                localWorkState.bridge!.connectedClusters[0]!.nodes[0]!.card,
              mount: null,
              workspaceLabel: "ml-trainer",
              workspaces: ["ml-trainer"],
              subtaskProgress: { done: 0, total: 1 },
              boundSessions: [],
              activeSubagents: [],
            },
            {
              work: sharedIdRemoteWork,
              card: localWorkState.bridge!.standaloneWorks[0]?.card ??
                localWorkState.bridge!.connectedClusters[0]!.nodes[0]!.card,
              mount: null,
              workspaceLabel: "ml-trainer",
              workspaces: ["ml-trainer"],
              subtaskProgress: { done: 0, total: 1 },
              boundSessions: [],
              activeSubagents: [],
            },
          ],
          sessionBindings: {},
        },
      },
    },
  };

  try {
    // 1. P1 #3: CommandPalette deduplicates by `${hostId}:${work.id}` and forwards `(workId, hostId)`
    const picked: Array<{ workId: WorkId; hostId?: string }> = [];
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(CommandPalette, {
            open: true,
            snapshot: multiHostSnap,
            theme: "dark",
            onClose: () => {},
            onSelectSession: () => {},
            onSelectWorkId: (workId, hostId) => picked.push({ workId, hostId }),
            onCreateSession: () => {},
            onOpenSettings: () => {},
            onToggleTheme: () => {},
          }),
        ),
      );
    });
    const cmdInput = container.querySelector(".cmdk-input")!;
    await act(async () => {
      setInputValue(cmdInput, "! 远端同名事项副本");
    });
    const matchingRemoteItem = container.querySelector(".cmdk-item");
    assert.ok(
      matchingRemoteItem,
      "CommandPalette must not deduplicate same work.id across different hosts",
    );
    await act(async () => {
      matchingRemoteItem!.click();
    });
    assert.deepEqual(picked, [
      { workId: "wrk_bridge_desktop", hostId: "gpu-1" },
    ]);

    // 2. P1 #5: useDesktopCommands Mod+[ must not be inputSafe and must respect canNavBack
    let backCalls = 0;
    const cmdBindingsRef = {
      current: {
        bridge: mockBridge,
        snapshot: multiHostSnap,
        activeSession: null,
        activeNodeId: "local",
        activeWorkspaceId: "metis",
        primaryTab: "work" as const,
        canvasMode: "work_ledger" as const,
        sidebarOpen: true,
        diffPanelOpen: false,
        hasInspectorCwd: true,
        codeWorkspaceEnabled: false,
        terminalOpen: false,
        composerTextareaRef: { current: null },
        setPrimaryTab: () => {},
        onNavBack: () => {
          backCalls += 1;
        },
        canNavBack: false,
        setSidebarOpen: () => {},
        setDiffPanelOpen: () => {},
        setInspectorFullWidth: () => {},
        setTerminalOpen: () => {},
        toggleCommandPalette: () => {},
        openSettings: () => {},
        toggleSettings: () => {},
        toggleShortcutSheet: () => {},
        focusNextAttention: () => {},
        kb: {
          activeRegion: "stream",
          focusRegion: () => {},
          toggleFocus: () => {},
          sidebarCursorId: null,
          setSidebarCursorId: () => {},
          pendingChord: null,
          showChordHint: false,
          escStopHint: false,
          shortcutSheetOpen: false,
          setShortcutSheetOpen: () => {},
          hasOverlay: false,
          registerOverlay: () => () => {},
          commands: [],
          registerCommands: () => () => {},
          isMac: false,
        },
      },
    };
    const cmds = createDesktopCommands(cmdBindingsRef as never, {
      hasActiveSession: false,
      hasActiveGitSession: false,
      isActiveWorktreeSession: false,
      hasThemeToggle: false,
    });
    const navBackCmd = cmds.find((c) => c.id === "nav.back-stack")!;
    assert.notEqual(
      navBackCmd.inputSafe,
      true,
      "Mod+[ (nav.back-stack) must NOT set inputSafe: true",
    );
    const baseCtx = {
      region: "stream" as const,
      isTextInput: false,
      isComposing: false,
      hasOverlay: false,
      hasPendingApproval: false,
      approvalRisk: "none" as const,
      hasPendingQuestion: false,
      isStreaming: false,
      hasSelection: false,
    };
    assert.equal(
      navBackCmd.when?.(baseCtx),
      false,
      "nav.back-stack must be disabled when canNavBack === false",
    );
    cmdBindingsRef.current.canNavBack = true;
    assert.equal(
      navBackCmd.when?.(baseCtx),
      true,
      "nav.back-stack must be enabled when canNavBack === true",
    );
    assert.equal(backCalls, 0);

    // P2 #2: Mod+3 / g d / g f disabled off-session when codeWorkspaceEnabled === false
    const toggleInspCmd = cmds.find((c) => c.id === "nav.toggle-inspector")!;
    const chordDiffCmd = cmds.find((c) => c.id === "chord.diff")!;
    const chordFilesCmd = cmds.find((c) => c.id === "chord.files")!;
    assert.equal(toggleInspCmd.when?.(baseCtx), false);
    assert.equal(chordDiffCmd.when?.(baseCtx), false);
    assert.equal(chordFilesCmd.when?.(baseCtx), false);
    cmdBindingsRef.current.codeWorkspaceEnabled = true;
    assert.equal(toggleInspCmd.when?.(baseCtx), true);
    assert.equal(chordDiffCmd.when?.(baseCtx), true);
    assert.equal(chordFilesCmd.when?.(baseCtx), true);

    // 3. Full App: remote Work selection under hostScope === 'all', Mod+[ input guard, and g m viewport preservation
    const remoteBridge = {
      ...mockBridge,
      getWorkDetail: async (nodeId: string, workId: WorkId) => {
        if (nodeId === "gpu-1" && workId === "wrk_remote_train") {
          return {
            ok: true,
            data: {
              ok: true,
              work: remoteWork,
              card: multiHostSnap.workByNode!["gpu-1"]!.bridge!.standaloneWorks[0]!
                .card,
              mount: null,
              runs: [],
              artifacts: [],
              edges: [],
              events: [],
              childWorks: [],
              parentWork: null,
            },
          };
        }
        return mockBridge.getWorkDetail!(nodeId, workId);
      },
    };

    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          {
            value: {
              bridge: remoteBridge,
              snapshot: multiHostSnap,
              theme: "dark",
              setTheme: () => {},
            },
          },
          React.createElement(App),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Expand remote workspace node in multi-host Sidebar if collapsed, then click remote Work
    let remoteWorkRow = container.querySelector(
      '[data-testid="sidebar-work-row-wrk_remote_train"] .sidebar-work-main',
    );
    if (!remoteWorkRow) {
      const wsHeader = container.querySelector(
        '[data-workspace-project="ml-trainer"]',
      );
      assert.ok(wsHeader, "expected ml-trainer workspace row in multi-host Sidebar");
      const chevron = wsHeader!.querySelector(".ws-tree-chevron");
      await act(async () => {
        (chevron ?? wsHeader!).click();
      });
      remoteWorkRow = container.querySelector(
        '[data-testid="sidebar-work-row-wrk_remote_train"] .sidebar-work-main',
      );
    }
    assert.ok(remoteWorkRow, "expected remote work row in multi-host Sidebar");
    await act(async () => {
      remoteWorkRow!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const remoteHome = container.querySelector(
      '[data-testid="work-item-home-view"]',
    );
    assert.ok(
      remoteHome && remoteHome.textContent.includes("远端集群训练任务"),
      "selecting remote Work under hostScope === 'all' must route WorkItemHomeView to gpu-1",
    );

    // P1 #5: Mod+[ while focused inside an input must NOT leave L2 WorkItemHomeView
    const tempInput = win.document.createElement("input");
    container.appendChild(tempInput);
    tempInput.focus();
    await act(async () => {
      tempInput.dispatchEvent(
        new MiniEvent("keydown", { bubbles: true, ctrlKey: true, key: "[" }),
      );
    });
    assert.ok(
      container.querySelector('[data-testid="work-item-home-view"]'),
      "Mod+[ inside a text input must NOT hijack input or pop navigation stack",
    );
    tempInput.blur();
    container.removeChild(tempInput);

    // Unfocused Mod+[ returns to L0
    await act(async () => {
      win.dispatchEvent(
        new MiniEvent("keydown", { bubbles: true, ctrlKey: true, key: "[" }),
      );
      await Promise.resolve();
    });
    assert.ok(
      container.querySelector('[data-testid="work-ledger-view"]'),
      "Mod+[ outside text input must pop back to L0",
    );
    await act(async () => {
      container.querySelector('[data-testid="ledger-tab-graph"]')!.click();
      await Promise.resolve();
    });
    assert.ok(
      container.querySelector('[data-testid="work-interactive-dag"]'),
      "Graph tab must render interactive DAG after returning to L0",
    );

    // P2 #1: Adjust L0 zoom, leave via g s, return via g m -> newer L0 zoom must be preserved
    await act(async () => {
      container.querySelector('button[aria-label="放大图谱"]')!.click();
      container.querySelector('button[aria-label="放大图谱"]')!.click();
    });
    const newerZoom = container
      .querySelector('[data-testid="work-interactive-dag"]')!
      .getAttribute("data-dag-zoom");
    assert.notEqual(newerZoom, "1");
    await act(async () => {
      win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "g" }));
      win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "s" }));
    });
    await act(async () => {
      win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "g" }));
      win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "m" }));
    });
    assert.equal(
      container
        .querySelector('[data-testid="work-interactive-dag"]')!
        .getAttribute("data-dag-zoom"),
      newerZoom,
      "g m must preserve newer L0 viewport instead of reverting to stale stack stop",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});
