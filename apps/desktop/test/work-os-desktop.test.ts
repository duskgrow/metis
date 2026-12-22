import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  MetisNodeHandle,
  MetisRemoteStream,
  NodeConnectionConfig,
  NodeConnectionState,
} from "@metis/dsh-adapter";
import {
  METIS_IPC_CHANNELS,
  createNodeRpcAdapter,
  type DesktopConfig,
  type DesktopNodeItem,
  type NodeConnectionPoolLike,
} from "../dist/main.js";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";
import type {
  DesktopSnapshot,
  RendererBridge,
  WorkActionRequest,
  WorkDetailResponse,
  WorkDigestResponse,
  WorkGraphResponse,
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
// Minimal in-process DOM + fake timers harness for react-dom/client tests.
// Restores all globals cleanly on teardown (safe under --test-isolation=none).
// ---------------------------------------------------------------------------

interface WorkDomListener {
  fn: (event: WorkMiniEvent) => void;
  capture: boolean;
}

class WorkMiniEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  defaultPrevented = false;
  cancelBubble = false;
  target: WorkMiniEventTarget | null = null;
  currentTarget: WorkMiniEventTarget | null = null;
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

  constructor(
    type: string,
    init: {
      bubbles?: boolean;
      cancelable?: boolean;
      shiftKey?: boolean;
      key?: string;
      code?: string;
      keyCode?: number;
      isComposing?: boolean;
    } = {},
  ) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = init.cancelable ?? true;
    this.shiftKey = Boolean(init.shiftKey);
    this.key = init.key ?? "";
    this.code = init.code ?? "";
    this.keyCode = init.keyCode ?? 0;
    this.isComposing = Boolean(init.isComposing);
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

class WorkMiniEventTarget {
  private readonly listeners = new Map<string, WorkDomListener[]>();

  addEventListener(
    type: string,
    fn: ((event: WorkMiniEvent) => void) | null,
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
    fn: ((event: WorkMiniEvent) => void) | null,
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

  protected invokeListeners(event: WorkMiniEvent, capture: boolean): void {
    const list = this.listeners.get(event.type);
    if (!list) return;
    for (const rec of [...list]) {
      if (rec.capture !== capture) continue;
      event.currentTarget = this;
      rec.fn.call(this, event);
    }
  }

  protected getEventParent(): WorkMiniEventTarget | null {
    return null;
  }

  dispatchEvent(event: WorkMiniEvent): boolean {
    event.target = this;
    const path: WorkMiniEventTarget[] = [];
    let cur: WorkMiniEventTarget | null = this;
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

class WorkMiniNode extends WorkMiniEventTarget {
  readonly nodeType: number;
  readonly nodeName: string;
  ownerDocument: WorkMiniDocument | null;
  parentNode: WorkMiniNode | null = null;
  readonly childNodes: WorkMiniNode[] = [];
  private _nodeValue: string | null = null;

  constructor(
    nodeType: number,
    nodeName: string,
    ownerDocument: WorkMiniDocument | null,
  ) {
    super();
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  protected override getEventParent(): WorkMiniEventTarget | null {
    return this.parentNode;
  }

  get parentElement(): WorkMiniElement | null {
    return this.parentNode instanceof WorkMiniElement ? this.parentNode : null;
  }

  get firstChild(): WorkMiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): WorkMiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): WorkMiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get previousSibling(): WorkMiniNode | null {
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

  appendChild<T extends WorkMiniNode>(child: T): T {
    if (child.nodeType === 11) {
      for (const c of [...child.childNodes]) this.appendChild(c);
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends WorkMiniNode>(child: T, ref: WorkMiniNode | null): T {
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

  removeChild<T extends WorkMiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  replaceChildren(...nodes: Array<WorkMiniNode | string>): void {
    for (const c of [...this.childNodes]) {
      this.removeChild(c);
    }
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

  contains(other: WorkMiniNode | null): boolean {
    let cur: WorkMiniNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

function splitSelectorParts(selector: string, delimiter: "," | " "): string[] {
  const parts: string[] = [];
  let cur = "";
  let bracketDepth = 0;
  let parenDepth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    const isDelim =
      bracketDepth === 0 &&
      parenDepth === 0 &&
      (delimiter === "," ? ch === "," : /\s/.test(ch));
    if (isDelim) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function matchesWorkSelector(el: WorkMiniElement, selector: string): boolean {
  const trimmed = selector.trim();
  if (!trimmed) return false;
  const commaParts = splitSelectorParts(trimmed, ",");
  if (commaParts.length > 1) {
    return commaParts.some((part) => matchesWorkSelector(el, part));
  }
  const parts = splitSelectorParts(trimmed, " ");
  if (parts.length > 1) {
    const leaf = parts[parts.length - 1]!;
    if (!matchesWorkSelector(el, leaf)) return false;
    const ancestorSel = parts.slice(0, -1).join(" ");
    let cur = el.parentElement;
    while (cur) {
      if (matchesWorkSelector(cur, ancestorSel)) return true;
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
    if (rest.startsWith(":not(")) {
      let depth = 0;
      let endIdx = -1;
      for (let i = 4; i < rest.length; i += 1) {
        if (rest[i] === "(") depth += 1;
        else if (rest[i] === ")") {
          depth -= 1;
          if (depth === 0) {
            endIdx = i;
            break;
          }
        }
      }
      if (endIdx === -1) return false;
      const inner = rest.slice(5, endIdx);
      if (matchesWorkSelector(el, inner)) return false;
      rest = rest.slice(endIdx + 1);
    } else if (rest.startsWith("#")) {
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

class WorkMiniElement extends WorkMiniNode {
  readonly tagName: string;
  readonly namespaceURI: string;
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  oninput: unknown = null;
  onchange: unknown = null;
  private readonly attrs = new Map<string, string>();
  private _value = "";
  private _checked = false;
  private _selected = false;
  private _tabIndex: number | null = null;

  constructor(
    tagName: string,
    ownerDocument: WorkMiniDocument,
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

  closest(selector: string): WorkMiniElement | null {
    let cur: WorkMiniElement | null = this;
    while (cur) {
      if (matchesWorkSelector(cur, selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  get tabIndex(): number {
    if (this._tabIndex !== null) return this._tabIndex;
    const attr = this.attrs.get("tabindex");
    if (attr !== undefined) {
      const parsed = Number.parseInt(attr, 10);
      if (Number.isFinite(parsed)) return parsed;
    }
    const lower = this.tagName.toLowerCase();
    if (
      lower === "button" ||
      lower === "input" ||
      lower === "select" ||
      lower === "textarea" ||
      (lower === "a" && this.attrs.has("href"))
    ) {
      return 0;
    }
    return -1;
  }

  set tabIndex(v: number) {
    this._tabIndex = v;
    this.attrs.set("tabindex", String(v));
  }

  get id(): string {
    return this.attrs.get("id") ?? "";
  }
  set id(v: string) {
    this.attrs.set("id", String(v));
  }

  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(v: string) {
    this.attrs.set("class", String(v));
  }

  get disabled(): boolean {
    return this.attrs.has("disabled");
  }
  set disabled(v: boolean) {
    if (v) this.attrs.set("disabled", "");
    else this.attrs.delete("disabled");
  }

  get type(): string {
    return this.attrs.get("type") ?? "";
  }
  set type(v: string) {
    this.attrs.set("type", String(v));
  }

  get value(): string {
    if (this.tagName === "SELECT") {
      const sel = this.options.find((opt) => opt.selected);
      if (sel) return sel.value;
    }
    return this._value;
  }
  set value(v: string) {
    const next = String(v);
    this._value = next;
    if (this.tagName === "SELECT") {
      for (const opt of this.options) {
        opt.selected = opt.value === next;
      }
    }
  }

  get selected(): boolean {
    return this._selected;
  }
  set selected(v: boolean) {
    this._selected = Boolean(v);
  }

  get defaultSelected(): boolean {
    return this._selected;
  }
  set defaultSelected(v: boolean) {
    this._selected = Boolean(v);
  }

  get defaultValue(): string {
    return this.attrs.get("value") ?? this._value;
  }
  set defaultValue(v: string) {
    this.attrs.set("value", String(v));
    this._value = String(v);
  }

  get checked(): boolean {
    return this._checked;
  }
  set checked(v: boolean) {
    this._checked = Boolean(v);
  }

  get defaultChecked(): boolean {
    return this._checked;
  }
  set defaultChecked(v: boolean) {
    this._checked = Boolean(v);
  }

  get children(): WorkMiniElement[] {
    return this.childNodes.filter(
      (n): n is WorkMiniElement => n instanceof WorkMiniElement,
    );
  }

  get options(): WorkMiniElement[] {
    return this.querySelectorAll("option");
  }

  setAttribute(name: string, value: string): void {
    const key = name.toLowerCase();
    this.attrs.set(key, String(value));
    if (key === "value") this._value = String(value);
  }

  setAttributeNS(_ns: string | null, name: string, value: string): void {
    this.setAttribute(name, value);
  }

  getAttribute(name: string): string | null {
    const key = name.toLowerCase();
    return this.attrs.has(key) ? (this.attrs.get(key) ?? "") : null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name.toLowerCase());
  }

  focus(): void {
    if (!this.ownerDocument) return;
    const prev = this.ownerDocument.activeElement;
    if (prev === this) return;
    this.ownerDocument.activeElement = this;
    if (prev) {
      prev.dispatchEvent(new WorkMiniEvent("focusout", { bubbles: true }));
      prev.dispatchEvent(new WorkMiniEvent("blur", { bubbles: false }));
    }
    this.dispatchEvent(new WorkMiniEvent("focusin", { bubbles: true }));
    this.dispatchEvent(new WorkMiniEvent("focus", { bubbles: false }));
  }

  blur(): void {
    if (!this.ownerDocument || this.ownerDocument.activeElement !== this) return;
    this.ownerDocument.activeElement = this.ownerDocument.body;
    this.dispatchEvent(new WorkMiniEvent("focusout", { bubbles: true }));
    this.dispatchEvent(new WorkMiniEvent("blur", { bubbles: false }));
  }

  select(): void {}

  scrollIntoView(): void {}

  attachEvent(): void {}

  detachEvent(): void {}

  click(): void {
    if (this.disabled) return;
    if (this.tagName === "INPUT" && this.type === "checkbox") {
      const prev = this._checked;
      this._checked = !prev;
      const ev = new WorkMiniEvent("click", { bubbles: true, cancelable: true });
      this.dispatchEvent(ev);
      if (ev.defaultPrevented) {
        this._checked = prev;
      }
      return;
    }
    this.dispatchEvent(new WorkMiniEvent("click", { bubbles: true }));
  }

  getBoundingClientRect(): DOMRect {
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 100,
      bottom: 30,
      width: 100,
      height: 30,
      toJSON: () => ({}),
    } as DOMRect;
  }

  querySelectorAll(selector: string): WorkMiniElement[] {
    const results: WorkMiniElement[] = [];
    const walk = (node: WorkMiniNode) => {
      for (const child of node.childNodes) {
        if (child instanceof WorkMiniElement) {
          if (matchesWorkSelector(child, selector)) results.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return results;
  }

  querySelector(selector: string): WorkMiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class WorkMiniDocument extends WorkMiniNode {
  readonly defaultView: WorkMiniWindow;
  readonly documentElement: WorkMiniElement;
  readonly head: WorkMiniElement;
  readonly body: WorkMiniElement;
  activeElement: WorkMiniElement | null = null;
  oninput: unknown = null;
  onchange: unknown = null;

  constructor(win: WorkMiniWindow) {
    super(9, "#document", null);
    this.defaultView = win;
    this.documentElement = new WorkMiniElement("html", this);
    this.head = new WorkMiniElement("head", this);
    this.body = new WorkMiniElement("body", this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  protected override getEventParent(): WorkMiniEventTarget | null {
    return this.defaultView;
  }

  createElement(tag: string): WorkMiniElement {
    return new WorkMiniElement(tag, this);
  }

  createElementNS(ns: string, tag: string): WorkMiniElement {
    return new WorkMiniElement(tag, this, ns);
  }

  createTextNode(text: string): WorkMiniNode {
    const node = new WorkMiniNode(3, "#text", this);
    node.nodeValue = String(text);
    return node;
  }

  createComment(text: string): WorkMiniNode {
    const node = new WorkMiniNode(8, "#comment", this);
    node.nodeValue = String(text);
    return node;
  }

  createDocumentFragment(): WorkMiniNode {
    return new WorkMiniNode(11, "#document-fragment", this);
  }

  querySelector(selector: string): WorkMiniElement | null {
    return this.documentElement.querySelector(selector);
  }

  querySelectorAll(selector: string): WorkMiniElement[] {
    return this.documentElement.querySelectorAll(selector);
  }
}

interface WorkFakeTimer {
  id: number;
  runAt: number;
  fn: () => void;
}

class WorkMiniWindow extends WorkMiniEventTarget {
  readonly document: WorkMiniDocument;
  readonly location = { search: "" };
  readonly navigator = {
    platform: "Linux x86_64",
    userAgent: "NodeTest",
    clipboard: {
      writeText: async (_text: string) => {},
    },
  };
  innerWidth = 1440;
  innerHeight = 900;
  nowMs = 1_000;
  private nextTimerId = 1;
  private readonly timers = new Map<number, WorkFakeTimer>();
  readonly Node = WorkMiniNode;
  readonly Element = WorkMiniElement;
  readonly HTMLElement = WorkMiniElement;
  readonly Event = WorkMiniEvent;
  readonly HTMLIFrameElement = class HTMLIFrameElement {};

  constructor() {
    super();
    this.document = new WorkMiniDocument(this);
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

  requestAnimationFrame = (cb: (ts: number) => void): number =>
    this.setTimeout(() => cb(this.nowMs), 16);

  cancelAnimationFrame = (id: number): void => {
    this.clearTimeout(id);
  };

  getComputedStyle = () => ({
    display: "block",
    visibility: "visible",
  });

  getSelection = () => ({
    isCollapsed: true,
    rangeCount: 0,
    toString: () => "",
  });

  advanceTimersByTime(ms: number): void {
    const target = this.nowMs + ms;
    while (true) {
      let next: WorkFakeTimer | null = null;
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

function installWorkMiniDom(): { win: WorkMiniWindow; restore: () => void } {
  const win = new WorkMiniWindow();
  const keys = [
    "window",
    "document",
    "navigator",
    "Node",
    "Element",
    "HTMLElement",
    "Event",
    "HTMLIFrameElement",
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
  define("Node", WorkMiniNode);
  define("Element", WorkMiniElement);
  define("HTMLElement", WorkMiniElement);
  define("Event", WorkMiniEvent);
  define("HTMLIFrameElement", win.HTMLIFrameElement);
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

function setControlValue(el: WorkMiniElement, nextValue: string): void {
  el.focus();
  const setter = Object.getOwnPropertyDescriptor(
    WorkMiniElement.prototype,
    "value",
  )?.set;
  if (setter) setter.call(el, nextValue);
  else el.value = nextValue;
  const tag = el.tagName.toLowerCase();
  if (tag === "select") {
    el.dispatchEvent(new WorkMiniEvent("change", { bubbles: true }));
  } else {
    el.dispatchEvent(new WorkMiniEvent("input", { bubbles: true }));
    el.dispatchEvent(new WorkMiniEvent("change", { bubbles: true }));
    el.dispatchEvent(new WorkMiniEvent("keyup", { bubbles: true, key: "a" }));
  }
}

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const bootWorkDom = installWorkMiniDom();
const { createRoot } = await import("react-dom/client");
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { createElectronWorkActions } = await import(
  "../renderer/bridge/electron-work-actions.ts"
);
const { buildFixtureSnapshot } = await import(
  "../renderer/bridge/mock-fixtures.ts"
);
const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");
const { WorkView } = await import("../renderer/components/WorkView.tsx");
const { WorkGlassCard } = await import(
  "../renderer/components/WorkGlassCard.tsx"
);
const { WorkQaDrawer, WORK_QA_MAX_POLL_ATTEMPTS } = await import(
  "../renderer/components/WorkQaDrawer.tsx"
);
const { WorkFrictionConfirm } = await import(
  "../renderer/components/WorkFrictionConfirm.tsx"
);
const { WorkL3Drawer } = await import("../renderer/components/WorkL3Drawer.tsx");
const { SubagentInstrumentBar } = await import(
  "../renderer/components/SubagentInstrumentBar.tsx"
);
const { ThreadHeader } = await import(
  "../renderer/components/ThreadHeader.tsx"
);
const { FilesView, isWorkspaceFileEditable } = await import(
  "../renderer/components/FilesView.tsx"
);
const {
  buildDeliverablesFromSemanticDiff,
  buildFrictionChecklist,
  computeDigestCounters,
  computeWorkAttentionBadge,
  filterWorksByLens,
  formatEvolutionResultBanner,
  formatFsrsSummary,
  formatLifeRhythmSummary,
  resolveActiveLensKind,
} = await import("../renderer/components/work-view-utils.ts");
bootWorkDom.restore();

function createTestRpc(
  nodeId: string,
  fetchJson: (path: string, init?: RequestInit) => Promise<unknown> | unknown,
) {
  const handle: MetisNodeHandle = {
    nodeId,
    getState: (): NodeConnectionState => "connected",
    onStateChange: () => () => {},
    async invoke() {
      throw new Error("unexpected invoke");
    },
    openStream(): MetisRemoteStream<unknown, unknown> {
      throw new Error("unexpected stream");
    },
    onEvent() {
      return () => {};
    },
    onWaterfall() {
      return () => {};
    },
    async fetchJson<T = unknown>(path: string, init?: RequestInit): Promise<T> {
      return (await fetchJson(path, init)) as T;
    },
    async fetchText() {
      return "";
    },
    async dispose() {},
  };

  const pool: NodeConnectionPoolLike = {
    async connectNode(_cfg: NodeConnectionConfig) {
      return handle;
    },
    getNode(id: string) {
      return id === nodeId ? handle : undefined;
    },
    async disconnectNode() {},
    async disposeAll() {},
  };

  const nodes: DesktopNodeItem[] = [
    {
      id: nodeId,
      name: nodeId,
      kind: "local-private",
      status: "online",
      tags: [],
      baseUrl: "http://127.0.0.1:4790",
      authenticatedUrl: "http://127.0.0.1:4790/?token=test",
    },
  ];

  const config: DesktopConfig = {
    version: 1,
    deviceId: "dev_test",
    deviceLabel: "Test",
    publicKeyPem: "PUB",
    privateKeyPem: "PRIV",
    directNodes: [],
    enableLocalPrivate: true,
  };

  return createNodeRpcAdapter({
    getNodes: () => nodes,
    getConfig: () => config,
    pool,
    exchangeCookie: async () => "dsh_sid=test",
  });
}

test("node-rpc dispatchWork treats HTTP 404 without code or NOT_FOUND as legacy unsupported node, NEVER misclassifying ERR_NOT_FOUND", async () => {
  const seenCalls: Array<{ path: string; method: string }> = [];
  const rpc = createTestRpc("old-node", (path, init) => {
    seenCalls.push({ path, method: init?.method ?? "GET" });
    if (path.startsWith("/api/metis/work/digest")) {
      throw new Error("HTTP 404: Not Found");
    }
    if (path.startsWith("/api/metis/work/items") && init?.method === "POST") {
      throw new Error('HTTP 404: {"code":"NOT_FOUND","error":"route missing"}');
    }
    if (path.startsWith("/api/metis/work/items")) {
      throw new Error('HTTP 404: {"code":"NOT_FOUND"}');
    }
    if (path.startsWith("/api/metis/work/graph")) {
      throw new Error("HTTP 404: Not Found");
    }
    if (path.startsWith("/api/metis/work/recall")) {
      throw new Error("HTTP 404: Not Found");
    }
    if (path.startsWith("/api/metis/work/item?id=wrk_missing")) {
      throw new Error(
        'HTTP 404: {"ok":false,"code":"ERR_NOT_FOUND","error":"Work not found: wrk_missing"}',
      );
    }
    throw new Error(`unexpected path: ${path}`);
  });

  // 1. Legacy 404 on reads -> ok({ supported: false, reason: 'NODE_WORK_UNSUPPORTED', ... })
  const digestRes = await rpc.call<{ supported?: boolean; reason?: string }>(
    "old-node",
    "work:digest",
    {},
  );
  assert.equal(digestRes.ok, true);
  if (digestRes.ok) {
    assert.equal(digestRes.data.supported, false);
    assert.equal(digestRes.data.reason, "NODE_WORK_UNSUPPORTED");
  }

  const listRes = await rpc.call<{ supported?: boolean; works: unknown[] }>(
    "old-node",
    "work:list",
    {},
  );
  assert.equal(listRes.ok, true);
  if (listRes.ok) {
    assert.equal(listRes.data.supported, false);
    assert.deepEqual(listRes.data.works, []);
  }

  const graphRes = await rpc.call<{ supported?: boolean; mermaid: string }>(
    "old-node",
    "work:graph",
    {},
  );
  assert.equal(graphRes.ok, true);
  if (graphRes.ok) {
    assert.equal(graphRes.data.supported, false);
    assert.equal(graphRes.data.mermaid, "");
  }

  const recallRes = await rpc.call<{ supported?: boolean; hits: unknown[] }>(
    "old-node",
    "work:recall",
    { q: "鉴权" },
  );
  assert.equal(recallRes.ok, true);
  if (recallRes.ok) {
    assert.equal(recallRes.data.supported, false);
    assert.deepEqual(recallRes.data.hits, []);
  }

  // 2. Legacy 404 on write -> WORK_UNSUPPORTED
  const createRes = await rpc.call("old-node", "work:create", {
    title: "Test on legacy node",
  });
  assert.equal(createRes.ok, false);
  if (!createRes.ok) {
    assert.equal(createRes.code, "WORK_UNSUPPORTED");
  }

  // 3. Genuine HTTP 404 with code: 'ERR_NOT_FOUND' -> NEVER downgraded to unsupported!
  const missingRes = await rpc.call("old-node", "work:get", {
    workId: "wrk_missing",
  });
  assert.equal(missingRes.ok, false);
  if (!missingRes.ok) {
    assert.equal(missingRes.code, "ERR_NOT_FOUND");
    assert.match(missingRes.error, /wrk_missing/);
  }
  assert.ok(seenCalls.length >= 6);
});

test("node-rpc dispatchWork preserves structured details for INTENTIONAL_FRICTION_REQUIRED (400) and EXECUTOR_UNAVAILABLE (503)", async () => {
  const rpc = createTestRpc("live-node", (path, init) => {
    if (path === "/api/metis/work/action" && init?.method === "POST") {
      throw new Error(
        `HTTP 400: ${JSON.stringify({
          ok: false,
          code: "INTENTIONAL_FRICTION_REQUIRED",
          error: "Checklist incomplete",
          requiresConfirmation: true,
          requiredChecklist: ["check-1", "check-2"],
          missingChecklistItems: ["check-2"],
        })}`,
      );
    }
    if (path === "/api/metis/work/ask" && init?.method === "POST") {
      throw new Error(
        `HTTP 503: ${JSON.stringify({
          ok: false,
          code: "EXECUTOR_UNAVAILABLE",
          error: "No read-only Q&A executor configured",
          dispatched: false,
          recallHits: [
            {
              source: "artifact",
              id: "art_1",
              workId: "wrk_1",
              title: "鉴权设计",
              snippet: "15min token",
              score: 0.9,
              freshness: "fresh",
              provenanceRef: "artifact:art_1",
            },
          ],
          bootContext: {
            role: "qa",
            runKind: "ask",
            maxBytes: 12288,
            byteLength: 512,
            rotateAtWatermark: 0.72,
            allowWorkspaceWrite: false,
            allowedMcpVerbs: ["work_query", "work_recall", "work_signal"],
            systemBrief: "readonly",
            workId: "wrk_1",
            rotatedFromRunId: null,
            failedAttempts: [],
            recallPointers: [],
            artifactPointers: [],
          },
        })}`,
      );
    }
    throw new Error(`unexpected path: ${path}`);
  });

  const frictionRes = await rpc.call("live-node", "work:action", {
    workId: "wrk_1",
    action: "approve",
    checkedItems: ["check-1"],
  });
  assert.equal(frictionRes.ok, false);
  if (!frictionRes.ok) {
    assert.equal(frictionRes.code, "INTENTIONAL_FRICTION_REQUIRED");
    assert.deepEqual(frictionRes.details?.requiredChecklist, [
      "check-1",
      "check-2",
    ]);
    assert.deepEqual(frictionRes.details?.missingChecklistItems, ["check-2"]);
    assert.equal(frictionRes.details?.requiresConfirmation, true);
  }

  const askRes = await rpc.call("live-node", "work:ask", {
    workId: "wrk_1",
    question: "为什么改为 15min token?",
  });
  assert.equal(askRes.ok, false);
  if (!askRes.ok) {
    assert.equal(askRes.code, "EXECUTOR_UNAVAILABLE");
    assert.ok(Array.isArray(askRes.details?.recallHits));
    assert.equal((askRes.details?.recallHits as unknown[]).length, 1);
    assert.equal(
      (askRes.details?.bootContext as { allowWorkspaceWrite?: boolean })
        ?.allowWorkspaceWrite,
      false,
    );
  }
});

test("METIS_IPC_CHANNELS includes all 24 Work & Workspace-edit channels (23 metis:work:* + metis:workspace:writeFile)", () => {
  const workChannels = Object.values(METIS_IPC_CHANNELS).filter((v) =>
    v.startsWith("metis:work:"),
  );
  assert.equal(workChannels.length, 23);
  assert.ok(workChannels.includes("metis:work:lens"));
  assert.ok(workChannels.includes("metis:work:checkin"));
  assert.ok(workChannels.includes("metis:work:evolve"));
  assert.ok(workChannels.includes("metis:work:bridge"));
  assert.ok(workChannels.includes("metis:work:bind"));
  assert.ok(workChannels.includes("metis:work:coordinator"));
  assert.ok(workChannels.includes("metis:work:packs"));
  assert.equal(
    METIS_IPC_CHANNELS.workspaceWriteFile,
    "metis:workspace:writeFile",
  );
  const workAndWorkspaceEditChannels = [
    ...workChannels,
    METIS_IPC_CHANNELS.workspaceWriteFile,
  ];
  assert.equal(workAndWorkspaceEditChannels.length, 24);
  for (const ch of workChannels) {
    assert.ok(ch.startsWith("metis:work:"), `unexpected channel: ${ch}`);
  }
});

test("createElectronWorkActions degrades unsupported host cleanly and preserves 503 recallHits", async () => {
  const state = buildFixtureSnapshot("empty");
  let emitCount = 0;
  const fakeApi: ElectronDesktopApi = {
    work: {
      async digest() {
        return {
          ok: true,
          data: {
            ok: true,
            supported: false,
            reason: "NODE_WORK_UNSUPPORTED",
            generatedAt: new Date().toISOString(),
            attentionLevel: "L2",
            backpressure: {
              backpressured: false,
              pendingReviews: 0,
              maxPendingReviews: 0,
              recommendedAction: "dispatch_execute",
            },
            counts: {
              shaping: 0,
              ready: 0,
              active: 0,
              blocked: 0,
              review: 0,
              done: 0,
              superseded: 0,
              composted: 0,
            },
            topReady: [],
            pendingReviewCards: [],
            conflictCards: [],
            staleWorkIds: [],
            activeRuns: [],
            pool: {
              maxWorkers: 0,
              humanPrioritySlots: 0,
              activeBackground: 0,
              activeHuman: 0,
              availableBackground: 0,
              availableHuman: 0,
            },
            schemaVersion: 0,
          },
        };
      },
      async list() {
        return {
          ok: true,
          data: {
            ok: true,
            supported: false,
            reason: "NODE_WORK_UNSUPPORTED",
            works: [],
            cardsByWorkId: {},
            total: 0,
          },
        };
      },
      async get() {
        return { ok: false, code: "ERR_NOT_FOUND", error: "not found" };
      },
      async create() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "upgrade" };
      },
      async update() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "upgrade" };
      },
      async action() {
        return {
          ok: false,
          code: "INTENTIONAL_FRICTION_REQUIRED",
          error: "need checklist",
          details: {
            requiredChecklist: ["confirm-1"],
            missingChecklistItems: ["confirm-1"],
            requiresConfirmation: true,
          },
        };
      },
      async graph() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "upgrade" };
      },
      async edge() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "upgrade" };
      },
      async artifactRead() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "upgrade" };
      },
      async events() {
        return { ok: true, data: { ok: true, supported: false, events: [] } };
      },
      async ask() {
        return {
          ok: false,
          code: "EXECUTOR_UNAVAILABLE",
          error: "No model",
          details: {
            recallHits: [
              {
                source: "work",
                id: "wrk_1",
                workId: "wrk_1",
                title: "本地召回",
                snippet: "命中上下文",
                score: 0.9,
                freshness: "fresh",
                provenanceRef: "work:wrk_1",
              },
            ],
          },
        };
      },
      async askStatus() {
        return { ok: false, code: "ERR_NOT_FOUND", error: "missing" };
      },
      async askPromote() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "upgrade" };
      },
      async hygiene() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "upgrade" };
      },
      async mount() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "upgrade" };
      },
      async recall() {
        return {
          ok: true,
          data: {
            ok: true,
            supported: false,
            query: "测试",
            onlyFresh: true,
            hits: [],
          },
        };
      },
    },
  };

  const actions = createElectronWorkActions(fakeApi, state, () => {
    emitCount += 1;
  });

  const digestState = await actions.loadWorkDigest!("local");
  assert.equal(digestState.status, "unsupported");
  assert.equal(state.workByNode?.local?.status, "unsupported");
  assert.ok(emitCount >= 1);

  const askRes = await actions.askWork!("local", {
    workId: "wrk_1",
    question: "测试",
  });
  assert.equal(askRes.ok, false);
  assert.equal(askRes.code, "EXECUTOR_UNAVAILABLE");
  assert.equal(askRes.recallHits?.length, 1);

  const actRes = await actions.performWorkAction!("local", {
    workId: "wrk_1",
    action: "compost",
  });
  assert.equal(actRes.ok, false);
  assert.deepEqual(actRes.requiredChecklist, ["confirm-1"]);

  // Phase 4B-2: missing optional lens/checkin/evolve on older preload degrades cleanly without clobbering node status
  state.workByNode!.local = { status: "ready", error: null };
  const lensMissing = await actions.getWorkLens!("local", "learning");
  assert.equal(lensMissing.ok, true);
  assert.equal(lensMissing.supported, false);
  assert.equal(state.workByNode?.local?.status, "ready");

  const checkinMissing = await actions.recordWorkLifeCheckIn!("local", {
    workId: "wrk_life_1",
    outcome: "completed",
  });
  assert.equal(checkinMissing.ok, false);
  assert.equal(checkinMissing.code, "WORK_UNSUPPORTED");

  const evolveMissing = await actions.evolveWork!("local", { propose: true });
  assert.equal(evolveMissing.ok, false);
  assert.equal(evolveMissing.code, "WORK_UNSUPPORTED");
});

test("work-view-utils pure helpers filter lenses, compute counters/badges, and build checklists deterministically", () => {
  const snap = buildFixtureSnapshot("normal");
  const localWork = snap.workByNode?.local;
  assert.ok(localWork && localWork.status === "ready");
  const works = localWork.works ?? [];
  const cards = localWork.cardsByWorkId ?? {};

  const counters = computeDigestCounters(localWork.digest, works, cards);
  assert.equal(counters.review, 1);
  assert.equal(counters.ready, 2);
  assert.ok(counters.conflictOrStale >= 1);

  assert.equal(computeWorkAttentionBadge(snap.workByNode), 3);
  assert.equal(computeWorkAttentionBadge(undefined), 0);

  const decaying = filterWorksByLens(works, cards, "decaying");
  assert.ok(decaying.length >= 4);
  assert.equal(decaying[0]?.id, "wrk_learn_fsrs");

  const evolution = filterWorksByLens(works, cards, "evolution");
  assert.ok(evolution.length >= 1);
  assert.ok(evolution.every((w) => w.traits.metaWork === true || w.traits.lens === "evolution"));
  assert.equal(resolveActiveLensKind("all"), null);
  assert.equal(resolveActiveLensKind("decaying"), "learning");
  assert.equal(resolveActiveLensKind("recurring"), "life");
  assert.equal(resolveActiveLensKind("evolution"), "evolution");
  assert.match(formatLifeRhythmSummary({ currentStreak: 4, bestStreak: 9, skipCount: 1 }), /连续 4 次.*最佳 9.*温和跳过 1 次/);
  assert.equal(formatEvolutionResultBanner(2, 1), "自演化完成：新增 2 条改进项 / 跳过 1 条已有项");

  const composted = filterWorksByLens(works, cards, "composted");
  assert.ok(composted.length >= 1);
  assert.ok(composted.some((w) => w.id === "wrk_gpui_composted"));
  assert.ok(
    composted.every(
      (w) =>
        w.status === "done" ||
        w.status === "composted" ||
        w.status === "superseded",
    ),
  );

  // 2-char Chinese query match
  const cnMatch = filterWorksByLens(works, cards, "all", "鉴权");
  assert.ok(cnMatch.some((w) => w.id === "wrk_conflict_auth"));

  assert.match(
    formatFsrsSummary({ stabilityDays: 4.2, reps: 3, lapses: 1 }),
    /4\.2 天.*3 次.*1 次/,
  );

  const conflictChecklist = buildFrictionChecklist(
    "approve",
    cards.wrk_conflict_auth,
  );
  assert.equal(conflictChecklist.length, 2);

  const deliverables = buildDeliverablesFromSemanticDiff(
    cards.wrk_review_ipc?.l2.semanticDiffChunks ?? [],
  );
  assert.ok(deliverables.length >= 2);
});

test("WorkView SSR renders cleanly across normal, empty, offline, and hydrating states", () => {
  for (const fixture of ["normal", "empty", "offline", "hydrating"] as const) {
    const snap = buildFixtureSnapshot(fixture);
    const bridge = createMockBridge(fixture);
    const html = renderToStaticMarkup(
      React.createElement(
        MetisBridgeContext.Provider,
        {
          value: {
            bridge,
            snapshot: snap,
            theme: "dark",
            setTheme: () => {},
          },
        },
        React.createElement(WorkView, { snapshot: snap }),
      ),
    );
    assert.ok(html.includes('data-testid="main-pane"'));
    if (fixture === "normal") {
      assert.ok(html.includes('data-testid="work-digest-bar"'));
      assert.ok(html.includes('data-testid="work-glass-card"'));
    } else if (fixture === "empty") {
      assert.ok(html.includes('data-testid="work-empty-state"'));
    } else if (fixture === "hydrating") {
      assert.ok(html.includes('data-testid="work-loading-state"'));
    }
  }
});

// ---------------------------------------------------------------------------
// Phase 3 S3* Audit Regression Tests (P0-3, P0-4, P0-5, P1-1, P1-4, P1-5)
// ---------------------------------------------------------------------------

test("P0-3: dispatchWork / toWorkHttpError preserves >3.5 KiB 503 EXECUTOR_UNAVAILABLE payload with 8 recallHits and full bootContext", async () => {
  const recallHits = Array.from({ length: 8 }, (_, idx) => ({
    source: idx % 2 === 0 ? "artifact" : "work",
    id: `art_recall_${idx + 1}`,
    workId: `wrk_recall_${idx + 1}`,
    title: `跨项目架构约束与历史复盘条目 #${idx + 1}`,
    snippet: `第 ${idx + 1} 条召回片段：完整保留短期 Token 轮换策略、零工作区入库去重阈值、CAS 不可变制品哈希与 FSRS 遗忘曲线调参记录。`,
    score: Number((0.98 - idx * 0.04).toFixed(2)),
    freshness: idx === 7 ? "stale" : "fresh",
    provenanceRef: `artifact:art_recall_${idx + 1}`,
  }));
  const bootContext = {
    role: "qa",
    runKind: "ask",
    maxBytes: 12288,
    byteLength: 3840,
    rotateAtWatermark: 0.72,
    allowWorkspaceWrite: false,
    allowedMcpVerbs: ["work_query", "work_recall", "work_signal"],
    systemBrief:
      "Strictly read-only Q&A boot context: all workspace mutation tools and work_mutate verbs are stripped before prompt compilation. ".repeat(
        6,
      ),
    workId: "wrk_large_503",
    rotatedFromRunId: null,
    failedAttempts: [
      {
        runId: "run_prev_1",
        summary: "Previous run hit provider timeout before completion",
      },
    ],
    recallPointers: recallHits.map((h) => h.provenanceRef),
    artifactPointers: recallHits.map((h) => ({
      artifactId: h.id,
      title: h.title,
      kind: "decision",
    })),
  };
  const payloadJson = JSON.stringify({
    ok: false,
    code: "EXECUTOR_UNAVAILABLE",
    error: "No read-only Q&A executor configured on this node",
    dispatched: false,
    recallHits,
    bootContext,
  });
  assert.ok(
    Buffer.byteLength(payloadJson, "utf8") > 3500,
    `expected >3500 byte 503 payload, got ${Buffer.byteLength(payloadJson, "utf8")}`,
  );

  const rpc = createTestRpc("live-node", (path, init) => {
    if (path === "/api/metis/work/ask" && init?.method === "POST") {
      throw new Error(`HTTP 503: ${payloadJson}`);
    }
    throw new Error(`unexpected path: ${path}`);
  });

  const askRes = await rpc.call("live-node", "work:ask", {
    workId: "wrk_large_503",
    question: "为什么短期 Token 需要轮换且不可退回旧方案？",
  });
  assert.equal(askRes.ok, false);
  if (!askRes.ok) {
    assert.equal(askRes.code, "EXECUTOR_UNAVAILABLE");
    assert.ok(Array.isArray(askRes.details?.recallHits));
    const parsedHits = askRes.details?.recallHits as Array<{
      id: string;
      freshness: string;
    }>;
    assert.equal(parsedHits.length, 8);
    assert.equal(parsedHits[0]?.id, "art_recall_1");
    assert.equal(parsedHits[7]?.id, "art_recall_8");
    assert.equal(parsedHits[7]?.freshness, "stale");
    const parsedBoot = askRes.details?.bootContext as typeof bootContext;
    assert.equal(parsedBoot.allowWorkspaceWrite, false);
    assert.deepEqual(parsedBoot.allowedMcpVerbs, [
      "work_query",
      "work_recall",
      "work_signal",
    ]);
    assert.equal(parsedBoot.recallPointers.length, 8);
    assert.equal(parsedBoot.artifactPointers.length, 8);
    assert.equal(parsedBoot.systemBrief, bootContext.systemBrief);
  }
});

test("P1-1: createElectronWorkActions re-reads latest node state after await (preserving concurrent graph) and ignores out-of-order digest/graph responses", async () => {
  const state = buildFixtureSnapshot("empty");
  const baseDigest = state.workByNode!.local!.digest!;
  state.workByNode = {
    local: { status: "idle", error: null },
  };
  let emitCount = 0;

  const makeDigest = (pendingReviews: number): WorkDigestResponse => ({
    ...baseDigest,
    backpressure: {
      ...baseDigest.backpressure,
      pendingReviews,
    },
  });

  const makeWork = (id: WorkId, title: string): WorkRecordDto => ({
    id,
    title,
    summary: title,
    livingSpec: title,
    status: "ready",
    cadence: "once",
    priority: 1,
    projectKey: "metis",
    tags: [],
    parentId: null,
    createdAt: "2026-12-21T00:00:00.000Z",
    updatedAt: "2026-12-21T00:00:00.000Z",
  });

  const makeGraph = (mermaid: string): WorkGraphResponse => ({
    ok: true,
    supported: true,
    direction: "LR",
    includeTerminal: false,
    nodes: [],
    edges: [],
    mermaid,
  });

  // Part A: concurrent getWorkGraph completes while loadWorkDigest is in flight -> graph must NOT be wiped
  const digest1 = createDeferred<{ ok: true; data: WorkDigestResponse }>();
  const list1 = createDeferred<{
    ok: true;
    data: {
      ok: true;
      supported: true;
      works: WorkRecordDto[];
      cardsByWorkId: Record<string, never>;
      total: number;
    };
  }>();
  const digest2 = createDeferred<{ ok: true; data: WorkDigestResponse }>();
  const list2 = createDeferred<{
    ok: true;
    data: {
      ok: true;
      supported: true;
      works: WorkRecordDto[];
      cardsByWorkId: Record<string, never>;
      total: number;
    };
  }>();
  const graph1 = createDeferred<{ ok: true; data: WorkGraphResponse }>();
  const graph2 = createDeferred<{ ok: true; data: WorkGraphResponse }>();

  let digestCall = 0;
  let listCall = 0;
  let graphCall = 0;

  const fakeApi: ElectronDesktopApi = {
    work: {
      async digest() {
        digestCall += 1;
        return digestCall === 1 ? digest1.promise : digest2.promise;
      },
      async list() {
        listCall += 1;
        return listCall === 1 ? list1.promise : list2.promise;
      },
      async graph() {
        graphCall += 1;
        if (graphCall === 1) return { ok: true, data: makeGraph("graph LR\nA-->B") };
        if (graphCall === 2) return graph1.promise;
        return graph2.promise;
      },
      async get() {
        return { ok: false, code: "ERR_NOT_FOUND", error: "x" };
      },
      async create() {
        return { ok: false, code: "ERR", error: "x" };
      },
      async update() {
        return { ok: false, code: "ERR", error: "x" };
      },
      async action() {
        return { ok: false, code: "ERR", error: "x" };
      },
      async edge() {
        return { ok: false, code: "ERR", error: "x" };
      },
      async artifactRead() {
        return { ok: false, code: "ERR", error: "x" };
      },
      async events() {
        return { ok: true, data: { ok: true, supported: true, events: [] } };
      },
      async ask() {
        return { ok: false, code: "ERR", error: "x" };
      },
      async askStatus() {
        return { ok: false, code: "ERR", error: "x" };
      },
      async askPromote() {
        return { ok: false, code: "ERR", error: "x" };
      },
      async hygiene() {
        return { ok: false, code: "ERR", error: "x" };
      },
      async mount() {
        return { ok: false, code: "ERR", error: "x" };
      },
      async recall() {
        return {
          ok: true,
          data: { ok: true, supported: true, query: "", onlyFresh: true, hits: [] },
        };
      },
    },
  };

  const actions = createElectronWorkActions(fakeApi, state, () => {
    emitCount += 1;
  });

  const slowDigestPromise = actions.loadWorkDigest!("local");
  // Resolve graph while digest #1 is still pending
  await actions.getWorkGraph!("local");
  assert.equal(state.workByNode.local?.graph?.mermaid, "graph LR\nA-->B");

  // Fire a second newer loadWorkDigest #2 and resolve #2 BEFORE #1
  const fastDigestPromise = actions.loadWorkDigest!("local");
  digest2.resolve({ ok: true, data: makeDigest(2) });
  list2.resolve({
    ok: true,
    data: {
      ok: true,
      supported: true,
      works: [makeWork("wrk_new" as WorkId, "Fresh Digest #2")],
      cardsByWorkId: {},
      total: 1,
    },
  });
  await fastDigestPromise;
  assert.equal(state.workByNode.local?.status, "ready");
  assert.equal(state.workByNode.local?.works?.[0]?.id, "wrk_new");
  assert.equal(state.workByNode.local?.digest?.backpressure.pendingReviews, 2);
  // Concurrent graph must STILL be preserved after digest #2 merged!
  assert.equal(state.workByNode.local?.graph?.mermaid, "graph LR\nA-->B");

  const emitsAfterFastDigest = emitCount;
  // Now resolve stale digest #1 -> must be ignored without overwriting or emitting
  digest1.resolve({ ok: true, data: makeDigest(99) });
  list1.resolve({
    ok: true,
    data: {
      ok: true,
      supported: true,
      works: [makeWork("wrk_stale" as WorkId, "Stale Digest #1")],
      cardsByWorkId: {},
      total: 1,
    },
  });
  await slowDigestPromise;
  assert.equal(state.workByNode.local?.works?.[0]?.id, "wrk_new");
  assert.equal(state.workByNode.local?.digest?.backpressure.pendingReviews, 2);
  assert.equal(emitCount, emitsAfterFastDigest);

  // Part B: out-of-order getWorkGraph (#2 resolves before #1)
  const slowGraphPromise = actions.getWorkGraph!("local", { direction: "LR" });
  const fastGraphPromise = actions.getWorkGraph!("local", { direction: "TD" });
  graph2.resolve({ ok: true, data: makeGraph("graph TD\nNEW-->DONE") });
  await fastGraphPromise;
  assert.equal(state.workByNode.local?.graph?.mermaid, "graph TD\nNEW-->DONE");

  const emitsAfterFastGraph = emitCount;
  graph1.resolve({ ok: true, data: makeGraph("graph LR\nSTALE-->OLD") });
  await slowGraphPromise;
  assert.equal(state.workByNode.local?.graph?.mermaid, "graph TD\nNEW-->DONE");
  assert.equal(emitCount, emitsAfterFastGraph);
});

test("P0-4: WorkQaDrawer aborts zombie polling on unmount/new submit, resets on work switch, and stops at WORK_QA_MAX_POLL_ATTEMPTS", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const snap = buildFixtureSnapshot("normal");
  const workA = snap.workByNode!.local!.works![0]!;
  const workB = snap.workByNode!.local!.works![1]!;
  const baseBridge = createMockBridge("normal");

  const bootCtx = {
    role: "qa" as const,
    runKind: "ask" as const,
    maxBytes: 12288,
    byteLength: 256,
    rotateAtWatermark: 0.72,
    allowWorkspaceWrite: false as const,
    allowedMcpVerbs: ["work_query", "work_recall", "work_signal"],
    systemBrief: "readonly",
    workId: workA.id,
    rotatedFromRunId: null,
    failedAttempts: [],
    recallPointers: [],
    artifactPointers: [],
  };

  try {
    // 1. Unmount while askWork is in flight -> late resolution must NOT trigger pollWorkAsk or schedule timers
    const deferredAsk = createDeferred<
      Awaited<ReturnType<NonNullable<RendererBridge["askWork"]>>>
    >();
    let pollCalls = 0;
    const bridge1: RendererBridge = {
      ...baseBridge,
      askWork: async () => deferredAsk.promise,
      pollWorkAsk: async () => {
        pollCalls += 1;
        return {
          ok: true,
          data: { ok: true, runId: "run_z", status: "running", done: false, answer: "" },
        };
      },
    };

    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: bridge1, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkQaDrawer, {
              nodeId: "local",
              work: workA,
              onClose: () => {},
            }),
          ),
        ),
      );
    });

    const input1 = container.querySelector('[data-testid="work-qa-input"]')!;
    await act(async () => {
      setControlValue(input1, "关闭抽屉后是否会产生僵尸轮询？");
    });
    const submit1 = container.querySelector('[data-testid="work-qa-submit"]')!;
    await act(async () => {
      submit1.click();
    });
    // Unmount BEFORE askWork resolves
    await act(async () => {
      root.render(null);
    });
    await act(async () => {
      deferredAsk.resolve({
        ok: true,
        data: {
          ok: true,
          dispatched: true,
          workId: workA.id,
          bootContext: bootCtx,
          recallHits: [],
          run: {
            id: "run_zombie_unmount",
            workId: workA.id,
            kind: "ask",
            role: "qa",
            status: "running",
            summary: "",
            startedAt: "2026-12-21T00:00:00.000Z",
          },
        },
      });
      await Promise.resolve();
    });
    assert.equal(pollCalls, 0);
    assert.equal(win.activeTimerCount, 0);

    // 2. Second submit invalidates first run's in-flight pollWorkAsk; switching work resets state cleanly
    const stalePollDeferred = createDeferred<
      Awaited<ReturnType<NonNullable<RendererBridge["pollWorkAsk"]>>>
    >();
    let askCount = 0;
    const polledRunIds: string[] = [];
    const bridge2: RendererBridge = {
      ...baseBridge,
      askWork: async () => {
        askCount += 1;
        const runId = askCount === 1 ? "run_first" : "run_second";
        return {
          ok: true,
          data: {
            ok: true,
            dispatched: true,
            workId: workA.id,
            bootContext: bootCtx,
            recallHits: [],
            run: {
              id: runId,
              workId: workA.id,
              kind: "ask",
              role: "qa",
              status: "running",
              summary: "",
              startedAt: "2026-12-21T00:00:00.000Z",
            },
          },
        };
      },
      pollWorkAsk: async (_nodeId, runId) => {
        polledRunIds.push(runId);
        if (runId === "run_first") return stalePollDeferred.promise;
        return {
          ok: true,
          data: {
            ok: true,
            runId,
            status: "completed",
            done: true,
            answer: "第二次追问的准确回答",
          },
        };
      },
    };

    const renderQa = (targetWork: WorkRecordDto) =>
      React.createElement(
        KeyboardProvider,
        null,
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge: bridge2, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(WorkQaDrawer, {
            nodeId: "local",
            work: targetWork,
            onClose: () => {},
          }),
        ),
      );

    await act(async () => {
      root.render(renderQa(workA));
    });
    await act(async () => {
      setControlValue(
        container.querySelector('[data-testid="work-qa-input"]')!,
        "第一次追问",
      );
    });
    await act(async () => {
      container.querySelector('[data-testid="work-qa-submit"]')!.click();
    });
    // Submit Q2 while run_first poll is still pending
    await act(async () => {
      setControlValue(
        container.querySelector('[data-testid="work-qa-input"]')!,
        "第二次追问",
      );
    });
    await act(async () => {
      container.querySelector('[data-testid="work-qa-submit"]')!.click();
    });
    assert.ok(container.textContent.includes("第二次追问的准确回答"));

    // Resolve stale run_first poll -> must NOT overwrite answer or schedule timer
    await act(async () => {
      stalePollDeferred.resolve({
        ok: true,
        data: {
          ok: true,
          runId: "run_first",
          status: "running",
          done: false,
          answer: "STALE_ANSWER_MUST_NOT_APPEAR",
        },
      });
      await Promise.resolve();
    });
    assert.ok(!container.textContent.includes("STALE_ANSWER_MUST_NOT_APPEAR"));
    assert.ok(container.textContent.includes("第二次追问的准确回答"));
    assert.equal(win.activeTimerCount, 0);

    // Switch target work prop -> previous answer must be wiped cleanly
    await act(async () => {
      root.render(renderQa(workB));
    });
    assert.ok(!container.textContent.includes("第二次追问的准确回答"));

    // 3. Max poll attempts timeout stops forever-running poll cleanly
    let hangPollCount = 0;
    const bridgeHang: RendererBridge = {
      ...baseBridge,
      askWork: async () => ({
        ok: true,
        data: {
          ok: true,
          dispatched: true,
          workId: workA.id,
          bootContext: bootCtx,
          recallHits: [],
          run: {
            id: "run_hang",
            workId: workA.id,
            kind: "ask",
            role: "qa",
            status: "running",
            summary: "",
            startedAt: "2026-12-21T00:00:00.000Z",
          },
        },
      }),
      pollWorkAsk: async () => {
        hangPollCount += 1;
        return {
          ok: true,
          data: {
            ok: true,
            runId: "run_hang",
            status: "running",
            done: false,
            answer: "",
          },
        };
      },
    };

    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: bridgeHang, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkQaDrawer, {
              key: "hang-test",
              nodeId: "local",
              work: workA,
              onClose: () => {},
            }),
          ),
        ),
      );
    });
    await act(async () => {
      setControlValue(
        container.querySelector('[data-testid="work-qa-input"]')!,
        "测试轮询上限",
      );
    });
    await act(async () => {
      container.querySelector('[data-testid="work-qa-submit"]')!.click();
    });
    for (let i = 0; i < WORK_QA_MAX_POLL_ATTEMPTS + 5; i += 1) {
      await act(async () => {
        win.advanceTimersByTime(700);
        await Promise.resolve();
      });
    }
    assert.equal(hangPollCount, WORK_QA_MAX_POLL_ATTEMPTS);
    assert.equal(win.activeTimerCount, 0);
    assert.ok(
      container.textContent.includes("超时"),
      `expected honest timeout message, got: ${container.textContent}`,
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P0-5: WorkView clears offline deadlock and auto-reloads Work digest when host transitions from offline to online", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const readySnap = buildFixtureSnapshot("normal");
  const offlineSnap: DesktopSnapshot = {
    ...readySnap,
    hosts: readySnap.hosts.map((h) =>
      h.id === "local" ? { ...h, status: "offline" as const } : h,
    ),
    workByNode: {
      ...readySnap.workByNode,
      local: { status: "offline", error: null, updatedAtMs: 1000 },
    },
  };
  // Simulate host back online while workByNode.local is STILL stale "offline"
  const reconnectedStaleSnap: DesktopSnapshot = {
    ...offlineSnap,
    hosts: readySnap.hosts.map((h) =>
      h.id === "local" ? { ...h, status: "online" as const } : h,
    ),
  };

  const baseBridge = createMockBridge("normal");
  const loadedHosts: string[] = [];
  const loadDeferred = createDeferred<
    NonNullable<DesktopSnapshot["workByNode"]>[string]
  >();
  const bridge: RendererBridge = {
    ...baseBridge,
    loadWorkDigest: async (hostId) => {
      loadedHosts.push(hostId);
      return loadDeferred.promise;
    },
  };

  const renderView = (snap: DesktopSnapshot) =>
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
        React.createElement(WorkView, { snapshot: snap }),
      ),
    );

  try {
    // 1. Offline state renders offline panel and disables Refresh
    await act(async () => {
      root.render(renderView(offlineSnap));
    });
    assert.ok(container.querySelector('[data-testid="work-offline-state"]'));
    const refreshBtnOffline = container.querySelector(
      'button[aria-label="刷新 Work 视图"]',
    )!;
    assert.equal(refreshBtnOffline.disabled, true);
    assert.deepEqual(loadedHosts, []);

    // 2. Host reconnects -> offline panel clears immediately AND loadWorkDigest auto-fires!
    await act(async () => {
      root.render(renderView(reconnectedStaleSnap));
    });
    assert.equal(
      container.querySelector('[data-testid="work-offline-state"]'),
      null,
    );
    assert.deepEqual(loadedHosts, ["local"]);

    // 3. Digest resolves -> renders ready cards and enabled Refresh button
    await act(async () => {
      loadDeferred.resolve(readySnap.workByNode!.local!);
      root.render(renderView(readySnap));
    });
    assert.ok(container.querySelector('[data-testid="work-glass-card"]'));
    const refreshBtnOnline = container.querySelector(
      'button[aria-label="刷新 Work 视图"]',
    )!;
    assert.equal(refreshBtnOnline.disabled, false);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P1-4: WorkFrictionConfirm enforces Tab/Shift+Tab focus trap and guards Escape/backdrop while busy; WorkView preserves friction context, filters terminal targets, and resets on host switch", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const snap = buildFixtureSnapshot("normal");
  const localWorks = snap.workByNode!.local!.works!;
  const targetWork = localWorks[0]!;
  const nonTerminalWork = localWorks.find(
    (w) => w.id !== targetWork.id && w.status !== "composted" && w.status !== "superseded",
  )!;
  const compostedWork = localWorks.find((w) => w.status === "composted")!;
  assert.ok(compostedWork, "expected composted fixture work");

  try {
    // Part A: WorkFrictionConfirm focus trap & busy Escape/backdrop guard
    let cancelCount = 0;
    const renderConfirm = (busy: boolean) =>
      React.createElement(
        KeyboardProvider,
        null,
        React.createElement(WorkFrictionConfirm, {
          request: {
            action: "supersede",
            work: targetWork,
            targetWorkId: nonTerminalWork.id,
            reason: "保留初始决策理由",
            candidateTargets: [nonTerminalWork],
            explicitChecklist: ["已核对替代目标"],
          },
          busy,
          onCancel: () => {
            cancelCount += 1;
          },
          onConfirm: () => {},
        }),
      );

    await act(async () => {
      root.render(renderConfirm(false));
    });
    // Preserves initial reason & targetWorkId
    const reasonInput = container.querySelector("#work-friction-reason")!;
    assert.equal(reasonInput.value, "保留初始决策理由");
    const targetSelect = container.querySelector("#work-supersede-target")!;
    assert.equal(targetSelect.value, nonTerminalWork.id);

    // Default focus on Cancel button
    const cancelBtn = container.querySelector('[data-testid="work-friction-cancel"]')!;
    const closeBtn = container.querySelector('button[aria-label="关闭确认弹窗"]')!;
    assert.equal(win.document.activeElement, cancelBtn);

    // Tab on last focusable element (cancelBtn, since submit is disabled) wraps to first (closeBtn)
    await act(async () => {
      win.dispatchEvent(new WorkMiniEvent("keydown", { key: "Tab", cancelable: true }));
    });
    assert.equal(win.document.activeElement, closeBtn);

    // Shift+Tab on first focusable element wraps back to last (cancelBtn)
    await act(async () => {
      win.dispatchEvent(
        new WorkMiniEvent("keydown", { key: "Tab", shiftKey: true, cancelable: true }),
      );
    });
    assert.equal(win.document.activeElement, cancelBtn);

    // While busy === true, Escape and backdrop click MUST NOT call onCancel
    await act(async () => {
      root.render(renderConfirm(true));
    });
    await act(async () => {
      win.dispatchEvent(new WorkMiniEvent("keydown", { key: "Escape", cancelable: true }));
      container.querySelector(".work-modal-backdrop")!.click();
    });
    assert.equal(cancelCount, 0);

    // Once busy === false, Escape calls onCancel
    await act(async () => {
      root.render(renderConfirm(false));
    });
    await act(async () => {
      win.dispatchEvent(new WorkMiniEvent("keydown", { key: "Escape", cancelable: true }));
    });
    assert.equal(cancelCount, 1);

    // Part B: WorkView INTENTIONAL_FRICTION_REQUIRED fallback + terminal target exclusion + host-switch reset (frictionRequest & graphProject)
    const baseBridge = createMockBridge("normal");
    const graphCalls: Array<{ hostId: string; project?: string }> = [];
    const frictionBridge: RendererBridge = {
      ...baseBridge,
      performWorkAction: async () => ({
        ok: false,
        code: "INTENTIONAL_FRICTION_REQUIRED",
        error: "需要核验清单",
        requiredChecklist: ["服务器强制核验项"],
      }),
      getWorkGraph: async (hostId, opts) => {
        graphCalls.push({ hostId, project: opts?.project });
        return baseBridge.getWorkGraph!(hostId, opts);
      },
    };

    const supersededWork: WorkRecordDto = {
      ...compostedWork,
      id: "wrk_superseded_terminal" as WorkId,
      title: "已被替代的旧方案",
      status: "superseded",
    };
    const twoHostSnap: DesktopSnapshot = {
      ...snap,
      hosts: [
        snap.hosts[0]!,
        {
          ...snap.hosts[0]!,
          id: "remote-b",
          name: "Remote B",
          isLocal: false,
          status: "online",
        },
      ],
      workByNode: {
        local: {
          ...snap.workByNode!.local!,
          works: [...localWorks, supersededWork],
        },
        "remote-b": {
          ...snap.workByNode!.local!,
          works: [],
          cardsByWorkId: {},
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
                bridge: frictionBridge,
                snapshot: twoHostSnap,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(WorkView, { snapshot: twoHostSnap }),
          ),
        ),
      );
    });

    // 1) Quick action INTENTIONAL_FRICTION_REQUIRED fallback opens modal with server-required checklist
    const reviewPrimaryBtn = container.querySelector(
      '[data-testid="work-card-primary-wrk_review_ipc"]',
    )!;
    await act(async () => {
      reviewPrimaryBtn.click();
    });
    const fallbackModal = container.querySelector(
      '[data-testid="work-friction-confirm"]',
    );
    assert.ok(fallbackModal, "expected INTENTIONAL_FRICTION_REQUIRED fallback modal");
    assert.ok(fallbackModal!.textContent.includes("服务器强制核验项"));
    await act(async () => {
      fallbackModal!.querySelector('[data-testid="work-friction-cancel"]')!.click();
    });

    // 2) Expand L2 and open Supersede modal -> composted & superseded terminal works MUST be excluded
    await act(async () => {
      container.querySelector('[data-testid="work-card-toggle-wrk_review_ipc"]')!.click();
    });
    const supersedeBtn = container
      .querySelectorAll("button")
      .find((b) => b.textContent.trim() === "替代")!;
    assert.ok(supersedeBtn, "expected supersede button inside expanded L2");
    await act(async () => {
      supersedeBtn.click();
    });
    const modal = container.querySelector('[data-testid="work-friction-confirm"]');
    assert.ok(modal, "expected friction confirm modal to open");
    const optionValues = modal!
      .querySelectorAll("option")
      .map((opt) => opt.getAttribute("value"));
    assert.ok(
      !optionValues.includes(compostedWork.id),
      "composted terminal work must be excluded from candidateTargets",
    );
    assert.ok(
      !optionValues.includes(supersededWork.id),
      "superseded terminal work must be excluded from candidateTargets",
    );

    // 3) Switch to graph view, pick a project filter, switch host -> graphProject resets to ""
    await act(async () => {
      container.querySelector('[data-testid="work-tab-graph"]')!.click();
    });
    // Modal is STILL open from step 2 -> switching host must reset BOTH frictionRequest and graphProject!
    assert.ok(container.querySelector('[data-testid="work-friction-confirm"]'));
    const graphProjSelect = container.querySelector(
      '[data-testid="work-graph-view"] select',
    );
    if (graphProjSelect && graphProjSelect.options.length > 1) {
      const firstProj = graphProjSelect.options[1]!.getAttribute("value")!;
      await act(async () => {
        setControlValue(graphProjSelect, firstProj);
      });
      assert.equal(graphCalls[graphCalls.length - 1]?.project, firstProj);
    }
    // Switch host -> both friction modal and graphProject reset!
    const hostSelect = container.querySelector('[data-testid="work-host-selector"]')!;
    await act(async () => {
      setControlValue(hostSelect, "remote-b");
    });
    assert.equal(
      container.querySelector('[data-testid="work-friction-confirm"]'),
      null,
    );
    const remoteGraphCall = graphCalls.find((c) => c.hostId === "remote-b");
    assert.ok(remoteGraphCall, "expected getWorkGraph call for remote-b");
    assert.equal(remoteGraphCall?.project, undefined);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P1-5: WorkView ignores stale host results after switching hosts, and WorkL3Drawer lazily fetches L3, surfaces L3 errors with retry, fixes stale diff tab closure, and cleans up copy timer", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const snap = buildFixtureSnapshot("normal");
  const baseBridge = createMockBridge("normal");

  try {
    // Part A: WorkView stale host transition guard on handleQuickCreate & handleRunHygiene
    const createDeferredRes = createDeferred<
      Awaited<ReturnType<NonNullable<RendererBridge["createWork"]>>>
    >();
    const hygieneDeferredRes = createDeferred<
      Awaited<ReturnType<NonNullable<RendererBridge["runWorkHygiene"]>>>
    >();
    const twoHostSnap: DesktopSnapshot = {
      ...snap,
      hosts: [
        snap.hosts[0]!,
        {
          ...snap.hosts[0]!,
          id: "remote-b",
          name: "Remote B",
          isLocal: false,
          status: "online",
        },
      ],
      workByNode: {
        local: snap.workByNode!.local!,
        "remote-b": {
          ...snap.workByNode!.local!,
          works: [],
          cardsByWorkId: {},
        },
      },
    };
    const raceBridge: RendererBridge = {
      ...baseBridge,
      createWork: async () => createDeferredRes.promise,
      runWorkHygiene: async () => hygieneDeferredRes.promise,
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
                bridge: raceBridge,
                snapshot: twoHostSnap,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(WorkView, { snapshot: twoHostSnap }),
          ),
        ),
      );
    });

    await act(async () => {
      setControlValue(
        container.querySelector('[data-testid="work-quick-capture-input"]')!,
        "Host A 慢速创建任务",
      );
    });
    await act(async () => {
      container.querySelector('[data-testid="work-quick-capture-submit"]')!.click();
      container.querySelector('[data-testid="work-hygiene-btn"]')!.click();
    });

    // Switch to Host B BEFORE Host A's promises resolve
    await act(async () => {
      setControlValue(
        container.querySelector('[data-testid="work-host-selector"]')!,
        "remote-b",
      );
    });

    // Resolve Host A's stale responses with distinct error messages
    await act(async () => {
      createDeferredRes.resolve({
        ok: false,
        error: "STALE_HOST_A_CREATE_ERROR",
      });
      hygieneDeferredRes.resolve({
        ok: false,
        error: "STALE_HOST_A_HYGIENE_ERROR",
      });
      await Promise.resolve();
    });

    assert.ok(!container.textContent.includes("STALE_HOST_A_CREATE_ERROR"));
    assert.ok(!container.textContent.includes("STALE_HOST_A_HYGIENE_ERROR"));

    // Part B: WorkL3Drawer lazy L3-only fetch, non-silent error banner + retry, stale tab closure fix, copy timer cleanup
    const workWithCwd = snap.workByNode!.local!.works![0]!;
    const workWithoutCwd = snap.workByNode!.local!.works![1]!;
    const artifact = {
      id: "art_l3_test",
      workId: workWithCwd.id,
      kind: "decision" as const,
      title: "架构决策记录",
      l1Summary: "L1_SUMMARY_MUST_NOT_REPLACE_L3_ERROR",
      l2Detail: { decision: "strict-cas" },
      contentHash: "abcdef1234567890",
      freshness: "fresh" as const,
      createdAt: "2026-12-21T00:00:00.000Z",
    };

    const makeDetail = (
      work: WorkRecordDto,
      linkedCwd: string | null,
    ): WorkDetailResponse => ({
      ok: true,
      work,
      card: snap.workByNode!.local!.cardsByWorkId![work.id]!,
      artifacts: [artifact],
      events: [],
      edges: [],
      heritagePreview: { items: [] },
      mount: linkedCwd
        ? {
            id: "mnt_1",
            workId: work.id,
            driver: "git",
            rootPath: linkedCwd,
            mountedAt: "2026-12-21T00:00:00.000Z",
          }
        : null,
      linkedCwd,
    });

    const readCalls: Array<{ artifactId?: string; layer?: string }> = [];
    let failFirstL3 = true;

    const l3Bridge: RendererBridge = {
      ...baseBridge,
      getWorkDetail: async (_nodeId, workId) => ({
        ok: true,
        detail:
          workId === workWithCwd.id
            ? makeDetail(workWithCwd, "/repo/metis")
            : makeDetail(workWithoutCwd, null),
      }),
      readWorkArtifact: async (_nodeId, query) => {
        readCalls.push({ artifactId: query.artifactId, layer: query.layer });
        if (failFirstL3) {
          failFirstL3 = false;
          return { ok: false, error: "CAS_BLOB_READ_FAILED" };
        }
        return {
          ok: true,
          data: {
            ok: true,
            layer: "l3",
            artifact,
            cas: {
              content: "RAW_L3_CAS_TRUTH_BODY",
              truncated: false,
              totalBytes: 21,
              contentHash: artifact.contentHash,
            },
          },
        };
      },
    };

    const renderL3 = (workId: WorkId) =>
      React.createElement(
        KeyboardProvider,
        null,
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge: l3Bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(WorkL3Drawer, {
            nodeId: "local",
            workId,
            onClose: () => {},
            onSelectWork: () => {},
            onOpenAsk: () => {},
          }),
        ),
      );

    await act(async () => {
      root.render(renderL3(workWithCwd.id));
    });

    // First L3 fetch failed -> explicit non-silent error banner + retry button (NEVER l1Summary!)
    assert.equal(readCalls.length, 1);
    assert.equal(readCalls[0]?.layer, "l3");
    const errBox = container.querySelector('[data-testid="work-l3-artifact-error"]');
    assert.ok(errBox, "expected explicit L3 error banner");
    assert.ok(errBox!.textContent.includes("CAS_BLOB_READ_FAILED"));
    assert.ok(!container.textContent.includes("L1_SUMMARY_MUST_NOT_REPLACE_L3_ERROR"));

    // Click Retry -> L3 fetch succeeds and shows CAS body
    await act(async () => {
      container.querySelector('[data-testid="work-l3-artifact-retry"]')!.click();
    });
    assert.equal(readCalls.length, 2);
    assert.equal(container.querySelector('[data-testid="work-l3-artifact-error"]'), null);
    assert.ok(container.textContent.includes("RAW_L3_CAS_TRUTH_BODY"));

    // Switching to L1 and L2 must NOT trigger any extra readWorkArtifact fetches
    await act(async () => {
      container.querySelector('[data-testid="work-l3-layer-l1"]')!.click();
    });
    await act(async () => {
      container.querySelector('[data-testid="work-l3-layer-l2"]')!.click();
    });
    assert.equal(readCalls.length, 2);

    // Switch to Diff tab, then switch to a work WITHOUT linkedCwd -> stale tab closure fix resets to artifacts tab!
    await act(async () => {
      container.querySelector('[data-testid="work-l3-tab-diff"]')!.click();
    });
    assert.equal(
      container
        .querySelector('[data-testid="work-l3-tab-diff"]')!
        .getAttribute("aria-selected"),
      "true",
    );
    await act(async () => {
      root.render(renderL3(workWithoutCwd.id));
    });
    assert.equal(container.querySelector('[data-testid="work-l3-tab-diff"]'), null);
    assert.equal(
      container
        .querySelector('[data-testid="work-l3-tab-artifacts"]')!
        .getAttribute("aria-selected"),
      "true",
    );

    // Clicking copy starts 1600ms timer; unmounting drawer clears it cleanly
    await act(async () => {
      container.querySelector('button[aria-label="复制制品内容"]')!.click();
    });
    assert.ok(win.activeTimerCount >= 1);
    await act(async () => {
      root.render(null);
    });
    assert.equal(win.activeTimerCount, 0);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P0-NEW-1: Conflict card primary CTA routes to resolve_conflict (supersede_peer) with server primary checklist and succeeds against hardened mock", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const snap = buildFixtureSnapshot("normal");
  const conflictCard = snap.workByNode!.local!.cardsByWorkId!.wrk_conflict_auth!;
  const expectedPrimaryChecklist = conflictCard.l1.actions.find((a) => a.primary)?.requiresChecklist;
  assert.ok(
    expectedPrimaryChecklist && expectedPrimaryChecklist.length === 2,
    "expected 2-item primary checklist on conflict card",
  );

  // 1. buildFrictionChecklist extracts server primary checklist for resolve_conflict & falls back cleanly
  assert.deepEqual(
    buildFrictionChecklist("resolve_conflict", conflictCard),
    expectedPrimaryChecklist,
  );
  const fallbackChecklist = buildFrictionChecklist("resolve_conflict", undefined);
  assert.equal(fallbackChecklist.length, 2);
  assert.ok(fallbackChecklist[0]!.includes("冲突"));

  // 2. Hardened mock rejects non-resolve_conflict transitions out of blocked while active contradicts edge exists
  const directMockBridge = createMockBridge("normal");
  const rejectedApprove = await directMockBridge.performWorkAction!("local", {
    workId: "wrk_conflict_auth" as WorkId,
    action: "approve",
    checkedItems: expectedPrimaryChecklist,
    frictionAck: {
      confirmed: true,
      checkedItems: expectedPrimaryChecklist,
    },
  });
  assert.equal(rejectedApprove.ok, false);
  assert.equal(rejectedApprove.code, "INTENTIONAL_FRICTION_REQUIRED");

  const rejectedTransition = await directMockBridge.performWorkAction!("local", {
    workId: "wrk_conflict_auth" as WorkId,
    action: "transition",
    toStatus: "ready",
  });
  assert.equal(rejectedTransition.ok, false);
  assert.equal(rejectedTransition.code, "INTENTIONAL_FRICTION_REQUIRED");

  // 3. Clicking conflict card primary CTA in WorkView opens resolve_conflict modal with server checklist & succeeds
  const realMock = createMockBridge("normal");
  const recordedActions: Array<{
    req: WorkActionRequest;
    res: Awaited<ReturnType<NonNullable<RendererBridge["performWorkAction"]>>>;
  }> = [];
  const spyBridge: RendererBridge = {
    ...realMock,
    performWorkAction: async (hostId, req) => {
      const res = await realMock.performWorkAction!(hostId, req);
      recordedActions.push({ req, res });
      return res;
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
            { value: { bridge: spyBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkView, { snapshot: snap }),
          ),
        ),
      );
    });

    const primaryBtn = container.querySelector(
      '[data-testid="work-card-primary-wrk_conflict_auth"]',
    )!;
    assert.ok(primaryBtn, "expected primary CTA on wrk_conflict_auth");
    await act(async () => {
      primaryBtn.click();
    });

    const modal = container.querySelector('[data-testid="work-friction-confirm"]');
    assert.ok(modal, "expected WorkFrictionConfirm modal on conflict primary click");
    assert.ok(modal!.textContent.includes("裁决冲突并解除冻结"));
    for (const item of expectedPrimaryChecklist) {
      assert.ok(
        modal!.textContent.includes(item),
        `expected server primary checklist item in modal: ${item}`,
      );
    }

    const activeResolutionRadio = modal!
      .querySelectorAll('[role="radio"]')
      .find((btn) => btn.getAttribute("aria-checked") === "true");
    assert.ok(
      activeResolutionRadio?.textContent.includes("留新"),
      "expected supersede_peer selected by default",
    );

    const submitBtn = modal!.querySelector('[data-testid="work-friction-submit"]')!;
    assert.equal(submitBtn.disabled, true);

    const checkboxes = modal!.querySelectorAll('input[type="checkbox"]');
    assert.equal(checkboxes.length, expectedPrimaryChecklist.length);
    for (const box of checkboxes) {
      await act(async () => {
        box.click();
      });
    }
    assert.equal(submitBtn.disabled, false);

    await act(async () => {
      submitBtn.click();
    });

    assert.equal(recordedActions.length, 1);
    const { req, res } = recordedActions[0]!;
    assert.equal(req.workId, "wrk_conflict_auth");
    assert.equal(req.action, "resolve_conflict");
    assert.equal(req.resolution, "supersede_peer");
    assert.deepEqual(req.checkedItems, expectedPrimaryChecklist);
    assert.equal(req.frictionAck?.confirmed, true);
    assert.deepEqual(req.frictionAck?.checkedItems, expectedPrimaryChecklist);
    assert.equal(res.ok, true);
    assert.equal(res.result?.work.status, "ready");
    assert.equal(container.querySelector('[data-testid="work-friction-confirm"]'), null);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P1-NEW-1: Conflict cards hide L2 direct status-jump buttons, and INTENTIONAL_FRICTION_REQUIRED preserves toStatus and escalates conflict cards to resolve_conflict", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const snap = buildFixtureSnapshot("normal");
  const baseBridge = createMockBridge("normal");
  const actionRequests: WorkActionRequest[] = [];

  const testBridge: RendererBridge = {
    ...baseBridge,
    performWorkAction: async (_hostId, req) => {
      actionRequests.push(req);
      if (req.frictionAck?.confirmed !== true) {
        return {
          ok: false,
          code: "INTENTIONAL_FRICTION_REQUIRED",
          error: "需要核验清单",
          requiredChecklist: ["已核验状态变更影响范围"],
          requiresConfirmation: true,
        };
      }
      return {
        ok: true,
        result: {
          ok: true,
          action: req.action,
          work: {
            ...snap.workByNode!.local!.works!.find((w) => w.id === req.workId)!,
            status: req.toStatus ?? "ready",
          },
          card: snap.workByNode!.local!.cardsByWorkId![req.workId!]!,
          unlockedWorks: [],
          eventSeq: 99,
        },
      };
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
            { value: { bridge: testBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkView, { snapshot: snap }),
          ),
        ),
      );
    });

    // 1. Expand conflict card L2 -> 3-way conflict strip present; direct status-jump & redirect buttons hidden
    await act(async () => {
      container.querySelector('[data-testid="work-card-toggle-wrk_conflict_auth"]')!.click();
    });
    const conflictCardEl = container.querySelector('[data-work-id="wrk_conflict_auth"]')!;
    assert.ok(
      conflictCardEl.querySelector('[data-testid="work-conflict-strip-wrk_conflict_auth"]'),
      "expected 3-way conflict resolution strip on conflict card L2",
    );
    const conflictActionBar = conflictCardEl.querySelector(".work-l2-action-bar")!;
    const conflictBarLabels = conflictActionBar
      .querySelectorAll("button")
      .map((btn) => btn.textContent.trim());
    for (const forbidden of ["就绪", "进行中", "待审", "完成", "改向"]) {
      assert.ok(
        !conflictBarLabels.includes(forbidden),
        `conflict card L2 must not expose direct status-jump button '${forbidden}', got: ${conflictBarLabels.join(", ")}`,
      );
    }
    assert.ok(conflictBarLabels.includes("替代"));
    assert.ok(conflictBarLabels.includes("堆肥终止"));

    // 2. Non-conflict non-terminal card L2 exposes direct status-jump buttons, and INTENTIONAL_FRICTION_REQUIRED preserves toStatus
    await act(async () => {
      container.querySelector('[data-testid="work-card-toggle-wrk_review_ipc"]')!.click();
    });
    const reviewCardEl = container.querySelector('[data-work-id="wrk_review_ipc"]')!;
    const reviewActionBar = reviewCardEl.querySelector(".work-l2-action-bar")!;
    const doneJumpBtn = reviewActionBar
      .querySelectorAll("button")
      .find((btn) => btn.textContent.trim() === "完成");
    assert.ok(doneJumpBtn, "expected direct '完成' status-jump button on non-conflict card L2");

    await act(async () => {
      doneJumpBtn!.click();
    });
    assert.equal(actionRequests.length, 1);
    assert.equal(actionRequests[0]?.action, "transition");
    assert.equal(actionRequests[0]?.toStatus, "done");

    const modal = container.querySelector('[data-testid="work-friction-confirm"]');
    assert.ok(modal, "expected WorkFrictionConfirm modal on INTENTIONAL_FRICTION_REQUIRED");
    assert.ok(modal!.textContent.includes("已核验状态变更影响范围"));

    const checkbox = modal!.querySelector('input[type="checkbox"]')!;
    await act(async () => {
      checkbox.click();
    });
    await act(async () => {
      modal!.querySelector('[data-testid="work-friction-submit"]')!.click();
    });

    assert.equal(actionRequests.length, 2);
    assert.equal(actionRequests[1]?.workId, "wrk_review_ipc");
    assert.equal(actionRequests[1]?.action, "transition");
    assert.equal(actionRequests[1]?.toStatus, "done");
    assert.equal(actionRequests[1]?.frictionAck?.confirmed, true);
    assert.deepEqual(actionRequests[1]?.checkedItems, ["已核验状态变更影响范围"]);
    assert.equal(container.querySelector('[data-testid="work-friction-confirm"]'), null);

    // 3. Conflict card quick action returning INTENTIONAL_FRICTION_REQUIRED escalates to resolve_conflict (supersede_peer)
    const addArtBtn = conflictActionBar
      .querySelectorAll("button")
      .find((btn) => btn.textContent.trim() === "添加产物/教训")!;
    await act(async () => {
      addArtBtn.click();
    });
    const artTitleInput = conflictCardEl.querySelector(".work-inline-panel .work-text-input")!;
    await act(async () => {
      setControlValue(artTitleInput, "冲突补充记录");
    });
    const artSubmitBtn = conflictCardEl
      .querySelectorAll(".work-inline-panel button")
      .find((btn) => btn.textContent.trim() === "保存产物")!;
    await act(async () => {
      artSubmitBtn.click();
    });

    const escalatedModal = container.querySelector('[data-testid="work-friction-confirm"]');
    assert.ok(escalatedModal, "expected escalated resolve_conflict modal");
    assert.ok(escalatedModal!.textContent.includes("裁决冲突并解除冻结"));
    await act(async () => {
      escalatedModal!.querySelector('input[type="checkbox"]')!.click();
    });
    await act(async () => {
      escalatedModal!.querySelector('[data-testid="work-friction-submit"]')!.click();
    });

    const lastReq = actionRequests[actionRequests.length - 1]!;
    assert.equal(lastReq.workId, "wrk_conflict_auth");
    assert.equal(lastReq.action, "resolve_conflict");
    assert.equal(lastReq.resolution, "supersede_peer");
    assert.equal(lastReq.frictionAck?.confirmed, true);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

// ---------------------------------------------------------------------------
// Phase 4B-2 Tests: Work Lens / Life Check-In / Double-Loop Evolution
// ---------------------------------------------------------------------------

test("Phase 4B-2 IPC: dispatchWork handles work:lens, work:checkin, work:evolve with exact legacy 404 vs ERR_NOT_FOUND semantics", async () => {
  const seen: Array<{ path: string; method: string; body?: unknown }> = [];
  const liveRpc = createTestRpc("phase4-node", (path, init) => {
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    seen.push({ path, method: init?.method ?? "GET", body });
    if (path.startsWith("/api/metis/work/lens?kind=learning")) {
      return {
        ok: true,
        kind: "learning",
        view: {
          lens: "learning",
          generatedAt: "2026-12-21T12:00:00.000Z",
          dueNow: [],
          tide: { within24h: [], within7d: [], within14d: [], stable: [] },
          stats: { total: 2, mastered: 1, dueNowCount: 1, averageRetention: 0.88 },
          prerequisiteFrontier: [],
        },
      };
    }
    if (path === "/api/metis/work/checkin" && init?.method === "POST") {
      if ((body as { workId?: string })?.workId === "wrk_missing_life") {
        throw new Error(
          'HTTP 404: {"ok":false,"code":"ERR_NOT_FOUND","error":"Work not found: wrk_missing_life"}',
        );
      }
      return {
        ok: true,
        work: { id: "wrk_life_1", status: "done" },
        card: { cardId: "crd_1", workId: "wrk_life_1" },
        outcome: (body as { outcome?: string })?.outcome ?? "completed",
        currentStreak: 5,
        bestStreak: 9,
        nextGentleWindowAt: "2026-12-22T12:00:00.000Z",
        event: { seq: 12, id: "evt_12", ts: "2026-12-21T12:00:00.000Z", workId: "wrk_life_1", runId: null, actor: "human", type: "life.checkin", payload: {} },
      };
    }
    if (path === "/api/metis/work/evolve" && init?.method === "POST") {
      return {
        ok: true,
        proposed: true,
        generatedAt: "2026-12-21T12:00:00.000Z",
        windowDays: 30,
        minOccurrences: 2,
        clusters: [],
        createdWorks: [{ id: "wrk_meta_1", title: "Meta fix" }],
        skippedPatterns: ["contradiction:metis"],
        view: {
          lens: "evolution",
          generatedAt: "2026-12-21T12:00:00.000Z",
          windowDays: 30,
          minOccurrences: 2,
          clusters: [],
          openMetaWorks: [],
          unaddressedClusters: [],
          stats: {
            clusterCount: 1,
            openMetaWorkCount: 1,
            unaddressedClusterCount: 0,
            totalFrictionEvents: 2,
          },
        },
      };
    }
    throw new Error(`unexpected path: ${path}`);
  });

  // 1. Live happy paths
  const lensRes = await liveRpc.call<{ supported?: boolean; kind: string }>(
    "phase4-node",
    "work:lens",
    { kind: "learning" },
  );
  assert.equal(lensRes.ok, true);
  if (lensRes.ok) {
    assert.equal(lensRes.data.supported, true);
    assert.equal(lensRes.data.kind, "learning");
  }

  const checkinRes = await liveRpc.call<{ currentStreak: number; bestStreak: number }>(
    "phase4-node",
    "work:checkin",
    { workId: "wrk_life_1", outcome: "completed" },
  );
  assert.equal(checkinRes.ok, true);
  if (checkinRes.ok) {
    assert.equal(checkinRes.data.currentStreak, 5);
    assert.equal(checkinRes.data.bestStreak, 9);
  }

  const evolveRes = await liveRpc.call<{ proposed: boolean; createdWorks: unknown[]; skippedPatterns: string[] }>(
    "phase4-node",
    "work:evolve",
    { propose: true, windowDays: 30, minOccurrences: 2 },
  );
  assert.equal(evolveRes.ok, true);
  if (evolveRes.ok) {
    assert.equal(evolveRes.data.proposed, true);
    assert.equal(evolveRes.data.createdWorks.length, 1);
    assert.deepEqual(evolveRes.data.skippedPatterns, ["contradiction:metis"]);
  }

  // 2. Genuine ERR_NOT_FOUND on work:checkin MUST NOT be downgraded to WORK_UNSUPPORTED
  const missingCheckin = await liveRpc.call("phase4-node", "work:checkin", {
    workId: "wrk_missing_life",
    outcome: "skipped",
  });
  assert.equal(missingCheckin.ok, false);
  if (!missingCheckin.ok) {
    assert.equal(missingCheckin.code, "ERR_NOT_FOUND");
    assert.match(missingCheckin.error, /wrk_missing_life/);
  }

  // 3. Invalid params rejected cleanly
  const badLens = await liveRpc.call("phase4-node", "work:lens", { kind: "bogus" });
  assert.equal(badLens.ok, false);
  if (!badLens.ok) assert.equal(badLens.code, "INVALID_REQUEST");

  const badCheckin = await liveRpc.call("phase4-node", "work:checkin", {
    workId: "wrk_life_1",
    outcome: "maybe",
  });
  assert.equal(badCheckin.ok, false);
  if (!badCheckin.ok) assert.equal(badCheckin.code, "INVALID_REQUEST");

  // 4. Legacy server HTTP 404 (no code or code: NOT_FOUND) degrades cleanly
  const legacyRpc = createTestRpc("legacy-node", (path) => {
    if (path.startsWith("/api/metis/work/lens")) {
      throw new Error("HTTP 404: Not Found");
    }
    throw new Error('HTTP 404: {"code":"NOT_FOUND","error":"route missing"}');
  });

  const legacyLens = await legacyRpc.call<{ supported?: boolean; reason?: string; kind: string }>(
    "legacy-node",
    "work:lens",
    { kind: "evolution" },
  );
  assert.equal(legacyLens.ok, true);
  if (legacyLens.ok) {
    assert.equal(legacyLens.data.supported, false);
    assert.equal(legacyLens.data.reason, "NODE_WORK_UNSUPPORTED");
    assert.equal(legacyLens.data.kind, "evolution");
  }

  const legacyCheckin = await legacyRpc.call("legacy-node", "work:checkin", {
    workId: "wrk_life_1",
    outcome: "completed",
  });
  assert.equal(legacyCheckin.ok, false);
  if (!legacyCheckin.ok) assert.equal(legacyCheckin.code, "WORK_UNSUPPORTED");

  const legacyEvolve = await legacyRpc.call("legacy-node", "work:evolve", {
    propose: true,
  });
  assert.equal(legacyEvolve.ok, false);
  if (!legacyEvolve.ok) assert.equal(legacyEvolve.code, "WORK_UNSUPPORTED");
  assert.ok(seen.length >= 4);
});

test("Phase 4B-2 UI: Context-triggered Lens strips (zero clutter on '全部', Learning FSRS frontier jump, forgiving Life checkin/skip, idempotent Evolution MetaWork)", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const mockBridge = createMockBridge("normal");
  let currentSnap = await mockBridge.getSnapshot();
  const lensCalls: string[] = [];

  const trackedBridge: RendererBridge = {
    ...mockBridge,
    getWorkLens: async (hostId, query) => {
      const kind = typeof query === "string" ? query : query.kind;
      lensCalls.push(`${hostId}:${kind}`);
      return mockBridge.getWorkLens!(hostId, query);
    },
  };

  const renderWithSnap = (snap: DesktopSnapshot) =>
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        {
          value: {
            bridge: trackedBridge,
            snapshot: snap,
            theme: "dark",
            setTheme: () => {},
          },
        },
        React.createElement(WorkView, { snapshot: snap }),
      ),
    );

  const unsubscribe = mockBridge.subscribe((next) => {
    currentSnap = next;
  });

  try {
    // 1. Default '全部' view: ZERO lens panels & ZERO getWorkLens calls & ZERO life checkin buttons
    await act(async () => {
      root.render(renderWithSnap(currentSnap));
    });
    assert.equal(container.querySelector('[data-testid="work-lens-panel-learning"]'), null);
    assert.equal(container.querySelector('[data-testid="work-lens-panel-life"]'), null);
    assert.equal(container.querySelector('[data-testid="work-lens-panel-evolution"]'), null);
    assert.equal(container.querySelector('[data-testid="work-life-complete-wrk_life_walk"]'), null);
    assert.deepEqual(lensCalls, []);

    // 2. Learning ('学习' / decaying) tab: Learning FSRS strip + 4 tide buckets + clickable prerequisiteFrontier chip expands card
    await act(async () => {
      container.querySelector('[data-testid="work-lens-decaying"]')!.click();
    });
    const learningPanel = container.querySelector('[data-testid="work-lens-panel-learning"]');
    assert.ok(learningPanel, "expected Learning FSRS strip on '学习' tab");
    assert.ok(learningPanel!.textContent.includes("待复习"));
    assert.ok(learningPanel!.textContent.includes("平均保持率"));
    for (const bucket of ["within24h", "within7d", "within14d", "stable"]) {
      assert.ok(
        learningPanel!.querySelector(`[data-testid="work-learning-bucket-${bucket}"]`),
        `expected FSRS tide bucket ${bucket}`,
      );
    }
    const frontierChip = learningPanel!.querySelector(
      '[data-testid="work-frontier-chip-wrk_learn_fsrs"]',
    );
    assert.ok(frontierChip, "expected clickable prerequisiteFrontier chip for wrk_learn_fsrs");
    const learnCardBefore = container.querySelector('[data-work-id="wrk_learn_fsrs"]')!;
    assert.equal(learnCardBefore.querySelector('[data-testid="work-card-l2"]'), null);

    await act(async () => {
      frontierChip!.click();
    });
    const learnCardAfter = container.querySelector('[data-work-id="wrk_learn_fsrs"]')!;
    assert.ok(
      learnCardAfter.querySelector('[data-testid="work-card-l2"]'),
      "clicking prerequisiteFrontier chip must expand target concept card",
    );

    // 3. Life Rhythm ('生活/节律' / recurring) tab: pillar pills + 1-click 打卡完成 & 温和跳过 (zero overdue debt!)
    await act(async () => {
      container.querySelector('[data-testid="work-lens-recurring"]')!.click();
    });
    const lifePanel = container.querySelector('[data-testid="work-lens-panel-life"]');
    assert.ok(lifePanel, "expected Forgiving Life Rhythm strip on '生活/节律' tab");
    assert.ok(lifePanel!.querySelector('[data-testid="work-life-pillar-health"]'));
    assert.ok(lifePanel!.querySelector('[data-testid="work-life-pillar-craft"]'));

    // 1-click 打卡完成 on wrk_life_walk (streak 4 -> 5, best 9)
    const completeBtn = container.querySelector(
      '[data-testid="work-life-complete-wrk_life_walk"]',
    );
    assert.ok(completeBtn, "expected 1-click 打卡完成 button on recurring card");
    await act(async () => {
      completeBtn!.click();
    });
    await act(async () => {
      root.render(renderWithSnap(currentSnap));
    });
    assert.ok(
      container.textContent.includes("打卡完成：连续 5 次（历史最佳 9 次）"),
      `expected streak increment banner, got: ${container.textContent}`,
    );

    // 1-click 温和跳过 on wrk_life_weekly (streak 6 -> 0, best 6 preserved, zero overdue debt)
    const skipBtn = container.querySelector(
      '[data-testid="work-life-skip-wrk_life_weekly"]',
    );
    assert.ok(skipBtn, "expected 1-click 温和跳过 button on recurring card");
    await act(async () => {
      skipBtn!.click();
    });
    await act(async () => {
      root.render(renderWithSnap(currentSnap));
    });
    assert.ok(
      container.textContent.includes("已温和跳过（零逾期债，历史最佳 6 次已保留）"),
      `expected compassionate skip banner, got: ${container.textContent}`,
    );

    // 4. Evolution ('自演化') tab: MetaWork filter + FrictionEvent clusters + idempotent 生成改进项 (MetaWork)
    await act(async () => {
      container.querySelector('[data-testid="work-lens-evolution"]')!.click();
    });
    const evolutionPanel = container.querySelector(
      '[data-testid="work-lens-panel-evolution"]',
    );
    assert.ok(evolutionPanel, "expected Double-Loop Evolution strip on '自演化' tab");
    assert.ok(
      evolutionPanel!.querySelector(
        '[data-testid="work-friction-cluster-handback:watermark"]',
      ),
    );
    assert.ok(
      evolutionPanel!.querySelector(
        '[data-testid="work-friction-cluster-guard:err_fork_max_children"]',
      ),
    );
    assert.ok(evolutionPanel!.textContent.includes("#5"));
    assert.equal(container.querySelectorAll('[data-testid="work-glass-card"]').length, 1);

    // First click -> creates 2 new MetaWorks and skips 1 existing pattern
    const proposeBtn = evolutionPanel!.querySelector(
      '[data-testid="work-evolve-propose-btn"]',
    )!;
    await act(async () => {
      proposeBtn.click();
    });
    await act(async () => {
      root.render(renderWithSnap(currentSnap));
    });
    assert.ok(
      container.textContent.includes("新增 2 条改进项 / 跳过 1 条已有项"),
      `expected first evolve banner, got: ${container.textContent}`,
    );
    assert.equal(container.querySelectorAll('[data-testid="work-glass-card"]').length, 3);

    // Second click -> 100% idempotent (0 created, 3 skipped)
    await act(async () => {
      container.querySelector('[data-testid="work-evolve-propose-btn"]')!.click();
    });
    await act(async () => {
      root.render(renderWithSnap(currentSnap));
    });
    assert.ok(
      container.textContent.includes("新增 0 条改进项 / 跳过 3 条已有项"),
      `expected idempotent second evolve banner, got: ${container.textContent}`,
    );
    assert.equal(container.querySelectorAll('[data-testid="work-glass-card"]').length, 3);
  } finally {
    unsubscribe();
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Phase 4B-2 Race Guard: rapid tab/host switching ignores stale getWorkLens and evolveWork responses", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const snap = buildFixtureSnapshot("normal");
  const baseBridge = createMockBridge("normal");
  const slowLearningDeferred = createDeferred<
    Awaited<ReturnType<NonNullable<RendererBridge["getWorkLens"]>>>
  >();
  const slowEvolveDeferred = createDeferred<
    Awaited<ReturnType<NonNullable<RendererBridge["evolveWork"]>>>
  >();

  const twoHostSnap: DesktopSnapshot = {
    ...snap,
    hosts: [
      snap.hosts[0]!,
      {
        ...snap.hosts[0]!,
        id: "remote-b",
        name: "Remote B",
        isLocal: false,
        status: "online",
      },
    ],
    workByNode: {
      local: snap.workByNode!.local!,
      "remote-b": {
        ...snap.workByNode!.local!,
        works: [],
        cardsByWorkId: {},
      },
    },
  };

  const raceBridge: RendererBridge = {
    ...baseBridge,
    getWorkLens: async (hostId, query) => {
      const kind = typeof query === "string" ? query : query.kind;
      if (hostId === "local" && kind === "learning") {
        return slowLearningDeferred.promise;
      }
      return baseBridge.getWorkLens!(hostId, query);
    },
    evolveWork: async () => slowEvolveDeferred.promise,
  };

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
                bridge: raceBridge,
                snapshot: twoHostSnap,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(WorkView, { snapshot: twoHostSnap }),
          ),
        ),
      );
    });

    // Click Learning (slow), then immediately switch to Life (fast)
    await act(async () => {
      container.querySelector('[data-testid="work-lens-decaying"]')!.click();
    });
    await act(async () => {
      container.querySelector('[data-testid="work-lens-recurring"]')!.click();
    });
    assert.ok(container.querySelector('[data-testid="work-lens-panel-life"]'));

    // Resolve stale Learning lens with error -> MUST NOT clobber active Life strip!
    await act(async () => {
      slowLearningDeferred.resolve({
        ok: false,
        error: "STALE_LEARNING_LENS_ERROR",
      });
      await Promise.resolve();
    });
    assert.ok(container.querySelector('[data-testid="work-lens-panel-life"]'));
    assert.ok(!container.textContent.includes("STALE_LEARNING_LENS_ERROR"));

    // Switch to Evolution, click propose (slow), then switch host to remote-b before it resolves
    await act(async () => {
      container.querySelector('[data-testid="work-lens-evolution"]')!.click();
    });
    await act(async () => {
      container.querySelector('[data-testid="work-evolve-propose-btn"]')!.click();
    });
    await act(async () => {
      setControlValue(
        container.querySelector('[data-testid="work-host-selector"]')!,
        "remote-b",
      );
    });
    await act(async () => {
      slowEvolveDeferred.resolve({
        ok: false,
        error: "STALE_HOST_A_EVOLVE_ERROR",
      });
      await Promise.resolve();
    });
    assert.ok(!container.textContent.includes("STALE_HOST_A_EVOLVE_ERROR"));
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

// ---------------------------------------------------------------------------
// S3* Audit Regression Tests: P1-6a / P1-6b / P1-6c / P2-3
// ---------------------------------------------------------------------------

test("P1-6a & P1-6c: formatFsrsSummary reads real server reviewCount (without reps) and WorkGlassCard renders FSRS rating buttons on done decaying works only (never composted/superseded)", async () => {
  // 1. P1-6a: formatFsrsSummary unit checks
  assert.equal(
    formatFsrsSummary({ stabilityDays: 6.5, reviewCount: 4 }),
    "稳定度 6.5 天 · 已复习 4 次",
  );
  assert.equal(
    formatFsrsSummary({ stabilityDays: 3, reviewCount: 5, reps: 2 }),
    "稳定度 3.0 天 · 已复习 5 次",
  );
  assert.equal(
    formatFsrsSummary({
      stabilityDays: 3,
      reviewCount: Number.NaN,
      reps: 2,
      lapses: 1,
    }),
    "稳定度 3.0 天 · 已复习 2 次 · 遗忘 1 次",
  );
  assert.equal(
    formatFsrsSummary({
      stabilityDays: Number.POSITIVE_INFINITY,
      reviewCount: Number.NEGATIVE_INFINITY,
      lapses: Number.NaN,
    }),
    "",
  );

  // 2. P1-6c + P1-6a rendered card checks: done decaying renders reviewCount + FSRS buttons; composted/superseded hide FSRS buttons
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const snap = buildFixtureSnapshot("normal");
  const baseDoneWork = snap.workByNode!.local!.works!.find(
    (w) => w.id === "wrk_learn_tokio_select",
  )!;
  const baseDoneCard = snap.workByNode!.local!.cardsByWorkId![baseDoneWork.id]!;
  assert.equal(baseDoneWork.status, "done");
  assert.equal(baseDoneWork.cadence, "decaying");

  // Strip `reps` to prove card header & FSRS strip read real @metis/work-core `reviewCount`
  const doneDecayingWork: WorkRecordDto = {
    ...baseDoneWork,
    cadenceState: {
      stabilityDays: 7.5,
      reviewCount: 6,
      lapses: 0,
    },
  };
  const compostedDecayingWork: WorkRecordDto = {
    ...doneDecayingWork,
    id: "wrk_learn_composted" as WorkId,
    status: "composted",
  };
  const supersededDecayingWork: WorkRecordDto = {
    ...doneDecayingWork,
    id: "wrk_learn_superseded" as WorkId,
    status: "superseded",
  };

  const quickActions: WorkActionRequest[] = [];
  const makeCardEl = (work: WorkRecordDto) =>
    React.createElement(WorkGlassCard, {
      key: work.id,
      work,
      card: { ...baseDoneCard, workId: work.id },
      allWorks: [doneDecayingWork, compostedDecayingWork, supersededDecayingWork],
      hostWorkspaces: [],
      defaultExpanded: true,
      onQuickAction: async (req: WorkActionRequest) => {
        quickActions.push(req);
      },
      onRequestFriction: () => {},
      onMountWorkspace: async () => {},
      onInheritHeritage: async () => {},
      onOpenL3: () => {},
      onOpenAsk: () => {},
    });

  try {
    await act(async () => {
      root.render(
        React.createElement(
          "div",
          null,
          makeCardEl(doneDecayingWork),
          makeCardEl(compostedDecayingWork),
          makeCardEl(supersededDecayingWork),
        ),
      );
    });

    // Done decaying card renders reviewCount summary & all 4 FSRS rating buttons
    const doneEl = container.querySelector(
      `[data-work-id="${doneDecayingWork.id}"]`,
    )!;
    assert.ok(
      doneEl.textContent.includes("稳定度 7.5 天 · 已复习 6 次"),
      `expected server reviewCount summary on done decaying card, got: ${doneEl.textContent}`,
    );
    const doneStrip = doneEl.querySelector(
      `[data-testid="work-fsrs-strip-${doneDecayingWork.id}"]`,
    );
    assert.ok(doneStrip, "expected FSRS rating strip on status='done' decaying work");
    for (const rating of ["again", "hard", "good", "easy"] as const) {
      assert.ok(
        doneStrip!.querySelector(
          `[data-testid="work-fsrs-${rating}-${doneDecayingWork.id}"]`,
        ),
        `expected FSRS '${rating}' button on done decaying work`,
      );
    }

    // Clicking '记住了' (good) on done decaying work emits review_rating action
    await act(async () => {
      doneStrip!
        .querySelector(`[data-testid="work-fsrs-good-${doneDecayingWork.id}"]`)!
        .click();
    });
    assert.equal(quickActions.length, 1);
    assert.deepEqual(quickActions[0], {
      workId: doneDecayingWork.id,
      action: "review_rating",
      rating: "good",
    });

    // Composted and superseded decaying works MUST NOT render FSRS rating strip
    assert.equal(
      container.querySelector(
        `[data-testid="work-fsrs-strip-${compostedDecayingWork.id}"]`,
      ),
      null,
      "composted decaying work must not show FSRS rating buttons",
    );
    assert.equal(
      container.querySelector(
        `[data-testid="work-fsrs-strip-${supersededDecayingWork.id}"]`,
      ),
      null,
      "superseded decaying work must not show FSRS rating buttons",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P1-6b: active WorkLensPanel refreshes after handleQuickCreate, handleRunHygiene, and handleConfirmFriction (and never fetches on 'all' tab)", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const mockBridge = createMockBridge("normal");
  let currentSnap = await mockBridge.getSnapshot();
  const lensCalls: string[] = [];

  const trackedBridge: RendererBridge = {
    ...mockBridge,
    getWorkLens: async (hostId, query) => {
      const kind = typeof query === "string" ? query : query.kind;
      lensCalls.push(`${hostId}:${kind}`);
      return mockBridge.getWorkLens!(hostId, query);
    },
  };

  const renderWithSnap = (snap: DesktopSnapshot) =>
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        {
          value: {
            bridge: trackedBridge,
            snapshot: snap,
            theme: "dark",
            setTheme: () => {},
          },
        },
        React.createElement(WorkView, { snapshot: snap }),
      ),
    );

  const unsubscribe = mockBridge.subscribe((next) => {
    currentSnap = next;
  });

  try {
    // 1. Default 'all' tab: quick create & hygiene MUST NOT trigger getWorkLens
    await act(async () => {
      root.render(renderWithSnap(currentSnap));
    });
    assert.deepEqual(lensCalls, []);

    const quickInputAll = container.querySelector(
      '[data-testid="work-quick-capture-input"]',
    )!;
    await act(async () => {
      setControlValue(quickInputAll, "全部页新建不触发透镜请求");
    });
    await act(async () => {
      container.querySelector('[data-testid="work-quick-capture-submit"]')!.click();
    });
    await act(async () => {
      root.render(renderWithSnap(currentSnap));
    });
    assert.deepEqual(lensCalls, []);

    // 2. Switch to Learning ('decaying') tab -> initial lens load (#1)
    await act(async () => {
      container.querySelector('[data-testid="work-lens-decaying"]')!.click();
    });
    assert.deepEqual(lensCalls, ["local:learning"]);

    // 3. handleQuickCreate while Learning lens is active -> refreshes learning lens (#2)
    const quickInput = container.querySelector(
      '[data-testid="work-quick-capture-input"]',
    )!;
    await act(async () => {
      setControlValue(quickInput, "FSRS 新概念记忆节点");
    });
    await act(async () => {
      container.querySelector('[data-testid="work-quick-capture-submit"]')!.click();
    });
    await act(async () => {
      root.render(renderWithSnap(currentSnap));
    });
    assert.equal(
      lensCalls.length,
      2,
      `expected handleQuickCreate to refresh active learning lens, got: ${JSON.stringify(lensCalls)}`,
    );
    assert.equal(lensCalls[1], "local:learning");

    // 4. handleRunHygiene while Learning lens is active -> refreshes learning lens (#3)
    await act(async () => {
      container.querySelector('[data-testid="work-hygiene-btn"]')!.click();
    });
    await act(async () => {
      root.render(renderWithSnap(currentSnap));
    });
    assert.equal(
      lensCalls.length,
      3,
      `expected handleRunHygiene to refresh active learning lens, got: ${JSON.stringify(lensCalls)}`,
    );
    assert.equal(lensCalls[2], "local:learning");

    // 5. handleConfirmFriction (compost wrk_learn_fsrs) while Learning lens is active -> refreshes learning lens (#4)
    await act(async () => {
      container
        .querySelector('[data-testid="work-card-toggle-wrk_learn_fsrs"]')!
        .click();
    });
    const learnCard = container.querySelector('[data-work-id="wrk_learn_fsrs"]')!;
    const compostBtn = learnCard
      .querySelectorAll(".work-l2-action-bar button")
      .find((btn) => btn.textContent.includes("堆肥终止"))!;
    assert.ok(compostBtn, "expected '堆肥终止' button on wrk_learn_fsrs");
    await act(async () => {
      compostBtn.click();
    });
    const modal = container.querySelector('[data-testid="work-friction-confirm"]')!;
    assert.ok(modal, "expected WorkFrictionConfirm modal for compost");
    for (const box of modal.querySelectorAll('input[type="checkbox"]')) {
      await act(async () => {
        box.click();
      });
    }
    await act(async () => {
      modal.querySelector('[data-testid="work-friction-submit"]')!.click();
    });
    await act(async () => {
      root.render(renderWithSnap(currentSnap));
    });
    assert.equal(
      lensCalls.length,
      4,
      `expected handleConfirmFriction to refresh active learning lens, got: ${JSON.stringify(lensCalls)}`,
    );
    assert.equal(lensCalls[3], "local:learning");
  } finally {
    unsubscribe();
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P2-3: handleFocusLensWork clears searchQuery & recall state when target chip is filtered out, and preserves searchQuery when target is already visible", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const mockBridge = createMockBridge("normal");
  const snap = await mockBridge.getSnapshot();
  const bridgeWithRecall: RendererBridge = {
    ...mockBridge,
    recallWorks: async () => ({
      ok: true,
      data: {
        ok: true,
        supported: true,
        query: "不存在的过滤词",
        hits: [
          {
            source: "artifact",
            id: "art_mock_recall_1",
            workId: "wrk_review_ipc" as WorkId,
            title: "无关回忆命中",
            snippet: "用于验证点击芯片后会清理召回条",
            score: 0.9,
            freshness: "fresh",
            provenanceRef: "artifact:art_mock_recall_1",
          },
        ],
      },
    }),
  };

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
                bridge: bridgeWithRecall,
                snapshot: snap,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(WorkView, { snapshot: snap }),
          ),
        ),
      );
    });

    // 1. Switch to Learning ('decaying') tab
    await act(async () => {
      container.querySelector('[data-testid="work-lens-decaying"]')!.click();
    });
    assert.ok(
      container.querySelector('[data-testid="work-frontier-chip-wrk_learn_fsrs"]'),
    );

    // 2. Type a search query that filters out wrk_learn_fsrs and triggers recall strip
    const searchInput = container.querySelector('[data-testid="work-search-input"]')!;
    await act(async () => {
      setControlValue(searchInput, "不存在的过滤词");
    });
    await act(async () => {
      win.advanceTimersByTime(200);
      await Promise.resolve();
    });
    assert.equal(
      container.querySelector('[data-work-id="wrk_learn_fsrs"]'),
      null,
      "expected searchQuery to filter out wrk_learn_fsrs card",
    );
    assert.ok(
      container.querySelector(".work-recall-strip"),
      "expected recall strip to be visible before chip click",
    );

    // 3. Click frontier chip -> clears searchQuery + recall strip, reveals & expands wrk_learn_fsrs!
    await act(async () => {
      container
        .querySelector('[data-testid="work-frontier-chip-wrk_learn_fsrs"]')!
        .click();
    });
    assert.equal(
      container.querySelector('[data-testid="work-search-input"]')!.value,
      "",
      "expected searchQuery cleared when target card was filtered out",
    );
    assert.equal(
      container.querySelector(".work-recall-strip"),
      null,
      "expected recall strip cleared alongside searchQuery",
    );
    const revealedCard = container.querySelector('[data-work-id="wrk_learn_fsrs"]');
    assert.ok(revealedCard, "expected wrk_learn_fsrs card revealed after chip click");
    assert.ok(
      revealedCard!.querySelector('[data-testid="work-card-l2"]'),
      "expected revealed wrk_learn_fsrs card to be expanded",
    );

    // 4. When searchQuery matches the target card, clicking the chip MUST preserve searchQuery
    await act(async () => {
      setControlValue(
        container.querySelector('[data-testid="work-search-input"]')!,
        "Pin",
      );
    });
    assert.ok(
      container.querySelector('[data-work-id="wrk_learn_fsrs"]'),
      "expected wrk_learn_fsrs visible under matching search query",
    );
    await act(async () => {
      container
        .querySelector('[data-testid="work-frontier-chip-wrk_learn_fsrs"]')!
        .click();
    });
    assert.equal(
      container.querySelector('[data-testid="work-search-input"]')!.value,
      "Pin",
      "expected matching searchQuery to be preserved when target card is already visible",
    );

    // 5. Same search-clear guarantee on Life ('recurring') tab gentle nudge chip
    await act(async () => {
      container.querySelector('[data-testid="work-lens-recurring"]')!.click();
    });
    await act(async () => {
      setControlValue(
        container.querySelector('[data-testid="work-search-input"]')!,
        "不会命中任何生活节律",
      );
    });
    assert.equal(
      container.querySelector('[data-work-id="wrk_life_walk"]'),
      null,
      "expected searchQuery to hide wrk_life_walk",
    );
    await act(async () => {
      container
        .querySelector('[data-testid="work-life-nudge-wrk_life_walk"]')!
        .click();
    });
    assert.equal(
      container.querySelector('[data-testid="work-search-input"]')!.value,
      "",
    );
    const revealedLifeCard = container.querySelector('[data-work-id="wrk_life_walk"]');
    assert.ok(revealedLifeCard, "expected wrk_life_walk revealed after nudge chip click");
    assert.ok(
      revealedLifeCard!.querySelector('[data-testid="work-card-l2"]'),
      "expected wrk_life_walk expanded after nudge chip click",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

// ---------------------------------------------------------------------------
// Stage 5B-1: Bridge IPC Channels, File Self-Editing, SubagentInstrumentBar,
// and ThreadHeader Work Breadcrumb / Binding
// ---------------------------------------------------------------------------

test("node-rpc-dispatch handles work:bridge, work:bind, work:coordinator, work:packs, and workspace:writeFile incl. 409 FILE_CONFLICT & legacy 404 separation", async () => {
  const seenCalls: Array<{ method: string; path: string; body?: unknown }> = [];
  const rpc = createTestRpc("node-v4", (path, init) => {
    const method = init?.method ?? "GET";
    let parsedBody: unknown;
    if (typeof init?.body === "string" && init.body) {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        parsedBody = init.body;
      }
    }
    seenCalls.push({ method, path, body: parsedBody });

    if (path.startsWith("/api/metis/work/bridge") && method === "GET") {
      return {
        ok: true,
        supported: true,
        schemaVersion: 4,
        telemetry: {
          runningSessions: 1,
          runningSubagents: 1,
          pendingBlockingCount: 1,
          pendingAsyncCount: 0,
          autoCompletedRecentCount: 2,
          activeWorkspacesCount: 2,
          generatedAt: "2026-12-21T12:00:00.000Z",
        },
        pendingInteractions: [],
        connectedClusters: [],
        standaloneWorks: [],
        recentAutonomousFeed: [],
        sessionBindings: { "s-1": "wrk_bridge_desktop" },
        coordinatorSessions: { "bridge:local": "s-1" },
        installedPacks: [],
      };
    }

    if (path === "/api/metis/work/bind" && method === "POST") {
      const payload = parsedBody as {
        action?: string;
        sessionId?: string;
        workId?: string;
      };
      if (payload.workId === "wrk_missing") {
        throw new Error(
          'HTTP 404: {"ok":false,"code":"ERR_NOT_FOUND","error":"Work not found"}',
        );
      }
      return {
        ok: true,
        action: payload.action ?? "bind",
        sessionId: payload.sessionId ?? "s-2",
        workId:
          payload.action === "unbind" ? null : (payload.workId ?? "wrk_1"),
        bound: payload.action !== "unbind",
        sessionBindings:
          payload.action === "unbind" ? {} : { "s-2": "wrk_1" },
      };
    }

    if (path.startsWith("/api/metis/work/coordinator") && method === "GET") {
      return {
        ok: true,
        scopeKey: "bridge:local",
        sessionId: "s-1",
        coordinatorSessions: { "bridge:local": "s-1" },
      };
    }

    if (path === "/api/metis/work/coordinator" && method === "POST") {
      return {
        ok: true,
        scopeKey: "bridge:local",
        sessionId: "s-9",
        previousSessionId: "s-1",
        rotated: true,
        coordinatorSessions: { "bridge:local": "s-9" },
      };
    }

    if (path === "/api/metis/work/packs" && method === "GET") {
      return {
        ok: true,
        installedPacks: [
          {
            id: "code_workspace",
            name: "代码与工作区",
            description: "工作区文件与改动视图",
            defaultInstalled: true,
            installed: true,
            slots: ["work_home_files"],
          },
        ],
      };
    }

    if (path === "/api/metis/work/packs" && method === "POST") {
      const payload = parsedBody as { action?: string; packId?: string };
      return {
        ok: true,
        action: payload.action ?? "install",
        packId: payload.packId ?? "spaced_review",
        installedPacks: [
          {
            id: "spaced_review",
            name: "间隔复习",
            description: "间隔复习队列",
            defaultInstalled: false,
            installed: payload.action === "install",
            slots: ["work_cadence_review"],
          },
        ],
      };
    }

    if (path === "/api/metis/workspace-file" && method === "PUT") {
      const payload = parsedBody as {
        path?: string;
        content?: string;
        expectedSha256?: string;
      };
      if (payload.expectedSha256 === "stale_sha") {
        throw new Error(
          'HTTP 409: {"ok":false,"code":"FILE_CONFLICT","error":"file-modified-on-disk","currentMtimeMs":1735000123456,"currentSha256":"fresh_disk_sha_999"}',
        );
      }
      if (payload.path === "missing.txt") {
        throw new Error(
          'HTTP 404: {"ok":false,"code":"FILE_NOT_FOUND","error":"file-not-found"}',
        );
      }
      return {
        ok: true,
        path: payload.path ?? "README.md",
        sizeBytes: (payload.content ?? "").length,
        mtimeMs: 1735000999000,
        sha256: "new_sha_abc123",
      };
    }

    throw new Error(`HTTP 404: Not Found (${method} ${path})`);
  });

  const bridgeRes = await rpc.call<{ schemaVersion?: number }>(
    "node-v4",
    "work:bridge",
    {},
  );
  assert.equal(bridgeRes.ok, true);
  if (bridgeRes.ok) assert.equal(bridgeRes.data.schemaVersion, 4);

  const bindOk = await rpc.call<{ bound?: boolean }>("node-v4", "work:bind", {
    action: "bind",
    sessionId: "s-2",
    workId: "wrk_1",
  });
  assert.equal(bindOk.ok, true);
  if (bindOk.ok) assert.equal(bindOk.data.bound, true);

  // Structured ERR_NOT_FOUND must NOT be misclassified as WORK_UNSUPPORTED
  const bindMissing = await rpc.call("node-v4", "work:bind", {
    action: "bind",
    sessionId: "s-2",
    workId: "wrk_missing",
  });
  assert.equal(bindMissing.ok, false);
  if (!bindMissing.ok) assert.equal(bindMissing.code, "ERR_NOT_FOUND");

  const coordGet = await rpc.call<{ sessionId?: string }>(
    "node-v4",
    "work:coordinator",
    { op: "get", scopeKey: "bridge:local" },
  );
  assert.equal(coordGet.ok, true);
  if (coordGet.ok) assert.equal(coordGet.data.sessionId, "s-1");

  const coordSet = await rpc.call<{ rotated?: boolean }>(
    "node-v4",
    "work:coordinator",
    {
      op: "set",
      scopeKey: "bridge:local",
      sessionId: "s-9",
      rotate: true,
    },
  );
  assert.equal(coordSet.ok, true);
  if (coordSet.ok) assert.equal(coordSet.data.rotated, true);

  const packsList = await rpc.call<{ installedPacks?: unknown[] }>(
    "node-v4",
    "work:packs",
    { op: "list" },
  );
  assert.equal(packsList.ok, true);
  if (packsList.ok) assert.equal(packsList.data.installedPacks?.length, 1);

  const packsInstall = await rpc.call<{ packId?: string }>(
    "node-v4",
    "work:packs",
    { action: "install", packId: "spaced_review" },
  );
  assert.equal(packsInstall.ok, true);
  if (packsInstall.ok) assert.equal(packsInstall.data.packId, "spaced_review");

  const writeOk = await rpc.call<{ sha256?: string }>(
    "node-v4",
    "workspace:writeFile",
    { cwd: "/repo", path: "README.md", content: "# Updated\n" },
  );
  assert.equal(writeOk.ok, true);
  if (writeOk.ok) assert.equal(writeOk.data.sha256, "new_sha_abc123");

  // 409 FILE_CONFLICT preserves currentMtimeMs & currentSha256 in details
  const writeConflict = await rpc.call("node-v4", "workspace:writeFile", {
    cwd: "/repo",
    path: "README.md",
    content: "# Conflicting\n",
    expectedSha256: "stale_sha",
  });
  assert.equal(writeConflict.ok, false);
  if (!writeConflict.ok) {
    assert.equal(writeConflict.code, "FILE_CONFLICT");
    assert.equal(writeConflict.details?.currentMtimeMs, 1735000123456);
    assert.equal(writeConflict.details?.currentSha256, "fresh_disk_sha_999");
  }

  // Structured FILE_NOT_FOUND stays FILE_NOT_FOUND (not UNSUPPORTED_METHOD)
  const writeNotFound = await rpc.call("node-v4", "workspace:writeFile", {
    cwd: "/repo",
    path: "missing.txt",
    content: "x",
  });
  assert.equal(writeNotFound.ok, false);
  if (!writeNotFound.ok) assert.equal(writeNotFound.code, "FILE_NOT_FOUND");

  // Legacy host returning bare HTTP 404 degrades gracefully
  const legacyRpc = createTestRpc("node-legacy", () => {
    throw new Error("HTTP 404: Not Found");
  });
  const legacyBridge = await legacyRpc.call<{ supported?: boolean }>(
    "node-legacy",
    "work:bridge",
    {},
  );
  assert.equal(legacyBridge.ok, true);
  if (legacyBridge.ok) assert.equal(legacyBridge.data.supported, false);

  const legacyCoord = await legacyRpc.call<{ supported?: boolean }>(
    "node-legacy",
    "work:coordinator",
    { op: "get" },
  );
  assert.equal(legacyCoord.ok, true);
  if (legacyCoord.ok) assert.equal(legacyCoord.data.supported, false);

  const legacyPacks = await legacyRpc.call<{ supported?: boolean }>(
    "node-legacy",
    "work:packs",
    { op: "list" },
  );
  assert.equal(legacyPacks.ok, true);
  if (legacyPacks.ok) assert.equal(legacyPacks.data.supported, false);

  const legacyWrite = await legacyRpc.call(
    "node-legacy",
    "workspace:writeFile",
    { cwd: "/repo", path: "README.md", content: "hello" },
  );
  assert.equal(legacyWrite.ok, false);
  if (!legacyWrite.ok) assert.equal(legacyWrite.code, "UNSUPPORTED");
  assert.ok(
    seenCalls.some(
      (r) => r.method === "PUT" && r.path === "/api/metis/workspace-file",
    ),
  );
});

test("createElectronWorkActions guards loadWorkBridge races monotonically and patches bridge state on bind/coordinator/packs", async () => {
  const state = buildFixtureSnapshot("normal");
  const d1 = createDeferred<{
    ok: true;
    data: NonNullable<NonNullable<DesktopSnapshot["workByNode"]>[string]["bridge"]>;
  }>();
  const d2 = createDeferred<{
    ok: true;
    data: NonNullable<NonNullable<DesktopSnapshot["workByNode"]>[string]["bridge"]>;
  }>();
  let bridgeCalls = 0;

  const baseBridge = state.workByNode!.local!.bridge!;
  const fakeApi: ElectronDesktopApi = {
    work: {
      async digest() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "unused" };
      },
      async list() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "unused" };
      },
      async get() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "unused" };
      },
      async create() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "unused" };
      },
      async update() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "unused" };
      },
      async action() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "unused" };
      },
      async graph() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "unused" };
      },
      async edge() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "unused" };
      },
      async artifactRead() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "unused" };
      },
      async events() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "unused" };
      },
      async ask() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "unused" };
      },
      async askStatus() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "unused" };
      },
      async askPromote() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "unused" };
      },
      async hygiene() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "unused" };
      },
      async mount() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "unused" };
      },
      async recall() {
        return { ok: false, code: "WORK_UNSUPPORTED", error: "unused" };
      },
      async bridge() {
        bridgeCalls += 1;
        return bridgeCalls === 1 ? d1.promise : d2.promise;
      },
      async bind(req) {
        return {
          ok: true,
          data: {
            ok: true,
            action: req.action,
            sessionId: req.sessionId,
            workId: req.action === "bind" ? (req.workId ?? null) : null,
            bound: req.action === "bind",
            sessionBindings:
              req.action === "bind" && req.workId
                ? { [req.sessionId]: req.workId }
                : {},
          },
        };
      },
      async coordinator(req) {
        return {
          ok: true,
          data: {
            ok: true,
            scopeKey: req.scopeKey ?? "bridge:local",
            sessionId: req.sessionId ?? "s-coord-2",
            coordinatorSessions: {
              [req.scopeKey ?? "bridge:local"]: req.sessionId ?? "s-coord-2",
            },
          },
        };
      },
      async packs(req) {
        return {
          ok: true,
          data: {
            ok: true,
            action: req.action,
            packId: req.packId,
            installedPacks: baseBridge.installedPacks.map((p) =>
              p.id === req.packId
                ? { ...p, installed: req.action === "install" }
                : p,
            ),
          },
        };
      },
    },
  };

  let emits = 0;
  const actions = createElectronWorkActions(fakeApi, state, () => {
    emits += 1;
  });

  const p1 = actions.loadWorkBridge!("local");
  const p2 = actions.loadWorkBridge!("local");

  d2.resolve({
    ok: true,
    data: { ...baseBridge, sessionBindings: { "s-fresh": "wrk_bridge_desktop" } },
  });
  await p2;
  assert.equal(
    state.workByNode!.local!.bridge!.sessionBindings["s-fresh"],
    "wrk_bridge_desktop",
  );

  d1.resolve({
    ok: true,
    data: { ...baseBridge, sessionBindings: { "s-stale": "wrk_bridge_core" } },
  });
  await p1;
  assert.equal(
    state.workByNode!.local!.bridge!.sessionBindings["s-fresh"],
    "wrk_bridge_desktop",
  );
  assert.equal(
    state.workByNode!.local!.bridge!.sessionBindings["s-stale"],
    undefined,
  );
  assert.ok(state.workByNode!.local!.digest);

  const bindRes = await actions.bindSessionToWork!("local", {
    action: "bind",
    sessionId: "s-2",
    workId: "wrk_bridge_docs",
  });
  assert.equal(bindRes.ok, true);
  assert.equal(
    state.workByNode!.local!.bridge!.sessionBindings["s-2"],
    "wrk_bridge_docs",
  );

  const coordRes = await actions.setWorkCoordinator!("local", {
    scopeKey: "bridge:local",
    sessionId: "s-coord-9",
  });
  assert.equal(coordRes.ok, true);
  assert.equal(
    state.workByNode!.local!.bridge!.coordinatorSessions["bridge:local"],
    "s-coord-9",
  );

  const packRes = await actions.mutateWorkPack!("local", {
    action: "install",
    packId: "spaced_review",
  });
  assert.equal(packRes.ok, true);
  assert.equal(
    state.workByNode!.local!.bridge!.installedPacks.find(
      (p) => p.id === "spaced_review",
    )?.installed,
    true,
  );
  assert.ok(emits >= 4);
});

test("createMockBridge exposes Bridge v4 dataset and supports mock writeWorkspaceFile with conflict detection", async () => {
  const bridge = createMockBridge("normal");
  const bridgeRes = await bridge.loadWorkBridge!("local");
  assert.equal(bridgeRes.ok, true);
  assert.equal(bridgeRes.supported, true);
  const data = bridgeRes.bridge!;
  assert.equal(data.schemaVersion, 4);
  assert.ok(
    data.connectedClusters.some(
      (c) =>
        c.nodes.some((n) => n.work.title === "梳理 Work 核心接口") &&
        c.nodes.some((n) => n.work.title === "重写 Metis 桌面端") &&
        c.nodes.some((n) => n.work.title === "更新跨端接入文档"),
    ),
    "expected connected flagship cross-workspace cluster in mock Bridge",
  );
  assert.ok(
    data.standaloneWorks.some((n) => n.work.title === "系统梳理知识体系"),
  );
  assert.ok(
    data.standaloneWorks.some((n) => n.work.title === "筹备个人计划"),
  );
  assert.equal(data.pendingInteractions.length, 6);
  assert.ok(data.recentAutonomousFeed.length > 0);
  assert.equal(data.sessionBindings["s-1"], "wrk_bridge_desktop");
  assert.equal(
    data.installedPacks.find((p) => p.id === "code_workspace")?.installed,
    true,
  );
  assert.equal(
    data.installedPacks.find((p) => p.id === "spaced_review")?.installed,
    false,
  );
  assert.equal(
    data.installedPacks.find((p) => p.id === "recurring_habits")?.installed,
    false,
  );

  const packMut = await bridge.mutateWorkPack!("local", {
    action: "install",
    packId: "recurring_habits",
  });
  assert.equal(packMut.ok, true);
  assert.equal(
    packMut.data?.installedPacks.find((p) => p.id === "recurring_habits")
      ?.installed,
    true,
  );

  const save1 = await bridge.writeWorkspaceFile!("local", {
    cwd: "~/project/metis",
    path: "README.md",
    content: "# Metis Updated\n",
  });
  assert.equal(save1.ok, true);
  assert.ok(save1.result?.sha256);
  const readBack = await bridge.readWorkspaceFile("local", "README.md");
  assert.equal(readBack, "# Metis Updated\n");

  const conflict = await bridge.writeWorkspaceFile!("local", {
    cwd: "~/project/metis",
    path: "README.md",
    content: "# Should Conflict\n",
    expectedSha256: "0000000000000000",
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "FILE_CONFLICT");
  assert.equal(conflict.currentSha256, save1.result!.sha256);
  assert.equal(conflict.currentMtimeMs, save1.result!.mtimeMs);
});

test("SubagentInstrumentBar SSR renders transparent status, elapsed timer, model/tokens, stop and return controls", () => {
  const snap = buildFixtureSnapshot("normal");
  const baseSession = snap.sessions[0]!;
  const runningSubagent = {
    ...baseSession,
    id: "sub-run-1",
    parentSessionId: "s-1",
    origin: "subagent" as const,
    subagentMode: "one-shot" as const,
    subagentLabel: "代码巡检子代理",
    subagentCanCancel: true,
    status: "running" as const,
    model: "claude-sonnet-4-6",
    subagentTiming: {
      settledMs: 5_000,
      active: { since: 1_000_000, through: 1_008_000 },
    },
    telemetry: {
      ...baseSession.telemetry,
      uncachedInputTokens: 12_500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 3_200,
    },
  };

  const runningHtml = renderToStaticMarkup(
    React.createElement(SubagentInstrumentBar, {
      session: runningSubagent,
      parentSessionTitle: "主对话",
      onStopSubagent: () => {},
      onReturnToParent: () => {},
      now: () => 1_012_000,
    }),
  );
  assert.ok(runningHtml.includes('data-testid="subagent-instrument-bar"'));
  assert.ok(runningHtml.includes("代码巡检子代理"));
  assert.ok(runningHtml.includes("运行中"));
  assert.ok(runningHtml.includes("17s"));
  assert.ok(runningHtml.includes("claude-sonnet-4-6"));
  assert.ok(runningHtml.includes("输入 12.5k / 输出 3.2k"));
  assert.ok(runningHtml.includes('data-testid="subagent-instrument-stop-btn"'));
  assert.ok(runningHtml.includes("停止子代理"));
  assert.ok(runningHtml.includes('data-testid="subagent-instrument-back-btn"'));
  assert.ok(runningHtml.includes("返回主对话"));
  assert.ok(runningHtml.includes("g p"));

  const doneHtml = renderToStaticMarkup(
    React.createElement(SubagentInstrumentBar, {
      session: {
        ...runningSubagent,
        status: "idle" as const,
        subagentTiming: { settledMs: 24_000, lastTurnCompleted: true },
      },
      onStopSubagent: () => {},
      onReturnToParent: () => {},
      now: () => 1_024_000,
    }),
  );
  assert.ok(doneHtml.includes("已完成"));
  assert.ok(doneHtml.includes("24s"));
  assert.equal(
    doneHtml.includes('data-testid="subagent-instrument-stop-btn"'),
    false,
  );
});

test("ThreadHeader renders Work breadcrumb when bound and 1-click 关联到事项 dropdown when unbound", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const bridge = createMockBridge("normal");
  const snap = await bridge.getSnapshot();
  const session = snap.sessions[0]!;
  const works = snap.workByNode!.local!.works!;
  const targetWork = works.find((w) => w.id === "wrk_bridge_desktop")!;

  const openedHome: string[] = [];
  const openedBridge: number[] = [];
  const boundIds: string[] = [];
  let unboundCount = 0;

  try {
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(ThreadHeader, {
              session,
              hosts: snap.hosts,
              sidebarOpen: true,
              density: "standard",
              onChangeDensity: () => {},
              onRenameSession: () => {},
              onArchiveToggle: () => {},
              linkedWork: targetWork,
              onOpenWorkHome: (id: WorkId) => openedHome.push(id),
              onOpenBridge: () => openedBridge.push(1),
              onUnbindFromWork: () => {
                unboundCount += 1;
              },
            }),
          ),
        ),
      );
    });

    const crumb = container.querySelector('[data-testid="thread-work-breadcrumb"]');
    assert.ok(crumb, "expected thread-work-breadcrumb when bound");
    assert.ok(crumb!.textContent.includes("控制室"));
    assert.ok(crumb!.textContent.includes(targetWork.title));

    await act(async () => {
      container.querySelector('[data-testid="thread-work-bridge-btn"]')!.click();
      container.querySelector('[data-testid="thread-work-home-btn"]')!.click();
      container.querySelector('[data-testid="thread-work-unbind-btn"]')!.click();
    });
    assert.equal(openedBridge.length, 1);
    assert.deepEqual(openedHome, [targetWork.id]);
    assert.equal(unboundCount, 1);

    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(ThreadHeader, {
              session,
              hosts: snap.hosts,
              sidebarOpen: true,
              density: "standard",
              onChangeDensity: () => {},
              onRenameSession: () => {},
              onArchiveToggle: () => {},
              linkedWork: null,
              availableWorks: works,
              onBindToWork: (id: WorkId) => {
                boundIds.push(id);
              },
            }),
          ),
        ),
      );
    });

    const bindTrigger = container.querySelector('[data-testid="thread-work-bind-trigger"]');
    assert.ok(bindTrigger, "expected 关联到事项 trigger when unbound");
    assert.ok(bindTrigger!.textContent.includes("关联到事项"));

    await act(async () => {
      bindTrigger!.click();
    });
    const popover = container.querySelector('[data-testid="thread-work-bind-popover"]');
    assert.ok(popover, "expected bind popover to open");

    await act(async () => {
      container
        .querySelector(`[data-testid="thread-work-bind-option-${targetWork.id}"]`)!
        .click();
    });
    assert.deepEqual(boundIds, [targetWork.id]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("FilesView in-place self-editing saves cleanly and surfaces honest 409 FILE_CONFLICT banner", async () => {
  assert.equal(
    isWorkspaceFileEditable({
      hasWriteApi: true,
      isViewingExternalFile: false,
      selectedPath: "README.md",
      effectiveCwd: "~/project/metis",
      hostOffline: false,
      loadingFile: false,
      fileError: null,
      content: "# Hello\n",
    }),
    true,
  );
  assert.equal(
    isWorkspaceFileEditable({
      hasWriteApi: true,
      isViewingExternalFile: false,
      selectedPath: "image.bin",
      effectiveCwd: "~/project/metis",
      hostOffline: false,
      loadingFile: false,
      fileError: null,
      content: "abc\0def",
    }),
    false,
  );

  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const baseBridge = createMockBridge("normal");
  const snap = await baseBridge.getSnapshot();

  let writeAttempts = 0;
  let onWriteSettled: (() => void) | null = null;
  const selfEditedPaths: string[] = [];
  const conflictBridge: RendererBridge = {
    ...baseBridge,
    async writeWorkspaceFile(nodeId, req, opts) {
      writeAttempts += 1;
      try {
        if (writeAttempts === 1) {
          return {
            ok: false,
            code: "FILE_CONFLICT",
            error: "文件已被外部修改，请刷新后再保存或强制覆盖",
            currentMtimeMs: 1735000555000,
            currentSha256: "external_disk_sha",
          };
        }
        return await baseBridge.writeWorkspaceFile!(
          nodeId,
          { cwd: req.cwd, path: req.path, content: req.content },
          opts,
        );
      } finally {
        const notify = onWriteSettled;
        onWriteSettled = null;
        notify?.();
      }
    },
  };

  const waitForNextWrite = (): Promise<void> =>
    new Promise((resolve) => {
      onWriteSettled = resolve;
    });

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
                bridge: conflictBridge,
                snapshot: snap,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(FilesView, {
              nodeId: "local",
              workspaceId: "metis",
              sessionId: "s-1",
              cwd: "~/project/metis",
              active: true,
              onFileSelfEdited: (evt: { readonly path: string }) => {
                selfEditedPaths.push(evt.path);
              },
            }),
          ),
        ),
      );
    });

    const readmeBtn = container.querySelector('[data-file-path="README.md"]');
    assert.ok(readmeBtn, "expected README.md node in FilesView tree");
    await act(async () => {
      readmeBtn!.click();
    });

    const editBtn = container.querySelector('[data-testid="files-edit-btn"]');
    assert.ok(editBtn, "expected 直接编辑 button on editable UTF-8 file");
    assert.ok(editBtn!.textContent.includes("直接编辑"));

    await act(async () => {
      editBtn!.click();
    });
    const textarea = container.querySelector('[data-testid="files-edit-textarea"]');
    assert.ok(textarea, "expected inline editor textarea");

    await act(async () => {
      setControlValue(textarea!, "# Metis\n\n用户就地修改内容\n");
    });
    const editBar = container.querySelector('[data-testid="files-edit-bar"]');
    assert.ok(editBar?.textContent.includes("已修改"));
    const saveBtn = container.querySelector('[data-testid="files-edit-save-btn"]');
    assert.ok(saveBtn?.textContent.includes("保存并同步"));
    assert.ok(container.querySelector('[data-testid="files-edit-revert-btn"]'));

    await act(async () => {
      const done = waitForNextWrite();
      saveBtn!.click();
      await done;
    });
    const conflictBanner = container.querySelector(
      '[data-testid="files-edit-conflict-banner"]',
    );
    assert.ok(conflictBanner, "expected honest 409 FILE_CONFLICT banner");
    assert.ok(
      conflictBanner!.textContent.includes(
        "文件已被外部修改，请刷新后再保存或强制覆盖",
      ),
    );

    const overwriteBtn = container.querySelector(
      '[data-testid="files-edit-conflict-overwrite-btn"]',
    )!;
    await act(async () => {
      const done = waitForNextWrite();
      overwriteBtn.click();
      await done;
    });
    assert.equal(
      Boolean(
        container.querySelector('[data-testid="files-edit-conflict-banner"]'),
      ),
      false,
    );
    assert.deepEqual(selfEditedPaths, ["README.md"]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});
