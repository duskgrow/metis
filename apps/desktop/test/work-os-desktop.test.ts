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

  get classList() {
    const getList = () =>
      (this.attrs.get("class") ?? "").split(/\s+/).filter(Boolean);
    return {
      contains: (cls: string) => getList().includes(cls),
      add: (...names: string[]) => {
        const set = new Set(getList());
        for (const n of names) if (n) set.add(n);
        this.attrs.set("class", Array.from(set).join(" "));
      },
      remove: (...names: string[]) => {
        const drop = new Set(names);
        this.attrs.set(
          "class",
          getList()
            .filter((n) => !drop.has(n))
            .join(" "),
        );
      },
      toggle: (cls: string, force?: boolean) => {
        const set = new Set(getList());
        const next = force !== undefined ? force : !set.has(cls);
        if (next) set.add(cls);
        else set.delete(cls);
        this.attrs.set("class", Array.from(set).join(" "));
        return next;
      },
    };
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
    const next = Boolean(v);
    this._selected = next;
    if (next && this.tagName === "OPTION") {
      const select = this.closest("select");
      if (select && !select.hasAttribute("multiple")) {
        for (const opt of select.options) {
          if (opt !== this) opt._selected = false;
        }
      }
    }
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
  visibilityState: "visible" | "hidden" = "visible";
  oninput: unknown = null;
  onchange: unknown = null;

  hasFocus(): boolean {
    return true;
  }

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
  private readonly activeIntervals = new Set<number>();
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

  setInterval = (fn: () => void, delay = 0): number => {
    const step = Math.max(1, Number(delay) || 1);
    const id = this.nextTimerId++;
    this.activeIntervals.add(id);
    const tick = () => {
      if (!this.activeIntervals.has(id)) return;
      fn();
      if (!this.activeIntervals.has(id)) return;
      this.timers.set(id, { id, runAt: this.nowMs + step, fn: tick });
    };
    this.timers.set(id, { id, runAt: this.nowMs + step, fn: tick });
    return id;
  };

  clearInterval = (id: number): void => {
    this.activeIntervals.delete(id);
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
const { createElectronBridge } = await import(
  "../renderer/bridge/electron-bridge.ts"
);
const { createElectronWorkActions } = await import(
  "../renderer/bridge/electron-work-actions.ts"
);
const { composerDrafts } = await import(
  "../renderer/bridge/composer-drafts.ts"
);
const { buildFixtureSnapshot } = await import(
  "../renderer/bridge/mock-fixtures.ts"
);
const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");
const { App } = await import("../renderer/App.tsx");
const { FloatingComposer } = await import(
  "../renderer/components/FloatingComposer.tsx"
);
const { WorkLedgerView } = await import("../renderer/components/WorkLedgerView.tsx");
const { WorkStageDrawer } = await import(
  "../renderer/components/WorkGlassCard.tsx"
);
const { WorkFrictionConfirm } = await import(
  "../renderer/components/WorkFrictionConfirm.tsx"
);
const { WorkItemHomeView } = await import(
  "../renderer/components/WorkItemHomeView.tsx"
);
const { SubagentInstrumentBar } = await import(
  "../renderer/components/SubagentInstrumentBar.tsx"
);
const { ThreadHeader } = await import(
  "../renderer/components/ThreadHeader.tsx"
);
const { FilesView, isWorkspaceFileEditable } = await import(
  "../renderer/components/FilesView.tsx"
);
const { Sidebar, resolveSidebarWorkspaceKeyForWork } = await import(
  "../renderer/components/Sidebar.tsx"
);
const { InspectorPane, resolveVisibleInspectorTabs } = await import(
  "../renderer/components/InspectorPane.tsx"
);
const {
  computeUnifiedPendingCount,
  formatWorkEventHuman,
} = await import("../renderer/components/bridge-view-utils.ts");
const {
  WORK_ARTIFACT_KIND_LABEL,
  WORK_EDGE_SOURCE_LABEL,
  WORK_LIVE_EXECUTION_LABEL,
  buildDeliverablesFromSemanticDiff,
  buildFrictionChecklist,
  computeWorkAttentionBadge,
  formatEvolutionResultBanner,
  formatFsrsSummary,
  formatLifeRhythmSummary,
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

test("METIS_IPC_CHANNELS includes all 36 Work & Workspace-edit channels (35 metis:work:* + metis:workspace:writeFile)", () => {
  const workChannels = Object.values(METIS_IPC_CHANNELS).filter((v) =>
    v.startsWith("metis:work:"),
  );
  assert.equal(workChannels.length, 35);
  assert.ok(workChannels.includes("metis:work:lens"));
  assert.ok(workChannels.includes("metis:work:checkin"));
  assert.ok(workChannels.includes("metis:work:evolve"));
  assert.ok(workChannels.includes("metis:work:bridge"));
  assert.ok(workChannels.includes("metis:work:bind"));
  assert.ok(workChannels.includes("metis:work:coordinator"));
  assert.ok(workChannels.includes("metis:work:packs"));
  assert.ok(workChannels.includes("metis:work:stream"));
  assert.ok(workChannels.includes("metis:work:dispatch"));
  assert.ok(workChannels.includes("metis:work:autopilotGet"));
  assert.ok(workChannels.includes("metis:work:autopilotUpdate"));
  assert.ok(workChannels.includes("metis:work:triage"));
  assert.ok(workChannels.includes("metis:work:sidecarThreads"));
  assert.ok(workChannels.includes("metis:work:sidecarThreadGet"));
  assert.ok(workChannels.includes("metis:work:sidecarThreadDelete"));
  assert.ok(workChannels.includes("metis:work:sidecarAsk"));
  assert.ok(workChannels.includes("metis:work:sidecarCancel"));
  assert.ok(workChannels.includes("metis:work:sidecarEvents"));
  assert.ok(workChannels.includes("metis:work:sidecarPromote"));
  assert.equal(
    METIS_IPC_CHANNELS.workspaceWriteFile,
    "metis:workspace:writeFile",
  );
  const workAndWorkspaceEditChannels = [
    ...workChannels,
    METIS_IPC_CHANNELS.workspaceWriteFile,
  ];
  assert.equal(workAndWorkspaceEditChannels.length, 36);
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
  const cards = localWork.cardsByWorkId ?? {};

  assert.equal(WORK_ARTIFACT_KIND_LABEL.review, "审查");
  assert.equal(WORK_ARTIFACT_KIND_LABEL.media, "媒体");
  assert.equal(WORK_EDGE_SOURCE_LABEL.planner_decompose, "自动拆解");
  assert.equal(WORK_EDGE_SOURCE_LABEL.file_overlap, "同仓文件串行");
  assert.equal(WORK_LIVE_EXECUTION_LABEL.auditing, "自动复核中");

  assert.equal(computeWorkAttentionBadge(snap.workByNode), 3);
  assert.equal(computeWorkAttentionBadge(undefined), 0);

  assert.match(
    formatLifeRhythmSummary({ currentStreak: 4, bestStreak: 9, skipCount: 1 }),
    /连续 4 次.*最佳 9.*温和跳过 1 次/,
  );
  assert.equal(
    formatEvolutionResultBanner(2, 1),
    "流程复盘完成：新增 2 条改进项 / 跳过 1 条已有项",
  );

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

const BANNED_JARGON_TERMS = [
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

function matchesBannedJargon(text: string, term: string): boolean {
  if (/^[A-Za-z0-9_]+$/.test(term)) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(text);
  }
  return text.includes(term);
}

function assertZeroBannedJargon(text: string, label: string): void {
  const hits = BANNED_JARGON_TERMS.filter((term) =>
    matchesBannedJargon(text, term),
  );
  assert.deepEqual(
    hits,
    [],
    `${label} must contain 0 banned jargon terms, found: ${hits.join(", ")}`,
  );
}

test("WorkLedgerView SSR renders cleanly across normal, empty, offline, and hydrating states with 0 banned jargon", () => {
  for (const fixture of ["normal", "empty", "offline", "hydrating"] as const) {
    const snap = buildFixtureSnapshot(fixture);
    const bridge = createMockBridge(fixture);
    const html = renderToStaticMarkup(
      React.createElement(
        KeyboardProvider,
        null,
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
          React.createElement(WorkLedgerView, { snapshot: snap, selectedWorkId: null, onSelectWorkId: () => {}, onSelectSession: () => {}, onAskMetis: () => {} }),
        ),
      ),
    );
    assert.ok(html.includes('data-testid="main-pane"'));
    if (fixture === "normal") {
      assert.ok(html.includes('data-testid="work-ledger-view"'));
      assert.ok(html.includes('data-testid="ledger-list-view"'));
      assert.ok(html.includes('data-testid="ledger-group-decision"'));
      const plainText = html.replace(/<[^>]+>/g, " ");
      assertZeroBannedJargon(plainText, "WorkLedgerView SSR");
    } else if (fixture === "empty") {
      assert.ok(html.includes('data-testid="work-ledger-view"'));
      assert.ok(html.includes('data-testid="work-empty-state"'));
    } else if (fixture === "offline") {
      assert.ok(html.includes('data-testid="work-offline-state"'));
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
        React.createElement(WorkLedgerView, { snapshot: snap , selectedWorkId: null, onSelectWorkId: () => {}, onSelectSession: () => {}, onAskMetis: () => {} }),
      ),
    );

  try {
    // 1. Offline state renders offline panel and disables Refresh
    await act(async () => {
      root.render(renderView(offlineSnap));
    });
    assert.ok(container.querySelector('[data-testid="work-offline-state"]'));
    const refreshBtnOffline = container.querySelector(
      '[data-testid="ledger-refresh-btn"]',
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

    // 3. Bridge & digest resolve -> renders Control Room and enabled Refresh button
    await act(async () => {
      loadDeferred.resolve(readySnap.workByNode!.local!);
      root.render(renderView(readySnap));
    });
    assert.ok(container.querySelector('[data-testid="work-ledger-view"]'));
    assert.ok(container.querySelector('[data-testid="ledger-group-decision"]'));
    const refreshBtnOnline = container.querySelector(
      '[data-testid="ledger-refresh-btn"]',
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

    // Part B: Bridge v4 WorkView INTENTIONAL_FRICTION_REQUIRED fallback + terminal target exclusion + host-switch reset
    const baseBridge = createMockBridge("normal");
    const frictionBridge: RendererBridge = {
      ...baseBridge,
      performWorkAction: async () => ({
        ok: false,
        code: "INTENTIONAL_FRICTION_REQUIRED",
        error: "需要核验清单",
        requiredChecklist: ["服务器强制核验项"],
      }),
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
          bridge: {
            ...snap.workByNode!.local!.bridge!,
            pendingInteractions: [],
            connectedClusters: [],
            standaloneWorks: [],
          },
        },
      },
    };

    let selectedWorkId: WorkId | null = null;
    const renderLedger = (selId: WorkId | null) =>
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
          React.createElement(WorkLedgerView, {
            snapshot: twoHostSnap,
            selectedWorkId: selId,
            onSelectWorkId: (nextId) => {
              selectedWorkId = nextId;
              root.render(renderLedger(selectedWorkId));
            },
            onSelectSession: () => {},
            onAskMetis: () => {},
          }),
        ),
      );

    await act(async () => {
      root.render(renderLedger(selectedWorkId));
    });

    // 1) Click review row -> flat WorkInlineDecisionStrip (NO nested PendingEnvelopeCard!) -> INTENTIONAL_FRICTION_REQUIRED fallback opens modal
    const reviewRow = container.querySelector(
      '[data-testid="ledger-list-row-wrk_review_ipc"] .ledger-row-main',
    )!;
    assert.ok(reviewRow, "expected review row in Macro List");
    await act(async () => {
      reviewRow.click();
    });
    assert.equal(
      container.querySelector('[data-pending-id="pending_review_wrk_review_ipc"]'),
      null,
      "WorkStageDrawer must NOT nest box-in-box PendingEnvelopeCard",
    );
    const reviewDecisionStrip = container.querySelector(
      '[data-testid="work-inline-decision-review"]',
    )!;
    assert.ok(reviewDecisionStrip, "expected flat inline review decision strip in WorkStageDrawer");
    const reviewApproveBtn = reviewDecisionStrip.querySelector(
      '[data-testid="work-decision-approve"]',
    )!;
    await act(async () => {
      reviewApproveBtn.click();
    });
    const fallbackModal = container.querySelector(
      '[data-testid="work-friction-confirm"]',
    );
    assert.ok(fallbackModal, "expected INTENTIONAL_FRICTION_REQUIRED fallback modal");
    assert.ok(fallbackModal!.textContent.includes("服务器强制核验项"));
    await act(async () => {
      fallbackModal!.querySelector('[data-testid="work-friction-cancel"]')!.click();
    });

    // 2) Enter WorkItemHomeView for wrk_bridge_desktop and click '替换为新方案' -> composted & superseded terminal works MUST be excluded
    const desktopRowMain = container.querySelector(
      '[data-testid="ledger-list-row-wrk_bridge_desktop"] .ledger-row-main',
    )!;
    assert.ok(desktopRowMain, "expected list row for wrk_bridge_desktop");
    await act(async () => {
      desktopRowMain.click();
    });
    const openHomeBtn = container.querySelector(
      '[data-testid="work-stage-open-home"]',
    )!;
    assert.ok(openHomeBtn, "expected open-home trigger in WorkStageDrawer");
    await act(async () => {
      openHomeBtn.click();
    });
    assert.ok(container.querySelector('[data-testid="work-item-home-view"]'));
    await act(async () => {
      container.querySelector('[data-testid="work-home-more-btn"]')!.click();
    });
    const supersedeBtn = container
      .querySelectorAll("button")
      .find((b) => b.textContent.includes("替换为新方案"))!;
    assert.ok(supersedeBtn, "expected '替换为新方案' button in WorkItemHomeView ··· menu");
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

    // 3) Back to Control Room with modal open -> switch host resets frictionRequest!
    await act(async () => {
      container.querySelector('[data-testid="work-home-back"]')!.click();
    });
    assert.ok(container.querySelector('[data-testid="work-friction-confirm"]'));
    const hostSelect = container.querySelector('[data-testid="work-host-selector"]')!;
    await act(async () => {
      hostSelect.click();
    });
    const remoteOpt = win.document.body
      .querySelectorAll('[role="option"]')
      .find((el) => el.textContent.includes("Remote B"))!;
    assert.ok(remoteOpt, "expected Remote B option in MetisSelect menu");
    await act(async () => {
      remoteOpt.click();
    });
    assert.equal(
      container.querySelector('[data-testid="work-friction-confirm"]'),
      null,
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P1-5: WorkView ignores stale host results after switching hosts, and WorkStageDrawer lazily fetches L3, surfaces L3 errors with retry, fixes stale diff tab closure, and cleans up copy timer", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const snap = buildFixtureSnapshot("normal");
  const baseBridge = createMockBridge("normal");

  try {
    // Part A: WorkView stale host transition guard on handleQuickCreate
    const createDeferredRes = createDeferred<
      Awaited<ReturnType<NonNullable<RendererBridge["createWork"]>>>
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
          bridge: {
            ...snap.workByNode!.local!.bridge!,
            pendingInteractions: [],
            connectedClusters: [],
            standaloneWorks: [],
          },
        },
      },
    };
    const raceBridge: RendererBridge = {
      ...baseBridge,
      createWork: async () => createDeferredRes.promise,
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
            React.createElement(WorkLedgerView, { snapshot: twoHostSnap , selectedWorkId: null, onSelectWorkId: () => {}, onSelectSession: () => {}, onAskMetis: () => {} }),
          ),
        ),
      );
    });

    await act(async () => {
      container.querySelector('[data-testid="ledger-tab-list"]')!.click();
    });
    await act(async () => {
      setControlValue(
        container.querySelector('[data-testid="work-quick-capture-input"]')!,
        "Host A 慢速创建任务",
      );
    });
    await act(async () => {
      container.querySelector('[data-testid="work-quick-capture-submit"]')!.click();
    });

    // Switch to Host B BEFORE Host A's promises resolve
    await act(async () => {
      container.querySelector('[data-testid="work-host-selector"]')!.click();
    });
    const remoteHostOpt = win.document.body
      .querySelectorAll('[role="option"]')
      .find((el) => el.textContent.includes("Remote B"))!;
    assert.ok(remoteHostOpt, "expected Remote B option in host switcher");
    await act(async () => {
      remoteHostOpt.click();
    });

    // Resolve Host A's stale response with distinct error message
    await act(async () => {
      createDeferredRes.resolve({
        ok: false,
        error: "STALE_HOST_A_CREATE_ERROR",
      });
      await Promise.resolve();
    });

    assert.ok(!container.textContent.includes("STALE_HOST_A_CREATE_ERROR"));

    // Part B: WorkStageDrawer lazy artifact fetch, non-silent error banner + retry
    const workWithCwd = snap.workByNode!.local!.works![0]!;
    const artifact = {
      id: "art_l3_test",
      workId: workWithCwd.id,
      kind: "decision" as const,
      title: "架构决策记录",
      stage: workWithCwd.status,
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
      children: [],
      parents: [],
      parentProgress: {
        parentId: work.id,
        total: 0,
        done: 0,
        active: 0,
        review: 0,
        ready: 0,
        blocked: 0,
        shaping: 0,
        superseded: 0,
        composted: 0,
        completionRatio: 0,
        allChildrenTerminal: true,
      },
      runs: [],
      artifacts: [artifact],
      events: [],
      edges: [],
      heritagePreview: {
        sourceWorkId: work.id,
        sourceTitle: work.title,
        sourceStatus: work.status,
        sourceProjectKey: work.projectKey,
        extractedAt: "2026-12-21T00:00:00.000Z",
        livingSpec: "",
        acceptance: [],
        items: [],
      },
      mount: linkedCwd
        ? {
            id: "mnt_1",
            driver: "git",
            rootPath: linkedCwd,
            config: {},
            createdAt: "2026-12-21T00:00:00.000Z",
          }
        : null,
      linkedCwd,
    });

    const readCalls: Array<{ artifactId?: string; layer?: string }> = [];
    let failFirstL3 = true;

    const l3Bridge: RendererBridge = {
      ...baseBridge,
      getWorkDetail: async (_nodeId, _workId) => ({
        ok: true,
        detail: makeDetail(workWithCwd, "/repo/metis"),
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

    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: l3Bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkStageDrawer, {
              nodeId: "local",
              work: workWithCwd,
              card: snap.workByNode!.local!.cardsByWorkId![workWithCwd.id]!,
              allWorks: snap.workByNode!.local!.works!,
              hostWorkspaces: [],
              onQuickAction: async () => {},
              onRequestFriction: () => {},
              onMountWorkspace: async () => {},
              onInheritHeritage: async () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Click artifact row -> first fetch fails and surfaces non-silent error + retry
    const artHead = container.querySelector(
      '[data-testid="work-stage-artifact-art_l3_test"] .work-stage-artifact-head',
    )!;
    assert.ok(artHead, "expected stage artifact row");
    await act(async () => {
      artHead.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(readCalls.length, 1);
    assert.equal(readCalls[0]?.layer, "l3");
    assert.ok(container.textContent.includes("CAS_BLOB_READ_FAILED"));
    assert.ok(!container.textContent.includes("L1_SUMMARY_MUST_NOT_REPLACE_L3_ERROR"));

    // Click retry -> succeeds and renders CAS content
    const retryBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent.trim() === "重试",
    )!;
    assert.ok(retryBtn, "expected retry button on artifact read failure");
    await act(async () => {
      retryBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(readCalls.length, 2);
    assert.ok(container.textContent.includes("RAW_L3_CAS_TRUTH_BODY"));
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
  assert.ok(fallbackChecklist[0]!.includes("分歧"));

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
            React.createElement(WorkLedgerView, { snapshot: snap , selectedWorkId: null, onSelectWorkId: () => {}, onSelectSession: () => {}, onAskMetis: () => {} }),
          ),
        ),
      );
    });

    const conflictRow = container.querySelector(
      '[data-testid="ledger-list-row-wrk_conflict_auth"] .ledger-row-main',
    )!;
    assert.ok(conflictRow, "expected conflict row in Macro List");
    await act(async () => {
      conflictRow.click();
    });

    const conflictStrip = container.querySelector(
      '[data-testid="work-conflict-strip-wrk_conflict_auth"]',
    )!;
    assert.ok(conflictStrip, "expected flat inline conflict decision strip");
    const primaryBtn = Array.from(conflictStrip.querySelectorAll("button")).find(
      (b) => b.textContent.includes("留新"),
    )!;
    assert.ok(primaryBtn, "expected supersede_peer CTA on flat conflict strip");
    await act(async () => {
      primaryBtn.click();
    });

    const modal = container.querySelector('[data-testid="work-friction-confirm"]');
    assert.ok(modal, "expected WorkFrictionConfirm modal on conflict primary click");
    assert.ok(modal!.textContent.includes("解决分歧"));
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
      activeResolutionRadio?.textContent.includes("采用当前方案"),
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

test("P1-NEW-1: WorkGlassCard conflict card hides direct status-jump buttons, and Bridge pending card escalates INTENTIONAL_FRICTION_REQUIRED to resolve_conflict", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const snap = buildFixtureSnapshot("normal");
  const conflictWork = snap.workByNode!.local!.works!.find(
    (w) => w.id === "wrk_conflict_auth",
  )!;
  const conflictCard = snap.workByNode!.local!.cardsByWorkId!.wrk_conflict_auth!;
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
          requiredChecklist: ["已核验冲突处理影响范围"],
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
    // 1. Standalone WorkStageDrawer conflict card hides direct status-jump buttons
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge: testBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(WorkStageDrawer, {
            nodeId: "local",
            work: conflictWork,
            card: conflictCard,
            allWorks: snap.workByNode!.local!.works!,
            hostWorkspaces: [],
            onQuickAction: async () => {},
            onRequestFriction: () => {},
            onMountWorkspace: async () => {},
            onInheritHeritage: async () => {},
            onOpenAsk: () => {},
          }),
        ),
      );
    });
    assert.ok(
      container.querySelector('[data-testid="work-conflict-strip-wrk_conflict_auth"]'),
      "expected 3-way conflict resolution strip on conflict drawer",
    );
    const conflictFooter = container.querySelector('[data-testid="work-stage-footer"]')!;
    const conflictFooterLabels = conflictFooter
      .querySelectorAll("button")
      .map((btn) => btn.textContent.trim());
    for (const forbidden of ["待开始", "进行中", "待确认", "已完成", "整理就绪"]) {
      assert.ok(
        !conflictFooterLabels.includes(forbidden),
        `conflict drawer must not expose direct status-jump button '${forbidden}'`,
      );
    }
    assert.ok(conflictFooterLabels.includes("解决分歧"));

    // 2. WorkLedgerView: click conflict row -> inline PendingEnvelopeCard escalates INTENTIONAL_FRICTION_REQUIRED to resolve_conflict
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: testBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkLedgerView, { snapshot: snap , selectedWorkId: null, onSelectWorkId: () => {}, onSelectSession: () => {}, onAskMetis: () => {} }),
          ),
        ),
      );
    });
    const conflictRow = container.querySelector(
      '[data-testid="ledger-list-row-wrk_conflict_auth"] .ledger-row-main',
    )!;
    assert.ok(conflictRow, "expected conflict row in Macro List view");
    await act(async () => {
      conflictRow.click();
    });
    const conflictStrip = container.querySelector(
      '[data-testid="work-conflict-strip-wrk_conflict_auth"]',
    )!;
    assert.ok(conflictStrip, "expected flat inline conflict decision strip");
    const keepOldBtn = Array.from(conflictStrip.querySelectorAll("button")).find(
      (b) => b.textContent.includes("留旧"),
    )!;
    await act(async () => {
      keepOldBtn.click();
    });
    const escalatedModal = container.querySelector('[data-testid="work-friction-confirm"]');
    assert.ok(escalatedModal, "expected resolve_conflict friction modal");
    assert.ok(escalatedModal!.textContent.includes("解决分歧"));
    const modalChecks = escalatedModal!.querySelectorAll('input[type="checkbox"]');
    assert.ok(modalChecks.length >= 1, "expected at least one confirmation checkbox");
    for (const box of modalChecks) {
      await act(async () => {
        box.click();
      });
    }
    await act(async () => {
      escalatedModal!.querySelector('[data-testid="work-friction-submit"]')!.click();
    });

    const lastReq = actionRequests[actionRequests.length - 1]!;
    assert.equal(lastReq.workId, "wrk_conflict_auth");
    assert.equal(lastReq.action, "resolve_conflict");
    assert.equal(lastReq.resolution, "compost_self");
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

test("Stage 5B-2B Bridge Control Room: 6-slot PendingEnvelopeCard, sparse SVG causal graph, CoPilotDock scope switching & zero jargon", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const mockBridge = createMockBridge("normal");
  let currentSnap = await mockBridge.getSnapshot();
  const askRequests: unknown[] = [];
  const unsubscribe = mockBridge.subscribe((next) => {
    currentSnap = next;
  });

  const renderWithSnap = (snap: DesktopSnapshot) =>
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
        React.createElement(WorkLedgerView, { snapshot: snap, selectedWorkId: null, onSelectWorkId: () => {}, onSelectSession: () => {}, onAskMetis: (req) => { askRequests.push(req); } }),
      ),
    );

  try {
    await act(async () => {
      root.render(renderWithSnap(currentSnap));
    });

    // 1. WorkLedgerView overview + 6-slot PendingEnvelopeCard + Zero Banned Jargon
    assert.ok(container.querySelector('[data-testid="work-ledger-view"]'));
    assertZeroBannedJargon(container.textContent, "WorkLedgerView DOM");

    // 2. Click review row -> open unified Right Micro Stage Drawer (de-nested flat WorkInlineDecisionStrip) -> expand spec & approve
    const reviewRow = container.querySelector(
      '[data-testid="ledger-list-row-wrk_review_ipc"] .ledger-row-main',
    )!;
    assert.ok(reviewRow, "expected review row in Macro List");
    await act(async () => {
      reviewRow.click();
    });
    assert.equal(
      container.querySelector('[data-pending-id="pending_review_wrk_review_ipc"]'),
      null,
      "WorkStageDrawer must not nest PendingEnvelopeCard inside drawer",
    );
    const reviewStrip = container.querySelector(
      '[data-testid="work-inline-decision-review"]',
    )!;
    assert.ok(reviewStrip, "expected flat inline review decision strip");
    const specToggleBtn = container.querySelector('[data-testid="work-spec-toggle-btn"]')!;
    await act(async () => {
      specToggleBtn.click();
    });
    assert.ok(container.querySelector('[data-testid="work-spec-expanded"]'));
    assertZeroBannedJargon(
      container.querySelector('[data-testid="work-spec-expanded"]')!.textContent,
      "WorkSpecSection expanded rationale",
    );

    await act(async () => {
      reviewStrip.querySelector('[data-testid="work-decision-approve"]')!.click();
    });
    await act(async () => {
      root.render(renderWithSnap(currentSnap));
    });
    assert.equal(
      container.querySelector('[data-testid="work-inline-decision-review"]'),
      null,
      "approved review strip must disappear once work is done",
    );

    // 3. WorkGraphView tab & ask Metis hook (replacing embedded CoPilotDock)
    await act(async () => {
      container.querySelector('[data-testid="ledger-tab-graph"]')!.click();
    });
    assert.ok(
      container.querySelector('[data-testid="work-graph-view"]'),
      "expected WorkGraphView inside WorkLedgerView graph tab",
    );
    await act(async () => {
      container.querySelector('[data-testid="ledger-ask-metis-btn"]')!.click();
    });
    assert.equal(askRequests.length, 1, "expected 问 Metis button to invoke onAskMetis");
    assert.equal(
      container.querySelector('[data-testid="bridge-copilot-dock"]'),
      null,
      "WorkLedgerView must NOT embed legacy CoPilotDock",
    );
  } finally {
    unsubscribe();
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Stage 5B-2B WorkItemHomeView: inline spec lock/unlock and retired spaced_review & recurring_habits slots stay hidden", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const mockBridge = createMockBridge("normal");
  let currentSnap = await mockBridge.getSnapshot();
  const unsubscribe = mockBridge.subscribe((next) => {
    currentSnap = next;
  });
  let selectedWorkId: WorkId | null = "wrk_learn_fsrs" as WorkId;

  const renderHome = (snap: DesktopSnapshot, workId: WorkId | null) =>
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
          selectedWorkId: workId,
          onSelectWorkId: (next) => {
            selectedWorkId = next;
          },
          onSelectSession: () => {},
          onAskMetis: () => {},
        }),
      ),
    );

  try {
    // 1. Capability packs retired (D2): spaced_review & recurring_habits slots are permanently removed
    await act(async () => {
      root.render(renderHome(currentSnap, selectedWorkId));
    });
    assert.ok(container.querySelector('[data-testid="work-item-home-view"]'));
    assert.equal(
      container.querySelector('[data-testid="pack-slot-spaced-review"]'),
      null,
      "spaced_review slot must never render after D2 retirement",
    );
    assert.equal(
      container.querySelector('[data-testid="pack-slot-recurring-habits"]'),
      null,
      "recurring_habits slot must never render after D2 retirement",
    );
    assertZeroBannedJargon(container.textContent, "WorkItemHomeView DOM");

    // 2. Inline livingSpec edit -> Save & Lock -> specLockedByUser badge appears -> Unlock works
    await act(async () => {
      container.querySelector('[data-testid="work-home-edit-spec"]')!.click();
    });
    const ta = container.querySelector('[data-testid="work-home-spec-textarea"]')!;
    await act(async () => {
      setControlValue(ta, "用户手写锁定说明：保留核心验收条目");
    });
    await act(async () => {
      container.querySelector('[data-testid="work-home-save-spec"]')!.click();
    });
    await act(async () => {
      root.render(renderHome(currentSnap, selectedWorkId));
    });
    assert.ok(
      container.querySelector('[data-testid="work-home-spec-locked"]'),
      "expected locked spec badge after saving user edits",
    );
    await act(async () => {
      container.querySelector('[data-testid="work-home-unlock-spec"]')!.click();
    });
    await act(async () => {
      root.render(renderHome(currentSnap, selectedWorkId));
    });
    assert.equal(
      container.querySelector('[data-testid="work-home-spec-locked"]'),
      null,
    );
  } finally {
    unsubscribe();
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Stage 5B-2B Sidebar 4-level tree + unified pending badge + InspectorPane code_workspace pack gating", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const mockBridge = createMockBridge("normal");
  const rawSnap = await mockBridge.getSnapshot();
  // Include a genuinely unbound local session alongside s-1 (which is bound to wrk_bridge_desktop,
  // now properly matched to metis via mountCwd instead of vanishing).
  const snap: DesktopSnapshot = {
    ...rawSnap,
    sessions: [
      ...rawSnap.sessions,
      {
        ...rawSnap.sessions[0]!,
        id: "s-unbound-local",
        title: "独立临时排查对话",
        pinned: false,
      },
    ],
  };
  const selectedWorks: WorkId[] = [];
  const selectedSessions: string[] = [];
  const copilotRequests: Array<{ project: string; hostId?: string }> = [];
  const createdWorkSessions: WorkId[] = [];
  let packsOpened = 0;

  try {
    // 1. Unified pending count includes Work + live Session pending and is 0 on empty snapshot
    assert.ok(computeUnifiedPendingCount(snap) > 0);
    assert.equal(computeUnifiedPendingCount(buildFixtureSnapshot("empty")), 0);

    // 2. Mount Sidebar and switch to Workspace-grouped ('按项目') view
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
            React.createElement(Sidebar, {
              snapshot: snap,
              primaryTab: "sessions",
              onSelectTab: () => {},
              onSelectSession: (sid) => selectedSessions.push(sid),
              onArchiveToggle: () => {},
              onCreateSession: () => {},
              onOpenSettings: () => {},
              onSelectWorkId: (wid) => selectedWorks.push(wid),
              onCreateWorkSession: (w) => createdWorkSessions.push(w.id),
              onOpenPacks: () => {
                packsOpened += 1;
              },
              installedPacksCount: 1,
            }),
          ),
        ),
      );
    });

    // Pinned 全局总览 entry with unified pending badge
    const workTab = container.querySelector('[data-testid="sidebar-nav-overview"]')!;
    assert.ok(workTab.textContent.includes("全局总览"));
    assert.ok(container.querySelector('[data-testid="sidebar-overview-badge"]'));

    // Footer 能力包 trigger is permanently removed (D2)
    assert.equal(
      container.querySelector('[data-testid="sidebar-packs-trigger"]'),
      null,
      "Sidebar footer must not render retired 能力包 button",
    );
    void packsOpened;

    // Unified workspace hierarchy tree (D1) renders WorkItem rows + Unmounted group + 独立对话 directly
    assert.equal(
      container.querySelector('[data-testid="sidebar-ws-plan-metis"]'),
      null,
      "Legacy per-workspace copilot Sparkles button must be removed",
    );
    void copilotRequests;

    // Clicking WorkItem opens WorkItemHomeView (onSelectWorkId), NEVER jumping directly to a session
    const workRow = container.querySelector('[data-testid="sidebar-work-row-wrk_review_ipc"]')!;
    assert.ok(workRow, "expected WorkItem row under metis workspace");
    assert.ok(
      container.querySelector('[data-testid="sidebar-work-row-wrk_bridge_desktop"]'),
      "wrk_bridge_desktop (mounted at ~/project/metis) must appear under metis workspace via mountCwd path matching",
    );
    await act(async () => {
      workRow.querySelector(".sidebar-work-main")!.click();
    });
    assert.deepEqual(selectedWorks, ["wrk_review_ipc"]);
    assert.deepEqual(selectedSessions, []);

    // Hover '+' creates a bound session for that WorkItem
    await act(async () => {
      container
        .querySelector('[data-testid="sidebar-work-add-session-wrk_review_ipc"]')!
        .click();
    });
    assert.deepEqual(createdWorkSessions, ["wrk_review_ipc"]);

    // Unmounted zero-workspace works group & 独立对话 section exist
    assert.ok(
      container.querySelector('[data-testid="sidebar-unmounted-works-group"]'),
      "expected 未绑定目录 group for zero-workspace works",
    );
    assert.ok(
      container.querySelector('[data-testid="sidebar-unbound-sessions-metis"]'),
      "expected collapsible 独立对话 section for unbound sessions",
    );
    assertZeroBannedJargon(container.textContent, "Sidebar 4-level tree DOM");

    // 3. InspectorPane code_workspace pack gating hides diff/files tabs and leaves artifacts
    assert.deepEqual(resolveVisibleInspectorTabs(0, "diff", false), ["artifacts"]);
    assert.deepEqual(resolveVisibleInspectorTabs(0, "diff", true), ["diff", "files"]);

    const gatedHtml = renderToStaticMarkup(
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
          React.createElement(InspectorPane, {
            visible: true,
            nodeId: "local",
            workspaceId: "metis",
            sessionId: "s-1",
            cwd: "/work/metis",
            hostName: "local-mac",
            activeTab: "diff",
            codeWorkspaceEnabled: false,
            onChangeTab: () => {},
            artifacts: [],
            inlineComments: [],
            onAddComment: () => {},
            onRemoveComment: () => {},
            onSendComments: () => {},
            fullWidth: false,
            onToggleFullWidth: () => {},
            onClose: () => {},
          }),
        ),
      ),
    );
    assert.ok(!gatedHtml.includes('data-testid="inspector-tab-diff"'));
    assert.ok(!gatedHtml.includes('data-testid="inspector-tab-files"'));
    assert.ok(gatedHtml.includes('data-testid="inspector-tab-artifacts"'));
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

  const mockBridgeForFsrs: RendererBridge = {
    ...createMockBridge("normal"),
    getWorkDetail: undefined,
  };
  const quickActions: WorkActionRequest[] = [];
  const makeCardEl = (work: WorkRecordDto) =>
    React.createElement(WorkStageDrawer, {
      key: work.id,
      nodeId: "local",
      work,
      card: { ...baseDoneCard, workId: work.id },
      allWorks: [doneDecayingWork, compostedDecayingWork, supersededDecayingWork],
      hostWorkspaces: [],
      onQuickAction: async (req: WorkActionRequest) => {
        quickActions.push(req);
      },
      onRequestFriction: () => {},
      onMountWorkspace: async () => {},
      onInheritHeritage: async () => {},
      onOpenAsk: () => {},
    });

  try {
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge: mockBridgeForFsrs, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(
            "div",
            null,
            makeCardEl(doneDecayingWork),
            makeCardEl(compostedDecayingWork),
            makeCardEl(supersededDecayingWork),
          ),
        ),
      );
    });

    // Per D2 retirement of spaced_review, WorkStageDrawer omits legacy FSRS rating buttons across all states
    assert.equal(
      container.querySelector(
        `[data-testid="work-fsrs-strip-${doneDecayingWork.id}"]`,
      ),
      null,
      "done decaying work must not render retired FSRS strip",
    );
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
    void quickActions;
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

// (Legacy WorkLensPanel-in-WorkView tests superseded by Stage 5B-2B Bridge Control Room & CapabilityPacks tests above.)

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
  assert.deepEqual(state.workByNode!.local!.bridge!.installedPacks, []);
  assert.ok(emits >= 3);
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
  assert.deepEqual(
    data.installedPacks,
    [],
    "mock Bridge returns empty installedPacks after D2 capability pack retirement",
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
  assert.ok(runningHtml.includes("返回父会话"));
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

  const { TopBar } = await import("../renderer/components/TopBar.tsx");
  try {
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(TopBar, {
              snapshot: snap,
              activeSession: session,
              activeNodeId: "local",
              canvasMode: "session",
              sidebarOpen: true,
              diffPanelOpen: false,
              terminalOpen: false,
              onToggleSidebar: () => {},
              onToggleDiffPanel: () => {},
              onToggleTerminal: () => {},
              onOpenCommandPalette: () => {},
              onSelectAttentionSession: () => {},
              onSelectWorkLedger: () => openedBridge.push(1),
              onSelectWorkId: (id: WorkId) => openedHome.push(id),
            }),
          ),
        ),
      );
    });

    const crumb = container.querySelector('[data-testid="topbar-breadcrumb"]');
    assert.ok(crumb, "expected topbar-breadcrumb when bound");
    assert.ok(crumb!.textContent.includes(targetWork.title));

    await act(async () => {
      container.querySelector('[data-testid="topbar-crumb-overview"]')!.click();
      container.querySelector('[data-testid="topbar-crumb-work"]')!.click();
    });
    assert.equal(openedBridge.length, 1);
    assert.deepEqual(openedHome, [targetWork.id]);
    void unboundCount;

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
    assert.ok(bindTrigger, "expected 关联事项 trigger when unbound");
    assert.ok(bindTrigger!.textContent.includes("关联事项"));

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

// ---------------------------------------------------------------------------
// Stage 5 Hardening Regression Suite (P0-2, P0-3, P0-4, P1-2, P1-3, P1-4, P1-6, P2-1)
// ---------------------------------------------------------------------------

test("P0-2: electron-bridge createMaterializedSession returns real ses_* without hijacking draft/activeSession, and CoPilotDock rejects draft:* & guards scope-switch races", async () => {
  // Part A: Live Electron bridge createMaterializedSession creates real ses_* without touching activeSessionId/draftSession
  const createdRequests: Array<Record<string, unknown>> = [];
  const fakeApi: ElectronDesktopApi = {
    workbench: {
      async snapshot() {
        return {
          ok: true,
          data: {
            deviceId: "dev_p02",
            publicKeyPem: "PUB",
            hubConnected: false,
            nodes: [
              {
                id: "local",
                name: "本机",
                kind: "local-private",
                status: "online",
              },
            ],
          },
        };
      },
    },
    workspaces: {
      async list() {
        return {
          ok: true,
          data: [{ id: "ws-metis", title: "metis", path: "/repo/metis" }],
        };
      },
      async create() {
        return { ok: false };
      },
      async pickDir() {
        return { ok: false };
      },
    },
    sessions: {
      async list() {
        return { ok: true, data: [] };
      },
      async create(req) {
        createdRequests.push(req as unknown as Record<string, unknown>);
        return {
          ok: true,
          data: { sessionId: "ses_coord_live_1" },
        };
      },
      async rename() {
        return { ok: true };
      },
      async archive() {
        return { ok: true };
      },
      async restore() {
        return { ok: true };
      },
      async pin() {
        return { ok: true };
      },
      async fork() {
        return { ok: false };
      },
      async stop() {
        return { ok: true };
      },
      async follow() {
        return { ok: true };
      },
      async unfollow() {
        return { ok: true };
      },
      async reorder() {
        return { ok: true };
      },
    },
  };
  const liveBridge = createElectronBridge(fakeApi);
  await liveBridge.refreshLiveState();

  const draft = await liveBridge.createSession("local", "metis");
  assert.ok(draft?.id.startsWith("draft:"));
  const snapBefore = await liveBridge.getSnapshot();
  assert.equal(snapBefore.draftSession?.id, draft!.id);
  assert.equal(snapBefore.activeSessionId, null);

  const realId = await liveBridge.createMaterializedSession!("local", "metis");
  assert.equal(realId, "ses_coord_live_1");
  assert.equal(createdRequests.length, 1);
  const snapAfter = await liveBridge.getSnapshot();
  assert.equal(snapAfter.draftSession?.id, draft!.id);
  assert.equal(snapAfter.activeSessionId, null);
  assert.ok(snapAfter.sessions.some((s) => s.id === "ses_coord_live_1"));

});

test("P0-3: WorkView threads explicit { sessionId, nodeId } for server-originated approvals/questions/elicitations and electron-bridge honors it without activeSessionId fallback", async () => {
  // Part A: electron-bridge routes directly to explicit target { sessionId, nodeId } even when activeSessionId points elsewhere
  const approvalCalls: Array<Record<string, unknown>> = [];
  const questionCalls: Array<Record<string, unknown>> = [];
  const elicitationCalls: Array<Record<string, unknown>> = [];
  const fakeApi: ElectronDesktopApi = {
    workbench: {
      async snapshot() {
        return {
          ok: true,
          data: {
            deviceId: "dev_p03",
            publicKeyPem: "PUB",
            hubConnected: false,
            nodes: [
              { id: "local", name: "本机", kind: "local-private", status: "online" },
              { id: "remote-gpu", name: "远端 GPU", kind: "direct", status: "online" },
            ],
          },
        };
      },
    },
    attention: {
      async respondApproval(req) {
        approvalCalls.push(req as unknown as Record<string, unknown>);
        return { ok: true };
      },
      async respondQuestion(req) {
        questionCalls.push(req as unknown as Record<string, unknown>);
        return { ok: true };
      },
    },
    runtime: {
      async engines() {
        return { ok: true, data: { engines: [] } };
      },
      async sessionEvents() {
        return { ok: true, data: { events: [], nextSeq: 0 } };
      },
      async sessionQuestion(req) {
        elicitationCalls.push(req as unknown as Record<string, unknown>);
        return { ok: true, data: { ok: true, requestId: req.requestId } };
      },
    },
  };
  const liveBridge = createElectronBridge(fakeApi);
  await liveBridge.refreshLiveState();
  // Select an unrelated session so activeSessionId !== server-originated target
  await liveBridge.selectSession("s-unrelated-local");

  const okAp = await liveBridge.respondApproval(
    "ap-srv-1",
    "allow_once",
    "checked",
    { sessionId: "s-remote-77", nodeId: "remote-gpu" },
  );
  assert.equal(okAp, true);
  assert.equal(approvalCalls.length, 1);
  assert.equal(approvalCalls[0]?.nodeId, "remote-gpu");
  assert.equal(approvalCalls[0]?.sessionId, "s-remote-77");
  assert.equal(approvalCalls[0]?.approvalId, "ap-srv-1");

  const okQ = await liveBridge.respondQuestion("q-srv-2", "采用方案 B", {
    sessionId: "s-remote-77",
    nodeId: "remote-gpu",
  });
  assert.equal(okQ, true);
  assert.equal(questionCalls.length, 1);
  assert.equal(questionCalls[0]?.nodeId, "remote-gpu");
  assert.equal(questionCalls[0]?.sessionId, "s-remote-77");
  assert.equal(questionCalls[0]?.questionId, "q-srv-2");

  const okEl = await liveBridge.respondElicitation!(
    "el-srv-3",
    { action: "accept", content: { apiKey: "val" } },
    { sessionId: "s-remote-77", nodeId: "remote-gpu" },
  );
  assert.equal(okEl, true);
  assert.equal(elicitationCalls.length, 1);
  assert.equal(elicitationCalls[0]?.nodeId, "remote-gpu");
  assert.equal(elicitationCalls[0]?.sessionId, "s-remote-77");
  assert.equal(elicitationCalls[0]?.requestId, "el-srv-3");

  // Part B: WorkView threads target { sessionId, nodeId } from PendingEnvelopeCard to bridge
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const baseBridge = createMockBridge("empty");
  const snap = await baseBridge.getSnapshot();
  snap.activeSessionId = null;
  snap.hosts = [
    {
      id: "remote-gpu",
      name: "远端 GPU",
      isLocal: false,
      status: "online",
      endpoint: "https://gpu.local",
      projects: ["metis"],
      pendingCount: 0,
      runningCount: 0,
    },
  ];
  const baseBridgeData = snap.workByNode!.local!.bridge!;
  snap.workByNode = {
    "remote-gpu": {
      status: "ready",
      works: [],
      cardsByWorkId: {},
      bridge: {
        ...baseBridgeData,
        connectedClusters: [],
        standaloneWorks: [],
        pendingInteractions: [
          {
            id: "srv-ap-1",
            kind: "session_approval",
            source: { sessionId: "s-remote-77", sessionTitle: "远端任务" },
            blocking: true,
            prompt: "允许运行部署脚本吗？",
            impact: "等待审批后继续",
            payload: {
              kind: "approval",
              requestId: "ap-srv-1",
              toolName: "shell",
              command: "deploy.sh",
              riskLevel: "write",
            },
            actions: [{ id: "allow_once", label: "允许本次", style: "primary" }],
            createdAt: "2026-12-22T01:00:00.000Z",
          },
          {
            id: "srv-q-2",
            kind: "session_question",
            source: { sessionId: "s-remote-77", sessionTitle: "远端任务" },
            blocking: true,
            prompt: "请选择发布环境",
            impact: "等待选择",
            payload: {
              kind: "choice",
              requestId: "q-srv-2",
              prompt: "请选择发布环境",
              options: [{ key: "staging", label: "预发环境" }],
            },
            actions: [{ id: "reply", label: "发送回复", style: "primary" }],
            createdAt: "2026-12-22T01:01:00.000Z",
          },
          {
            id: "srv-el-3",
            kind: "session_elicitation",
            source: { sessionId: "s-remote-77", sessionTitle: "远端任务" },
            blocking: true,
            prompt: "补充部署备注",
            impact: "等待表单提交",
            payload: {
              kind: "form",
              requestId: "el-srv-3",
              title: "部署参数",
              schema: {
                type: "object",
                properties: {
                  note: { type: "string", title: "备注", default: "ok" },
                },
              },
            },
            actions: [{ id: "accept", label: "提交信息", style: "primary" }],
            createdAt: "2026-12-22T01:02:00.000Z",
          },
        ],
      },
    },
  };

  const forwardedAp: Array<{ id: string; target?: { sessionId?: string; nodeId?: string } }> = [];
  const forwardedQ: Array<{ id: string; target?: { sessionId?: string; nodeId?: string } }> = [];
  const forwardedEl: Array<{ id: string; target?: { sessionId?: string; nodeId?: string } }> = [];
  const spyBridge: RendererBridge = {
    ...baseBridge,
    async loadWorkBridge() {
      return { ok: true, supported: true, bridge: snap.workByNode!["remote-gpu"]!.bridge! };
    },
    async loadWorkDigest() {
      return snap.workByNode!["remote-gpu"]!;
    },
    async respondApproval(id, _decision, _note, target) {
      forwardedAp.push({ id, target });
      return true;
    },
    async respondQuestion(id, _answer, target) {
      forwardedQ.push({ id, target });
      return true;
    },
    async respondElicitation(id, _reply, target) {
      forwardedEl.push({ id, target });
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
            {
              value: {
                bridge: spyBridge,
                snapshot: snap,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(WorkLedgerView, { snapshot: snap , selectedWorkId: null, onSelectWorkId: () => {}, onSelectSession: () => {}, onAskMetis: () => {} }),
          ),
        ),
      );
    });

    await act(async () => {
      container.querySelector('[data-testid="bridge-action-allow-once"]')!.click();
      container.querySelector('[data-testid="bridge-action-choice-submit"]')!.click();
      container.querySelector('[data-testid="bridge-action-form-submit"]')!.click();
    });

    assert.deepEqual(forwardedAp, [
      { id: "ap-srv-1", target: { sessionId: "s-remote-77", nodeId: "remote-gpu" } },
    ]);
    assert.equal(forwardedQ.length, 1);
    assert.equal(forwardedQ[0]?.id, "q-srv-2");
    assert.equal(forwardedQ[0]?.target?.sessionId, "s-remote-77");
    assert.equal(forwardedQ[0]?.target?.nodeId, "remote-gpu");
    assert.equal(forwardedQ[0]?.target?.answers?.[0]?.kind, "preset_only");
    assert.deepEqual(forwardedQ[0]?.target?.answers?.[0]?.selected, ["预发环境"]);
    assert.deepEqual(forwardedEl, [
      { id: "el-srv-3", target: { sessionId: "s-remote-77", nodeId: "remote-gpu" } },
    ]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P0-4: draft pendingWorkId prevents same-workspace normal draft & external session hijack, and App guards rapid Work A -> Work B clicks", async () => {
  // Part A: Live Electron bridge draft metadata lifecycle
  const bindCalls: Array<{ nodeId: string; sessionId: string; workId?: string }> = [];
  let createdSeq = 0;
  const fakeApi: ElectronDesktopApi = {
    workbench: {
      async snapshot() {
        return {
          ok: true,
          data: {
            deviceId: "dev_p04",
            publicKeyPem: "PUB",
            hubConnected: false,
            nodes: [
              { id: "local", name: "本机", kind: "local-private", status: "online" },
            ],
          },
        };
      },
    },
    workspaces: {
      async list() {
        return {
          ok: true,
          data: [{ id: "ws-1", title: "metis", path: "/repo/metis" }],
        };
      },
      async create() {
        return { ok: false };
      },
      async pickDir() {
        return { ok: false };
      },
    },
    models: {
      async list() {
        return {
          ok: true,
          data: {
            routableProviders: ["openai"],
            groups: [
              {
                id: "openai",
                models: [{ id: "gpt-5", name: "GPT-5" }],
              },
            ],
          },
        };
      },
      async select() {
        return { ok: true };
      },
      async listConfigurable() {
        return { ok: true, data: [] };
      },
      async saveProvider() {
        return { ok: true };
      },
    },
    sessions: {
      async list() {
        return {
          ok: true,
          data: [{ sessionId: "s-ext-new", title: "外部新建", cwd: "/repo/metis" }],
        };
      },
      async create() {
        createdSeq += 1;
        return { ok: true, data: { sessionId: `ses_mat_${createdSeq}` } };
      },
      async rename() {
        return { ok: true };
      },
      async archive() {
        return { ok: true };
      },
      async restore() {
        return { ok: true };
      },
      async pin() {
        return { ok: true };
      },
      async fork() {
        return { ok: false };
      },
      async stop() {
        return { ok: true };
      },
      async follow() {
        return { ok: true };
      },
      async unfollow() {
        return { ok: true };
      },
      async reorder() {
        return { ok: true };
      },
    },
    chat: {
      async history() {
        return { ok: true, data: [] };
      },
      async send() {
        return { ok: true };
      },
      async steer() {
        return { ok: true };
      },
      async queue() {
        return { ok: true };
      },
    },
    work: {
      async digest() {
        return { ok: false, code: "WORK_UNSUPPORTED" };
      },
      async list() {
        return { ok: false, code: "WORK_UNSUPPORTED" };
      },
      async get() {
        return { ok: false, code: "WORK_UNSUPPORTED" };
      },
      async create() {
        return { ok: false, code: "WORK_UNSUPPORTED" };
      },
      async update() {
        return { ok: false, code: "WORK_UNSUPPORTED" };
      },
      async action() {
        return { ok: false, code: "WORK_UNSUPPORTED" };
      },
      async graph() {
        return { ok: false, code: "WORK_UNSUPPORTED" };
      },
      async edge() {
        return { ok: false, code: "WORK_UNSUPPORTED" };
      },
      async artifactRead() {
        return { ok: false, code: "WORK_UNSUPPORTED" };
      },
      async events() {
        return { ok: false, code: "WORK_UNSUPPORTED" };
      },
      async ask() {
        return { ok: false, code: "WORK_UNSUPPORTED" };
      },
      async askStatus() {
        return { ok: false, code: "WORK_UNSUPPORTED" };
      },
      async askPromote() {
        return { ok: false, code: "WORK_UNSUPPORTED" };
      },
      async hygiene() {
        return { ok: false, code: "WORK_UNSUPPORTED" };
      },
      async mount() {
        return { ok: false, code: "WORK_UNSUPPORTED" };
      },
      async recall() {
        return { ok: false, code: "WORK_UNSUPPORTED" };
      },
      async bind(req) {
        bindCalls.push({
          nodeId: req.nodeId,
          sessionId: req.sessionId,
          workId: req.workId,
        });
        return {
          ok: true,
          data: {
            ok: true,
            action: req.action,
            sessionId: req.sessionId,
            workId: req.workId ?? null,
            bound: req.action === "bind",
            sessionBindings: req.workId ? { [req.sessionId]: req.workId } : {},
          },
        };
      },
    },
  };

  const liveBridge = createElectronBridge(fakeApi);
  await liveBridge.refreshLiveState();
  // Allow background Tier-2 model hydration to settle
  await new Promise((r) => setTimeout(r, 15));

  // 1. Work A draft -> overwritten by SAME-WORKSPACE normal draft (no pendingWorkId) -> must NOT bind Work A
  const workADraft = await liveBridge.createSession("local", "metis", undefined, {
    pendingWorkId: "wrk_alpha",
  });
  assert.equal(workADraft?.pendingWorkId, "wrk_alpha");
  const normalDraft = await liveBridge.createSession("local", "metis");
  assert.equal(normalDraft?.id, workADraft?.id);
  assert.equal(normalDraft?.pendingWorkId, undefined);
  const normalSend = await liveBridge.sendMessage(normalDraft!.id, "普通草稿消息");
  assert.equal(normalSend?.ok, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(
    bindCalls.length,
    0,
    "Same-workspace normal draft must NEVER hijack Work A binding",
  );

  // 2. Work A draft -> user clicks external session -> clears draft & pendingWorkId -> must NOT bind
  await liveBridge.createSession("local", "metis", undefined, {
    pendingWorkId: "wrk_alpha",
  });
  await liveBridge.selectSession("s-ext-new");
  const afterSelectSnap = await liveBridge.getSnapshot();
  assert.equal(afterSelectSnap.draftSession, null);
  assert.equal(bindCalls.length, 0);

  // 3. Work A draft -> send message on THAT exact draft -> deterministically binds real ses_* to wrk_alpha
  const realWorkDraft = await liveBridge.createSession("local", "metis", undefined, {
    pendingWorkId: "wrk_alpha",
  });
  const workSend = await liveBridge.sendMessage(realWorkDraft!.id, "推进事项 Alpha");
  assert.equal(workSend?.ok, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(bindCalls, [
    { nodeId: "local", sessionId: "ses_mat_2", workId: "wrk_alpha" },
  ]);

  // Part B: App rapid Work A -> Work B sequence guard prevents out-of-order settle from binding stale Work A
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const mockBridge = createMockBridge("normal");
  const rawSnap = await mockBridge.getSnapshot();
  // Include a genuinely unbound local session alongside s-1 (which is bound to wrk_bridge_desktop,
  // now properly matched to metis via mountCwd instead of vanishing).
  const snap: DesktopSnapshot = {
    ...rawSnap,
    sessions: [
      ...rawSnap.sessions,
      {
        ...rawSnap.sessions[0]!,
        id: "s-unbound-local",
        title: "独立临时排查对话",
        pinned: false,
      },
    ],
  };

  const dWorkA = createDeferred<NonNullable<DesktopSnapshot["sessions"][number]> | null>();
  const dWorkB = createDeferred<NonNullable<DesktopSnapshot["sessions"][number]> | null>();
  const appBindCalls: Array<{ sessionId: string; workId?: string }> = [];
  const baseSession = snap.sessions[0]!;
  let workCreateCount = 0;

  const seqBridge: RendererBridge = {
    ...mockBridge,
    async createSession(_nodeId, _ws, _git, opts) {
      if (opts?.pendingWorkId) {
        workCreateCount += 1;
        return workCreateCount === 1 ? dWorkA.promise : dWorkB.promise;
      }
      return await mockBridge.createSession(_nodeId, _ws, _git, opts);
    },
    async bindSessionToWork(_nodeId, req) {
      appBindCalls.push({ sessionId: req.sessionId, workId: req.workId });
      return {
        ok: true,
        result: {
          ok: true,
          action: req.action,
          sessionId: req.sessionId,
          workId: req.workId ?? null,
          bound: true,
          sessionBindings: {},
        },
      };
    },
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          {
            value: {
              bridge: seqBridge,
              snapshot: snap,
              theme: "dark",
              setTheme: () => {},
            },
          },
          React.createElement(App),
        ),
      );
    });

    // Expand workspace rows in unified workspace hierarchy tree so work rows expose .sidebar-work-add-btn buttons
    for (const chevron of container.querySelectorAll("button.ws-tree-chevron")) {
      if ((chevron.getAttribute("aria-label") ?? "").startsWith("展开 ")) {
        await act(async () => {
          chevron.click();
        });
      }
    }
    const startBtns = container.querySelectorAll(".sidebar-work-add-btn");
    assert.ok(
      startBtns.length >= 2,
      `expected at least 2 .sidebar-work-add-btn buttons, got ${startBtns.length}`,
    );
    await act(async () => {
      startBtns[0]!.click();
      startBtns[1]!.click();
    });
    assert.equal(workCreateCount, 2);

    // Resolve Work B FIRST, then stale Work A SECOND
    await act(async () => {
      dWorkB.resolve({ ...baseSession, id: "ses_work_b", isDraft: false });
      await Promise.resolve();
    });
    await act(async () => {
      dWorkA.resolve({ ...baseSession, id: "ses_work_a", isDraft: false });
      await Promise.resolve();
    });

    assert.equal(appBindCalls.length, 1, "Only latest Work B should bind");
    assert.equal(appBindCalls[0]?.sessionId, "ses_work_b");
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P1-2: FilesView guards dirty unsaved edits on refresh, file switch, and close preview with inline confirm banner", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const baseBridge = createMockBridge("normal");
  const snap = await baseBridge.getSnapshot();

  const fileContents: Record<string, string> = {
    "README.md": "# Original README\n",
    "package.json": '{\n  "name": "metis"\n}\n',
  };
  let readCount = 0;
  const testBridge: RendererBridge = {
    ...baseBridge,
    async getWorkspaceFiles() {
      return [
        { name: "README.md", path: "README.md", kind: "file" },
        { name: "package.json", path: "package.json", kind: "file" },
      ];
    },
    async readWorkspaceFile(_nodeId, path) {
      readCount += 1;
      return fileContents[path] ?? null;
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
            {
              value: {
                bridge: testBridge,
                snapshot: snap,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(FilesView, {
              nodeId: "local",
              workspaceId: "p12-dirty-guard",
              sessionId: "s-p12-dirty-guard",
              cwd: "~/project/p12-dirty-guard",
              active: true,
            }),
          ),
        ),
      );
    });

    await act(async () => {
      container.querySelector('[data-file-path="README.md"]')!.click();
    });
    await act(async () => {
      container.querySelector('[data-testid="files-edit-btn"]')!.click();
    });
    const textarea = container.querySelector(
      '[data-testid="files-edit-textarea"]',
    )!;
    await act(async () => {
      setControlValue(textarea, "# Unsaved local edit\n");
    });

    // 1. Refresh button MUST be disabled with clear tooltip when dirty
    const refreshBtn = container.querySelector(
      '[data-testid="files-viewer-refresh"]',
    )!;
    assert.equal(refreshBtn.disabled, true);
    assert.equal(refreshBtn.getAttribute("title"), "请先保存或还原当前修改");
    const readsBeforeRefreshClick = readCount;
    await act(async () => {
      refreshBtn.click();
    });
    assert.equal(readCount, readsBeforeRefreshClick);

    // 2. Switching to another file shows inline guard and keeps dirty file open
    await act(async () => {
      container.querySelector('[data-file-path="package.json"]')!.click();
    });
    const guardBanner = container.querySelector(
      '[data-testid="files-edit-dirty-guard-banner"]',
    );
    assert.ok(guardBanner, "expected inline dirty-edit guard banner");
    assert.ok(
      guardBanner!.textContent.includes("当前文件有未保存修改，确定放弃并切换吗？"),
    );
    assert.equal(
      container.querySelector('[data-testid="files-edit-textarea"]')!.value,
      "# Unsaved local edit\n",
    );

    // 3. Clicking '继续编辑' dismisses guard and preserves edits
    await act(async () => {
      container.querySelector('[data-testid="files-edit-dirty-keep-btn"]')!.click();
    });
    assert.equal(
      container.querySelector('[data-testid="files-edit-dirty-guard-banner"]'),
      null,
    );
    assert.equal(
      container.querySelector('[data-testid="files-edit-textarea"]')!.value,
      "# Unsaved local edit\n",
    );

    // 4. Closing preview while dirty also shows inline guard; confirming discards & closes
    await act(async () => {
      container.querySelector('[data-testid="files-preview-close"]')!.click();
    });
    assert.ok(
      container.querySelector('[data-testid="files-edit-dirty-guard-banner"]'),
    );
    await act(async () => {
      container
        .querySelector('[data-testid="files-edit-dirty-discard-btn"]')!
        .click();
    });
    assert.equal(
      container.querySelector('[data-testid="files-edit-textarea"]'),
      null,
    );

    // 5. Re-open README.md, dirty it, switch to package.json, and confirm discard -> loads package.json
    await act(async () => {
      container.querySelector('[data-file-path="README.md"]')!.click();
    });
    await act(async () => {
      container.querySelector('[data-testid="files-edit-btn"]')!.click();
    });
    await act(async () => {
      setControlValue(
        container.querySelector('[data-testid="files-edit-textarea"]')!,
        "# Another unsaved edit\n",
      );
    });
    await act(async () => {
      container.querySelector('[data-file-path="package.json"]')!.click();
    });
    await act(async () => {
      container
        .querySelector('[data-testid="files-edit-dirty-discard-btn"]')!
        .click();
    });
    assert.ok(container.textContent.includes('"name": "metis"'));
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P1-4: formatWorkEventHuman handles both work.status_changed and work.transitioned", async () => {
  const mockBridge = createMockBridge("normal");
  const bridgeRes = await mockBridge.loadWorkBridge!("local");
  assert.deepEqual(bridgeRes.bridge!.installedPacks, []);

  // P1-4: work.status_changed and work.transitioned both honor payload.to ?? payload.toStatus
  const baseEvt = {
    seq: 1,
    workId: "wrk_1",
    actor: "agent",
    createdAt: "2026-12-22T00:00:00.000Z",
  };
  assert.equal(
    formatWorkEventHuman({
      ...baseEvt,
      type: "work.status_changed",
      payload: { to: "review", reason: "单测全绿" },
    }),
    "状态调整为「待确认」（单测全绿）",
  );
  assert.equal(
    formatWorkEventHuman({
      ...baseEvt,
      type: "work.status_changed",
      payload: { toStatus: "done" },
    }),
    "状态调整为「已完成」",
  );
  assert.equal(
    formatWorkEventHuman({
      ...baseEvt,
      type: "work.transitioned",
      payload: { to: "active" },
    }),
    "状态调整为「进行中」",
  );
  assert.equal(
    formatWorkEventHuman({
      ...baseEvt,
      type: "work.transitioned",
      payload: { toStatus: "blocked", reason: "等待接口" },
    }),
    "状态调整为「阻塞」（等待接口）",
  );
});

test("D2: App keeps File/Diff/Terminal native whenever cwd exists (zero capability pack gating)", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const bridge = createMockBridge("normal");
  const snap = await bridge.getSnapshot();

  // Even with installedPacks: [] (D2 retired), native code workspace triggers remain enabled
  const localWork = snap.workByNode!.local!;
  snap.workByNode!.local = {
    ...localWork,
    bridge: {
      ...localWork.bridge!,
      installedPacks: [],
    },
  };
  if (snap.sessions[0]) {
    snap.sessions[0] = { ...snap.sessions[0], diffStat: "+18 -4" };
    snap.activeSessionId = snap.sessions[0].id;
  }

  try {
    await act(async () => {
      root.render(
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
          React.createElement(App),
        ),
      );
    });

    assert.equal(
      container.querySelector('[data-testid="bridge-packs-trigger"]'),
      null,
      "WorkLedgerView must not render retired 能力包 button",
    );
    // Expand workspace & work nodes so bound session s-1 is visible in the unified tree
    for (const btn of container.querySelectorAll("button.ws-tree-chevron, .sidebar-work-toggle")) {
      await act(async () => {
        btn.click();
      });
    }
    const targetSessionRow =
      container.querySelector('.session-row[data-session-id="s-1"]') ??
      container.querySelector(".session-row[data-session-id]");
    assert.ok(targetSessionRow, "expected visible session row in sidebar");
    await act(async () => {
      targetSessionRow.click();
    });
    assert.ok(
      container.querySelector('[data-testid="thread-diff-pill"]'),
      "ThreadHeader must keep native diff pill without code_workspace pack gating",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P2-1: WorkView renders BridgeControlRoom instead of empty onboarding when host has 0 works but active live client approval", () => {
  const snap = buildFixtureSnapshot("empty");
  const bridge = createMockBridge("empty");
  const liveSession = {
    id: "s-live-approval",
    title: "部署验证",
    hostId: "local",
    hostName: "local-mac",
    isRemote: false,
    project: "metis",
    cwd: "~/project/metis",
    branch: "main",
    status: "approval" as const,
    unread: true,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    telemetry: {
      hostName: "local-mac",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 12,
      contextTokens: "12k",
    },
  };
  snap.sessions = [liveSession];
  snap.pendingApprovalsBySession = {
    "s-live-approval": {
      id: "ap-live-zero-works",
      sessionId: "s-live-approval",
      hostName: "local-mac",
      cwd: "~/project/metis",
      toolName: "shell",
      command: "pnpm test",
      reason: "运行验证脚本",
      riskLevel: "write",
      receivedAtMs: Date.now(),
    },
  };

  const html = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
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
        React.createElement(WorkLedgerView, { snapshot: snap , selectedWorkId: null, onSelectWorkId: () => {}, onSelectSession: () => {}, onAskMetis: () => {} }),
      ),
    ),
  );

  assert.ok(
    html.includes('data-testid="work-ledger-view"'),
    "Expected WorkLedgerView when 0 works exist but a live client approval is active",
  );
  assert.equal(
    html.includes('data-testid="work-empty-state"'),
    false,
    "Must NOT fall into empty onboarding when live client approval is waiting",
  );
  assert.ok(html.includes('data-testid="bridge-pending-card"'));
});

test("Live UX Fix 1-4: Sidebar plan action lives inside .ws-tree-actions, unified top nav replaces tabs, App lands on Control Room + auto-loads WorkBridge, and Day-1 zero-works Bridge stays live with unbound sessions", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  try {
    // 1. App lands directly on 控制室 & auto-loads bridge.loadWorkBridge once per online host whose workByNode is undefined/idle
    const baseBridge = createMockBridge("normal");
    const snap = await baseBridge.getSnapshot();
    snap.workByNode = {
      "nix-home": { status: "idle", error: null },
    };
    const autoLoadCalls: string[] = [];
    const trackedBridge: RendererBridge = {
      ...baseBridge,
      async loadWorkBridge(nodeId, opts) {
        autoLoadCalls.push(nodeId);
        return baseBridge.loadWorkBridge!(nodeId, opts);
      },
    };

    await act(async () => {
      root.render(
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
          React.createElement(App),
        ),
      );
      await Promise.resolve();
    });

    assert.ok(
      autoLoadCalls.includes("local"),
      `Expected App auto-load effect to invoke loadWorkBridge("local"), got ${JSON.stringify(autoLoadCalls)}`,
    );
    assert.ok(
      autoLoadCalls.includes("nix-home"),
      `Expected App auto-load effect to invoke loadWorkBridge("nix-home") for idle host, got ${JSON.stringify(autoLoadCalls)}`,
    );

    // Re-render with populated workByNode to inspect unified Sidebar & Control Room landing
    const readySnap = await baseBridge.getSnapshot();
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          {
            value: {
              bridge: trackedBridge,
              snapshot: readySnap,
              theme: "dark",
              setTheme: () => {},
            },
          },
          React.createElement(App),
        ),
      );
    });

    assert.ok(
      container.querySelector('[data-testid="work-ledger-view"]'),
      "App must land directly on WorkLedgerView on startup",
    );
    const workLedgerNavBtn = container.querySelector('[data-testid="sidebar-nav-overview"]');
    assert.ok(workLedgerNavBtn, "Expected pinned 全局总览 nav button");
    assert.ok(
      workLedgerNavBtn!.className.includes("active"),
      "Pinned 全局总览 nav button must be active on startup",
    );
    const metisOrb = container.querySelector('[data-testid="topbar-metis-orb"]');
    assert.ok(
      metisOrb,
      "Phase 4 must re-light topbar-metis-orb button",
    );
    assert.ok(
      container.querySelector('[data-testid="ledger-ask-metis-btn"]'),
      "Phase 4 must re-light ledger-ask-metis-btn when App wires onAskMetis",
    );
    await act(async () => {
      metisOrb!.click();
    });
    assert.ok(
      container.querySelector('[data-testid="quick-summon-bar"]'),
      "Clicking topbar-metis-orb must open QuickSummonBar",
    );
    await act(async () => {
      container.querySelector('[data-testid="quick-summon-close-btn"]')!.click();
    });
    assert.equal(
      container.querySelector(".sidebar-tabs"),
      null,
      "Legacy competing [会话 | 控制室] tablist must be removed",
    );

    // Quick-new '+' menu opens with 新建独立对话 & 记一笔事项 & 派发后台任务
    const quickNewBtn = container.querySelector('[data-testid="sidebar-quick-new"]');
    assert.ok(quickNewBtn, "Expected compact + quick-new button beside 全局总览");
    await act(async () => {
      quickNewBtn!.click();
    });
    const quickMenu = container.querySelector('[data-testid="sidebar-quick-new-menu"]');
    assert.ok(quickMenu, "Expected quick-new menu to open");
    assert.ok(quickMenu!.textContent.includes("新建独立对话"));
    assert.ok(quickMenu!.textContent.includes("记一笔事项"));

    // Fix 1: Legacy workspace copilot Sparkles button removed in Phase 3B
    assert.equal(
      container.querySelector('[data-testid="sidebar-ws-plan-metis"]'),
      null,
      "Legacy per-workspace copilot button must be removed",
    );
    assert.equal(
      container.querySelector(".ws-plan-pill"),
      null,
      "Legacy inline .ws-plan-pill must be removed",
    );

    // Fix 4: Day-1 zero-works host with existing live unbound session renders BridgeControlRoom + CoPilotDock + unbound session promote flow
    const day1Bridge = createMockBridge("empty");
    const day1Snap = await day1Bridge.getSnapshot();
    const existingSession = {
      id: "s-day1-design",
      title: "Work System Design And Re",
      hostId: "local",
      hostName: "local-mac",
      isRemote: false,
      project: "metis",
      cwd: "~/project/metis",
      branch: "main",
      status: "idle" as const,
      unread: false,
      pinned: false,
      archived: false,
      updatedLabel: "刚刚",
      updatedAtMs: Date.now(),
      telemetry: {
        hostName: "local-mac",
        branch: "main",
        mcpConnected: 0,
        backgroundJobs: 0,
        tokPerSec: 0,
        cacheHitPct: 0,
        contextPct: 10,
        contextTokens: "10k",
      },
    };
    day1Snap.sessions = [existingSession];
    const promotedWorkCalls: Array<{ title: string; projectKey: string | null }> = [];
    const boundCalls: Array<{ sessionId: string; workId: string }> = [];
    const selectedSessions: string[] = [];
    const day1TrackedBridge: RendererBridge = {
      ...day1Bridge,
      async createWork(nodeId, req) {
        promotedWorkCalls.push({
          title: req.title,
          projectKey: req.projectKey ?? null,
        });
        return day1Bridge.createWork!(nodeId, req);
      },
      async bindSessionToWork(nodeId, req) {
        if (req.action === "bind") {
          boundCalls.push({ sessionId: req.sessionId, workId: req.workId });
        }
        return day1Bridge.bindSessionToWork!(nodeId, req);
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
                bridge: day1TrackedBridge,
                snapshot: day1Snap,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(WorkLedgerView, {
              snapshot: day1Snap,
              selectedWorkId: null,
              onSelectWorkId: () => {},
              onSelectSession: (sid) => selectedSessions.push(sid),
              onAskMetis: () => {},
            }),
          ),
        ),
      );
    });

    assert.ok(
      container.querySelector('[data-testid="work-ledger-view"]'),
      "Day-1 zero-works host must render WorkLedgerView",
    );
    assert.equal(
      container.querySelector('[data-testid="bridge-copilot-dock"]'),
      null,
      "Day-1 zero-works host must NOT embed retired CoPilotDock",
    );
    assert.ok(
      container.querySelector('[data-testid="work-empty-state"]'),
      "Day-1 zero-works host must expose work-empty-state inside WorkLedgerView",
    );
    const unboundSection = container.querySelector('[data-testid="bridge-unbound-sessions"]');
    assert.ok(unboundSection, "Expected unbound sessions promote section");
    assert.ok(unboundSection!.textContent.includes("Work System Design And Re"));

    await act(async () => {
      unboundSection!.querySelector("button")!.click();
    });
    assert.deepEqual(selectedSessions, ["s-day1-design"]);

    await act(async () => {
      unboundSection!.querySelectorAll("button").find((b) => b.textContent.includes("转为事项"))!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(promotedWorkCalls.length, 1);
    assert.equal(promotedWorkCalls[0]?.title, "Work System Design And Re");
    assert.equal(promotedWorkCalls[0]?.projectKey, "metis");
    assert.equal(boundCalls.length, 1);
    assert.equal(boundCalls[0]?.sessionId, "s-day1-design");
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P1-2: FloatingComposer guards rapid model switches with monotonic modelSelectSeqRef and rolls back rejected promises to authoritative model without unhandled rejections", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const baseSnap = buildFixtureSnapshot("normal");
  const baseSession = {
    ...baseSnap.sessions.find((s) => s.id === "s-1")!,
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    effort: "high" as const,
  };
  const catalog = baseSnap.modelCatalogByNode.local ?? [];
  const providers = baseSnap.providersByNode.local ?? [];

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  const deferreds: Array<ReturnType<typeof createDeferred<boolean>>> = [];
  const pickCalls: Array<{ provider: string; model: string }> = [];

  composerDrafts.reset();
  try {
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(FloatingComposer, {
            session: baseSession,
            activeModels: catalog,
            configurableProviders: providers,
            effortByModel: baseSnap.effortByModel,
            activeProvider: "anthropic",
            onSend: () => ({ ok: true }),
            onStop: () => {},
            onSelectModel: (provider, model) => {
              pickCalls.push({ provider, model });
              const d = createDeferred<boolean>();
              deferreds.push(d);
              return d.promise;
            },
          }),
        ),
      );
    });

    const pickOption = async (labelSubstring: string) => {
      if (!container.querySelector('[data-testid="run-profile-popover"]')) {
        await act(async () => {
          container
            .querySelector('[data-testid="run-profile-trigger"]')!
            .click();
        });
      }
      const opt = container
        .querySelectorAll('[data-testid="run-profile-model-list"] [role="option"]')
        .find((el) => el.textContent.includes(labelSubstring));
      assert.ok(opt, `expected model option containing "${labelSubstring}"`);
      await act(async () => {
        opt!.click();
      });
    };

    // Rapid selection: Model A (GPT-5.4 Codex, slow fail) -> Model B (Gemini 2.5 Pro, fast pass)
    await pickOption("GPT-5.4 Codex");
    await pickOption("Gemini 2.5 Pro");
    assert.equal(pickCalls.length, 2);

    // Model B resolves true first -> committedModelRef updates to Gemini 2.5 Pro
    await act(async () => {
      deferreds[1]!.resolve(true);
      await Promise.resolve();
    });
    assert.ok(
      container
        .querySelector('[data-testid="run-profile-trigger"]')!
        .textContent.includes("Gemini 2.5 Pro"),
    );

    // Model A resolves false late -> stale seq MUST be ignored, Model B remains selected
    await act(async () => {
      deferreds[0]!.resolve(false);
      await Promise.resolve();
    });
    assert.ok(
      container
        .querySelector('[data-testid="run-profile-trigger"]')!
        .textContent.includes("Gemini 2.5 Pro"),
      "Stale slow failure for Model A must NOT roll back fast-succeeded Model B",
    );

    // Model C rejects -> cleanly rolls back to authoritative committed Model B (Gemini 2.5 Pro), ZERO unhandled rejection
    await pickOption("GPT-5.4 Codex");
    assert.ok(
      container
        .querySelector('[data-testid="run-profile-trigger"]')!
        .textContent.includes("GPT-5.4 Codex"),
    );
    await act(async () => {
      deferreds[2]!.reject(new Error("RPC network error"));
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.ok(
      container
        .querySelector('[data-testid="run-profile-trigger"]')!
        .textContent.includes("Gemini 2.5 Pro"),
      "Rejected onSelectModel promise must roll back to last committed model (Gemini 2.5 Pro)",
    );

    // Two consecutive failing picks (D pending -> E fails): E must roll back to committed Gemini 2.5 Pro, NOT unconfirmed D!
    await pickOption("GPT-5.4 Codex");
    await pickOption("Claude Sonnet 4.6");
    await act(async () => {
      deferreds[4]!.resolve(false);
      await Promise.resolve();
    });
    assert.ok(
      container
        .querySelector('[data-testid="run-profile-trigger"]')!
        .textContent.includes("Gemini 2.5 Pro"),
      "Rollback must restore authoritative committed model, never an unconfirmed optimistic pick",
    );
    await act(async () => {
      deferreds[3]!.reject(new Error("late stale rejection"));
      await Promise.resolve();
      await Promise.resolve();
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      unhandled.length,
      0,
      `Expected 0 unhandled rejections, got ${unhandled.length}`,
    );
  } finally {
    process.off("unhandledRejection", onUnhandled);
    composerDrafts.reset();
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Work 6: Sidebar folds done Works into default-collapsed 已完成 (N) disclosure with auto-expand on selection/search and status-inclusive tooltips", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const bridge = createMockBridge("normal");
  const baseSnap = await bridge.getSnapshot();

  // Add a done work with a bound session + nested subagent in metis workspace, and a done unmounted work
  const localWorkState = baseSnap.workByNode!.local!;
  const doneBoundWork = {
    ...localWorkState.works![0]!,
    id: "wrk_done_bound" as WorkId,
    title: "已完成的工作区事项",
    status: "done" as const,
    projectKey: "metis",
    traits: { workspaces: ["metis"] },
  };
  const doneUnmountedWork = {
    ...localWorkState.works![0]!,
    id: "wrk_done_unmounted" as WorkId,
    title: "已完成的独立想法",
    status: "done" as const,
    projectKey: null,
    traits: {},
  };
  const activeReadyWork = {
    ...localWorkState.works![0]!,
    id: "wrk_active_ready" as WorkId,
    title: "待开始的渲染重构",
    status: "ready" as const,
    projectKey: "metis",
    traits: { workspaces: ["metis"] },
  };

  const doneRootSession = {
    ...baseSnap.sessions[0]!,
    id: "ses_done_root",
    title: "已完成执行主会话",
    hostId: "local",
    project: "metis",
    archived: false,
    origin: undefined,
    parentSessionId: undefined,
  };
  const doneChildSubagent = {
    ...baseSnap.sessions[0]!,
    id: "ses_done_child",
    title: "已完成子代理",
    hostId: "local",
    project: "metis",
    archived: false,
    origin: "subagent" as const,
    parentSessionId: "ses_done_root",
    subagentLabel: "worker-done",
  };
  const crossWsDoneSession = {
    ...baseSnap.sessions[0]!,
    id: "ses_cross_ws_done",
    title: "跨仓联动发布校验",
    hostId: "local",
    project: "metis-mobile",
    cwd: "/work/metis-mobile",
    archived: false,
    origin: undefined,
    parentSessionId: undefined,
  };
  const doneOnlyWorkspaceEntry = {
    id: "ws-done-only",
    project: "done-only-repo",
    cwd: "/work/done-only-repo",
    isGitRepo: false,
  };
  const doneOnlyWork = {
    ...localWorkState.works![0]!,
    id: "wrk_done_only_repo" as WorkId,
    title: "唯一已完成事项",
    status: "done" as const,
    projectKey: "done-only-repo",
    traits: { workspaces: ["done-only-repo"] },
  };

  const snap: DesktopSnapshot = {
    ...baseSnap,
    activeSessionId: baseSnap.sessions[0]?.id ?? null,
    hosts: baseSnap.hosts.map((h) =>
      h.id === "local"
        ? {
            ...h,
            workspaceEntries: [
              ...(h.workspaceEntries ?? []),
              doneOnlyWorkspaceEntry,
            ],
          }
        : h,
    ),
    sessions: [
      ...baseSnap.sessions,
      doneRootSession,
      doneChildSubagent,
      crossWsDoneSession,
    ],
    workByNode: {
      ...baseSnap.workByNode,
      local: {
        ...localWorkState,
        works: [
          ...localWorkState.works!,
          activeReadyWork,
          doneBoundWork,
          doneUnmountedWork,
          doneOnlyWork,
        ],
        bridge: {
          ...localWorkState.bridge!,
          sessionBindings: {
            ...localWorkState.bridge!.sessionBindings,
            ses_done_root: "wrk_done_bound",
            ses_cross_ws_done: "wrk_done_bound",
          },
        },
      },
    },
  };

  const renderSidebar = async (opts?: {
    snapshot?: DesktopSnapshot;
    canvasMode?: "session" | "work_ledger" | "work_item" | "archive";
    selectedWorkId?: WorkId | null;
  }) => {
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            {
              value: {
                bridge,
                snapshot: opts?.snapshot ?? snap,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(Sidebar, {
              snapshot: opts?.snapshot ?? snap,
              canvasMode: opts?.canvasMode ?? "session",
              selectedWorkId: opts?.selectedWorkId ?? null,
              defaultGroupBy: "project",
              onSelectTab: () => {},
              onSelectWorkId: () => {},
              onSelectSession: () => {},
              onCreateSession: () => {},
              onOpenSettings: () => {},
            }),
          ),
        ),
      );
    });
  };

  try {
    // 1. Default state: active work visible with WorkStatusMark + status tooltip/aria-label; done works collapsed!
    await renderSidebar();

    const activeRow = container.querySelector(
      '[data-testid="sidebar-work-row-wrk_active_ready"]',
    );
    assert.ok(activeRow, "active ready work must be visible by default");
    const activeMain = activeRow!.querySelector(".sidebar-work-main")!;
    assert.equal(activeMain.getAttribute("title"), "待开始的渲染重构 · 待开始");
    assert.equal(
      activeMain.getAttribute("aria-label"),
      "待开始的渲染重构 · 待开始",
    );
    const activeMark = activeRow!.querySelector(".work-status-mark");
    assert.ok(activeMark, "Sidebar work row must render <WorkStatusMark />");
    assert.equal(activeMark!.getAttribute("data-work-status"), "ready");
    assert.equal(activeMark!.getAttribute("data-work-glyph"), "hollow-circle");

    // Done work must be folded into default-collapsed 已完成 (N) disclosure
    assert.equal(
      container.querySelector('[data-testid="sidebar-work-row-wrk_done_bound"]'),
      null,
      "done workspace work must be collapsed by default",
    );
    const metisDoneToggle = container.querySelector(
      '[data-testid="sidebar-done-works-toggle-metis"]',
    );
    assert.ok(metisDoneToggle, "expected 已完成 (N) toggle under metis workspace");
    assert.equal(metisDoneToggle!.getAttribute("aria-expanded"), "false");
    assert.match(metisDoneToggle!.textContent, /已完成 \(\d+\)/);

    // Unmounted group defaults to 1-level collapsed; expanding it reveals default-collapsed 已完成 (N) toggle
    assert.equal(
      container.querySelector(
        '[data-testid="sidebar-work-row-wrk_done_unmounted"]',
      ),
      null,
      "done unmounted work must be collapsed by default",
    );
    const unmountedToggle = container.querySelector(
      '[data-testid="sidebar-unmounted-works-group"] button',
    );
    assert.ok(unmountedToggle, "expected 未绑定目录 collapsible group header");
    await act(async () => {
      unmountedToggle!.click();
    });
    const unmountedDoneToggle = container.querySelector(
      '[data-testid="sidebar-done-works-toggle-unmounted"]',
    );
    assert.ok(
      unmountedDoneToggle,
      "expected 已完成 (N) toggle under 未绑定目录 group",
    );
    assert.equal(unmountedDoneToggle!.getAttribute("aria-expanded"), "false");

    // 2. Manual click expands & collapses 已完成 (N), showing dimmed .is-done row + status tooltip
    await act(async () => {
      metisDoneToggle!.click();
    });
    assert.equal(metisDoneToggle!.getAttribute("aria-expanded"), "true");
    const doneRow = container.querySelector(
      '[data-testid="sidebar-work-row-wrk_done_bound"]',
    );
    assert.ok(doneRow, "clicking 已完成 (N) toggle must reveal done works");
    assert.ok(
      doneRow!.className.includes("is-done"),
      "done Sidebar row must have is-done visual de-emphasis class",
    );
    const doneMain = doneRow!.querySelector(".sidebar-work-main")!;
    assert.equal(doneMain.getAttribute("title"), "已完成的工作区事项 · 已完成");
    assert.equal(
      doneMain.getAttribute("aria-label"),
      "已完成的工作区事项 · 已完成",
    );
    assert.equal(
      doneRow!.querySelector(".work-status-mark")?.getAttribute("data-work-glyph"),
      "filled-check",
    );

    await act(async () => {
      metisDoneToggle!.click();
    });
    assert.equal(metisDoneToggle!.getAttribute("aria-expanded"), "false");
    assert.equal(
      container.querySelector('[data-testid="sidebar-work-row-wrk_done_bound"]'),
      null,
    );

    // 3. Auto-expand when selectedWorkId hits a done work (in work_item mode)
    await renderSidebar({
      canvasMode: "work_item",
      selectedWorkId: "wrk_done_bound",
    });
    assert.equal(
      container
        .querySelector('[data-testid="sidebar-done-works-toggle-metis"]')!
        .getAttribute("aria-expanded"),
      "true",
      "selecting a done work must auto-expand 已完成 (N)",
    );
    assert.ok(
      container.querySelector('[data-testid="sidebar-work-row-wrk_done_bound"]'),
    );

    // Manual collapse while selected must still be honored
    await act(async () => {
      container
        .querySelector('[data-testid="sidebar-done-works-toggle-metis"]')!
        .click();
    });
    assert.equal(
      container
        .querySelector('[data-testid="sidebar-done-works-toggle-metis"]')!
        .getAttribute("aria-expanded"),
      "false",
    );

    // 4. Auto-expand when activeSessionId hits a nested subagent bound to a done work!
    await renderSidebar({
      canvasMode: "session",
      selectedWorkId: null,
      snapshot: { ...snap, activeSessionId: "ses_done_child" },
    });
    assert.equal(
      container
        .querySelector('[data-testid="sidebar-done-works-toggle-metis"]')!
        .getAttribute("aria-expanded"),
      "true",
      "selecting a nested subagent of a done work bound session must auto-expand 已完成 (N)",
    );
    assert.ok(
      container.querySelector('[data-testid="sidebar-work-row-wrk_done_bound"]'),
    );

    // 5. Auto-expand when sidebar search matches a done work, and collapse back when cleared!
    await renderSidebar({ canvasMode: "session", selectedWorkId: null });
    assert.equal(
      container
        .querySelector('[data-testid="sidebar-done-works-toggle-metis"]')!
        .getAttribute("aria-expanded"),
      "false",
    );
    const filterBtn = container.querySelector('button[aria-label="筛选会话"]')!;
    await act(async () => {
      filterBtn.click();
    });
    const filterInput = container.querySelector(".sidebar-filter-input")!;
    await act(async () => {
      setControlValue(filterInput, "已完成的工作区事项");
    });
    assert.equal(
      container
        .querySelector('[data-testid="sidebar-done-works-toggle-metis"]')!
        .getAttribute("aria-expanded"),
      "true",
      "sidebar search matching a done work must auto-expand 已完成 (N)",
    );
    assert.ok(
      container.querySelector('[data-testid="sidebar-work-row-wrk_done_bound"]'),
    );

    await act(async () => {
      setControlValue(filterInput, "");
    });
    assert.equal(
      container
        .querySelector('[data-testid="sidebar-done-works-toggle-metis"]')!
        .getAttribute("aria-expanded"),
      "false",
      "clearing search must return 已完成 (N) to default collapsed state",
    );

    // 6. Searching a nested subagent under a done work must auto-expand 已完成 (N) & NEVER leak Layer 2 session into 独立对话
    await act(async () => {
      setControlValue(filterInput, "worker-done");
    });
    assert.equal(
      container
        .querySelector('[data-testid="sidebar-done-works-toggle-metis"]')!
        .getAttribute("aria-expanded"),
      "true",
      "subagent search hit must auto-expand 已完成 (N)",
    );
    assert.ok(
      container.querySelector('[data-testid="sidebar-work-row-wrk_done_bound"]'),
    );
    assert.equal(
      container.querySelector(
        '[data-testid="sidebar-unbound-sessions-metis"] [data-session-id="ses_done_root"]',
      ),
      null,
      "Layer 2 bound session must NEVER leak into 独立对话 when matched via subagent search",
    );

    // 7. Cross-workspace bound session search retains owning workspace metis and NEVER leaks into metis-mobile 独立对话
    await act(async () => {
      setControlValue(filterInput, "跨仓联动发布校验");
    });
    assert.equal(
      container
        .querySelector('[data-testid="sidebar-done-works-toggle-metis"]')!
        .getAttribute("aria-expanded"),
      "true",
      "cross-workspace bound session search must retain owning workspace and auto-expand 已完成 (N)",
    );
    assert.ok(
      container.querySelector(
        '[data-testid="sidebar-work-sessions-wrk_done_bound"] [data-session-id="ses_cross_ws_done"]',
      ),
    );
    assert.equal(
      container.querySelector(
        '[data-testid="sidebar-unbound-sessions-metis-mobile"] [data-session-id="ses_cross_ws_done"]',
      ),
      null,
      "cross-workspace Layer 2 session must NEVER leak into target workspace 独立对话",
    );

    // 8. Searching only workspace name keeps done works folded (does not explode 50 historical done works open)
    await act(async () => {
      setControlValue(filterInput, "metis");
    });
    assert.equal(
      container
        .querySelector('[data-testid="sidebar-done-works-toggle-metis"]')!
        .getAttribute("aria-expanded"),
      "false",
      "filtering by workspace name alone must not auto-expand 已完成 (N)",
    );

    await act(async () => {
      setControlValue(filterInput, "");
    });

    // 9. Boundary workspaces: 0-done workspace hides 已完成 toggle; done-only workspace renders 已完成 (1) and is not empty
    assert.equal(
      container.querySelector(
        '[data-testid="sidebar-done-works-toggle-metis-mobile"]',
      ),
      null,
      "workspace with 0 done works must silently hide 已完成 disclosure",
    );
    const doneOnlyGroup = container.querySelector(
      '[data-workspace-id="ws-done-only"]',
    );
    assert.ok(doneOnlyGroup, "expected done-only workspace group");
    assert.equal(
      doneOnlyGroup!.getAttribute("data-empty-workspace"),
      null,
      "workspace with only done works must not be marked empty",
    );
    const doneOnlyChevron = doneOnlyGroup!.querySelector(
      "button.ws-tree-chevron",
    );
    if (
      doneOnlyChevron &&
      (doneOnlyChevron.getAttribute("aria-label") ?? "").startsWith("展开 ")
    ) {
      await act(async () => {
        doneOnlyChevron.click();
      });
    }
    const doneOnlyToggle = container.querySelector(
      '[data-testid="sidebar-done-works-toggle-done-only-repo"]',
    );
    assert.ok(doneOnlyToggle);
    assert.equal(doneOnlyToggle!.getAttribute("aria-expanded"), "false");
    assert.ok(doneOnlyToggle!.textContent.includes("已完成 (1)"));

    // 10. Collapsed parent workspace: search temporarily reveals matching done work; selecting done work auto-expands collapsed parent!
    const metisChevron = container.querySelector(
      'button.ws-tree-chevron[aria-label="折叠 metis"]',
    );
    assert.ok(metisChevron, "expected collapse chevron for metis workspace");
    await act(async () => {
      metisChevron!.click();
    });
    assert.equal(
      container.querySelector('[data-testid="sidebar-ws-works-metis"]'),
      null,
      "collapsing metis workspace must hide its works",
    );
    await act(async () => {
      setControlValue(filterInput, "已完成的工作区事项");
    });
    assert.ok(
      container.querySelector('[data-testid="sidebar-work-row-wrk_done_bound"]'),
      "search must temporarily reveal matching done work inside collapsed workspace",
    );
    await act(async () => {
      setControlValue(filterInput, "");
    });
    assert.equal(
      container.querySelector('[data-testid="sidebar-ws-works-metis"]'),
      null,
      "clearing search restores collapsed workspace state",
    );
    await renderSidebar({
      canvasMode: "work_item",
      selectedWorkId: "wrk_done_bound",
    });
    assert.ok(
      container.querySelector('[data-testid="sidebar-work-row-wrk_done_bound"]'),
      "selecting a done work must auto-expand its collapsed parent workspace and 已完成 (N)",
    );

    // 11. Keyboard navigation skips hidden sessions bound to collapsed done works (zero unmounted phantom focus targets)
    await renderSidebar({
      canvasMode: "session",
      selectedWorkId: null,
    });
    assert.equal(
      container
        .querySelector('[data-testid="sidebar-done-works-toggle-metis"]')!
        .getAttribute("aria-expanded"),
      "false",
    );
    assert.equal(
      container.querySelector('[data-session-id="ses_done_root"]'),
      null,
      "bound session of collapsed done work must not be mounted",
    );
    assert.equal(
      container.querySelector('[data-focus-primary="true"]')?.getAttribute("data-session-id") ===
        "ses_done_root",
      false,
      "primaryFocusId must never point to an unmounted done-work session",
    );

    assertZeroBannedJargon(container.textContent, "Sidebar Work 6 DOM");
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Work 6: WorkItemHomeView deps omit fabricated active mark when peer status unknown, ThreadHeader popover & WorkStageDrawer adopt WorkStatusMark + canonical labels", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const baseBridge = createMockBridge("normal");
  const snap = await baseBridge.getSnapshot();
  const knownUpstream = {
    ...snap.workByNode!.local!.works![0]!,
    id: "wrk_known_up" as WorkId,
    title: "已知上游事项",
    status: "ready" as const,
  };
  const focusWork = {
    ...snap.workByNode!.local!.works![0]!,
    id: "wrk_focus_deps" as WorkId,
    title: "依赖验证主事项",
    status: "review" as const,
  };
  const testBridge = {
    ...baseBridge,
    async getWorkDetail(_nodeId: string, workId: WorkId) {
      return {
        ok: true,
        supported: true,
        detail: {
          work: focusWork,
          mount: null,
          linkedCwd: null,
          artifacts: [],
          events: [],
          edges: [
            {
              fromId: knownUpstream.id,
              toId: workId,
              kind: "blocks" as const,
              reason: "known peer",
              createdAt: "2026-12-25T09:00:00.000Z",
            },
            {
              fromId: "wrk_unknown_peer" as WorkId,
              toId: workId,
              kind: "blocks" as const,
              reason: "unfetched peer",
              createdAt: "2026-12-25T09:00:00.000Z",
            },
          ],
          runs: [],
          children: [],
          heritagePreview: { workId, items: [] },
        },
      };
    },
  };

  try {
    // 1. WorkItemHomeView upstream deps: known peer gets hollow-circle + tooltip; unknown peer does NOT fabricate active mark!
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: testBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkItemHomeView, {
              nodeId: "local",
              workId: focusWork.id,
              bridgeData: snap.workByNode!.local!.bridge!,
              allWorks: [focusWork, knownUpstream],
              sessions: snap.sessions,
              hostWorkspaces: [],
              installedPacks: snap.workByNode!.local!.bridge!.installedPacks,
              onBack: () => {},
              onSelectWork: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const depCards = container.querySelectorAll(".bridge-dep-card");
    assert.equal(depCards.length, 2);
    assert.equal(depCards[0]!.getAttribute("title"), "已知上游事项 · 待开始");
    assert.equal(depCards[0]!.getAttribute("aria-label"), "已知上游事项 · 待开始");
    assert.equal(
      depCards[0]!.querySelector(".work-status-mark")?.getAttribute("data-work-glyph"),
      "hollow-circle",
    );
    assert.equal(depCards[1]!.getAttribute("title"), "wrk_unknown_peer");
    assert.equal(
      depCards[1]!.querySelector(".work-status-mark"),
      null,
      "unknown peer dependency must NOT fabricate an active status mark",
    );

    // 2. WorkStageDrawer displays <WorkStatusMark /> + canonical label once detail loads
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: testBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkStageDrawer, {
              nodeId: "local",
              work: focusWork,
              card: snap.workByNode!.local!.cardsByWorkId![focusWork.id]!,
              allWorks: [focusWork],
              hostWorkspaces: [],
              onQuickAction: async () => {},
              onRequestFriction: () => {},
              onMountWorkspace: async () => {},
              onInheritHeritage: async () => {},
              onOpenAsk: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    const drawerMark = container.querySelector(
      '[data-testid="work-stage-drawer"] .work-status-mark',
    );
    assert.ok(drawerMark, "WorkStageDrawer must render <WorkStatusMark /> once loaded");
    assert.equal(drawerMark!.getAttribute("data-work-status"), "review");
    assert.equal(drawerMark!.getAttribute("data-work-glyph"), "eye");
    assert.ok(
      container
        .querySelector('[data-testid="work-stage-drawer"]')!
        .textContent.includes("待确认"),
    );

    // 3. ThreadHeader work-bind popover renders <WorkStatusMark /> and canonical WORK_STATUS_LABEL
    const shapingWork = {
      ...focusWork,
      id: "wrk_bind_shaping" as WorkId,
      title: "构想事项",
      status: "shaping" as const,
    };
    const blockedWork = {
      ...focusWork,
      id: "wrk_bind_blocked" as WorkId,
      title: "阻塞事项",
      status: "blocked" as const,
    };
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: testBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(ThreadHeader, {
              session: snap.sessions[0]!,
              hosts: snap.hosts,
              sidebarOpen: true,
              density: "comfortable",
              onChangeDensity: () => {},
              onRenameSession: async () => {},
              onArchiveToggle: async () => {},
              onExportMarkdown: () => {},
              onOpenDiff: () => {},
              onOpenSettings: () => {},
              availableWorks: [shapingWork, blockedWork, knownUpstream, focusWork],
              onBindToWork: () => {},
            }),
          ),
        ),
      );
    });
    await act(async () => {
      container.querySelector('[data-testid="thread-work-bind-trigger"]')!.click();
    });
    const pop = container.querySelector('[data-testid="thread-work-bind-popover"]')!;
    assert.ok(pop);
    const blockedOpt = pop.querySelector(
      '[data-testid="thread-work-bind-option-wrk_bind_blocked"]',
    )!;
    assert.ok(blockedOpt.textContent.includes("阻塞"));
    assert.equal(
      blockedOpt.querySelector(".work-status-mark")?.getAttribute("data-work-glyph"),
      "alert-circle",
    );
    const shapingOpt = pop.querySelector(
      '[data-testid="thread-work-bind-option-wrk_bind_shaping"]',
    )!;
    assert.ok(shapingOpt.textContent.includes("构想"));
    assert.equal(
      shapingOpt.querySelector(".work-status-mark")?.getAttribute("data-work-glyph"),
      "dashed-circle",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Sidebar delayed mount/unmount path-first matching, custom workspace display names, anti-vanish fallback, and electron-work-actions hot-patching", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const bridge = createMockBridge("normal");
  const baseSnap = buildFixtureSnapshot("normal");
  const localWorkState = baseSnap.workByNode!.local!;
  const templateWork = localWorkState.works![0]!;
  const templateCard = localWorkState.cardsByWorkId![templateWork.id]!;

  // 1. Pure unit assertions for resolveSidebarWorkspaceKeyForWork
  const targetWork: WorkRecordDto = {
    ...templateWork,
    id: "wrk_sidebar_mount_sync" as WorkId,
    title: "延迟绑定归位卡片",
    status: "shaping",
    projectKey: null,
    workspaceMountId: null,
    traits: {},
  };
  const candidates = [
    {
      hostId: "local",
      project: "Metis Studio",
      cwd: "/repo/metis",
      worktreePaths: ["/home/duskgrow/.metis/worktrees/metis/wt-abc"],
    },
  ];
  assert.equal(
    resolveSidebarWorkspaceKeyForWork({
      hostId: "local",
      work: targetWork,
      mountCwd: null,
      candidates,
    }),
    null,
    "unbound work resolves to null -> 未绑定目录",
  );
  assert.equal(
    resolveSidebarWorkspaceKeyForWork({
      hostId: "local",
      work: { ...targetWork, projectKey: "metis" },
      mountCwd: "/repo/metis",
      candidates,
    }),
    "local::metis studio",
    "path-first matching resolves custom display name even when projectKey is folder basename",
  );
  assert.equal(
    resolveSidebarWorkspaceKeyForWork({
      hostId: "local",
      work: targetWork,
      mountCwd: "/home/duskgrow/.metis/worktrees/metis/wt-abc",
      candidates,
    }),
    "local::metis studio",
    "worktree path matches owning repository workspace bucket",
  );
  assert.equal(
    resolveSidebarWorkspaceKeyForWork({
      hostId: "local",
      work: { ...targetWork, projectKey: "unregistered-app" },
      mountCwd: "/repo/unregistered-app",
      candidates,
    }),
    null,
    "unregistered directory falls back to null so work stays visible in 未绑定目录 instead of vanishing",
  );

  // 2. Real Sidebar DOM transitions: unbound -> custom workspace -> unmounted -> unregistered fallback
  const buildSnapshot = (
    work: WorkRecordDto,
    mountRootPath: string | null,
  ): DesktopSnapshot => ({
    ...baseSnap,
    hosts: baseSnap.hosts.map((h) =>
      h.id === "local"
        ? {
            ...h,
            projects: ["Metis Studio"],
            workspaceEntries: [
              {
                id: "ws-custom-studio",
                project: "Metis Studio",
                cwd: "/repo/metis",
                isGitRepo: true,
              },
            ],
          }
        : h,
    ),
    workByNode: {
      ...baseSnap.workByNode,
      local: {
        ...localWorkState,
        works: [work],
        bridge: {
          ...localWorkState.bridge!,
          connectedClusters: [],
          standaloneWorks: [
            {
              work,
              card: templateCard,
              mount: mountRootPath
                ? {
                    id: work.workspaceMountId ?? "mnt_sidebar_1",
                    driver: "git",
                    rootPath: mountRootPath,
                    config: {},
                    createdAt: "2026-12-28T07:00:00.000Z",
                  }
                : null,
              workspaceLabel: work.projectKey,
              workspaces: work.projectKey ? [work.projectKey] : [],
              subtaskProgress: { done: 0, total: 0 },
              boundSessions: [],
              activeSubagents: [],
            },
          ],
          sessionBindings: {},
        },
      },
    },
  });

  const createdWorkSessions: Array<{
    workId: string;
    cwd: string | null | undefined;
    hostId: string | undefined;
  }> = [];

  const renderSidebarWith = async (
    snap: DesktopSnapshot,
    selectedId: WorkId | null = targetWork.id,
  ) => {
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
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
            React.createElement(Sidebar, {
              snapshot: snap,
              canvasMode: "work_item",
              selectedWorkId: selectedId,
              defaultGroupBy: "project",
              onSelectTab: () => {},
              onSelectWorkId: () => {},
              onSelectSession: () => {},
              onCreateSession: () => {},
              onCreateWorkSession: (w, cwd, hostId) => {
                createdWorkSessions.push({ workId: w.id, cwd, hostId });
              },
              onOpenSettings: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
    });
  };

  try {
    // State A: Unbound -> rendered inside sidebar-unmounted-works-group
    await renderSidebarWith(buildSnapshot(targetWork, null));
    const unmountedGroupA = container.querySelector(
      '[data-testid="sidebar-unmounted-works-group"]',
    );
    assert.ok(unmountedGroupA, "expected 未绑定目录 group for unbound work");
    assert.ok(
      unmountedGroupA!.querySelector(
        `[data-testid="sidebar-work-row-${targetWork.id}"]`,
      ),
      "unbound work must appear inside 未绑定目录 group",
    );

    // State B: Mounted onto /repo/metis (whose Sidebar display name is "Metis Studio", even with projectKey="metis")
    const mountedWork: WorkRecordDto = {
      ...targetWork,
      workspaceMountId: "mnt_sidebar_1",
      projectKey: "metis",
    };
    await renderSidebarWith(buildSnapshot(mountedWork, "/repo/metis"));
    assert.equal(
      container.querySelector('[data-testid="sidebar-unmounted-works-group"]'),
      null,
      "未绑定目录 group must disappear once its only work moves into Metis Studio",
    );
    const movedRow = container.querySelector(
      `[data-testid="sidebar-work-row-${targetWork.id}"]`,
    );
    assert.ok(
      movedRow,
      "mounted work must immediately render inside its matched workspace group",
    );
    const parentGroupText =
      movedRow!.closest(".ws-tree-group")?.textContent ?? "";
    assert.ok(
      parentGroupText.includes("Metis Studio"),
      `expected work row to live under Metis Studio group, got: ${parentGroupText}`,
    );

    // State C: Unmounted -> symmetrically returns to 未绑定目录
    await renderSidebarWith(buildSnapshot(targetWork, null));
    const unmountedGroupC = container.querySelector(
      '[data-testid="sidebar-unmounted-works-group"]',
    );
    assert.ok(
      unmountedGroupC?.querySelector(
        `[data-testid="sidebar-work-row-${targetWork.id}"]`,
      ),
      "unmounted work must symmetrically return to 未绑定目录",
    );

    // State D: Mounted onto unregistered path (e.g. createWorkspace failed) -> anti-vanish fallback in 未绑定目录!
    const unregisteredWork: WorkRecordDto = {
      ...targetWork,
      workspaceMountId: "mnt_sidebar_unreg",
      projectKey: "unregistered-dir",
    };
    await renderSidebarWith(
      buildSnapshot(unregisteredWork, "/repo/unregistered-dir"),
    );
    const unmountedGroupD = container.querySelector(
      '[data-testid="sidebar-unmounted-works-group"]',
    );
    assert.ok(
      unmountedGroupD?.querySelector(
        `[data-testid="sidebar-work-row-${targetWork.id}"]`,
      ),
      "work mounted on an unregistered path MUST stay visible in 未绑定目录 instead of vanishing",
    );

    // State E (Review rework F2): Done work mounted on an unregistered path falls back into
    // 未绑定目录 -> 已完成, and clicking its '+' button MUST forward mountCwd (not null)!
    const doneUnregisteredWork: WorkRecordDto = {
      ...unregisteredWork,
      status: "done",
    };
    await renderSidebarWith(
      buildSnapshot(doneUnregisteredWork, "/repo/unregistered-dir"),
      null,
    );
    const unmountedGroupToggle = container.querySelector(
      '[data-testid="sidebar-unmounted-works-toggle"]',
    ) as HTMLButtonElement | null;
    assert.ok(
      unmountedGroupToggle,
      "expected 未绑定目录 group toggle for done fallback work",
    );
    if (unmountedGroupToggle!.getAttribute("aria-expanded") !== "true") {
      await act(async () => {
        unmountedGroupToggle!.click();
        await Promise.resolve();
      });
    }
    const doneUnmountedToggle = container.querySelector(
      '[data-testid="sidebar-done-works-toggle-unmounted"]',
    ) as HTMLButtonElement | null;
    assert.ok(
      doneUnmountedToggle,
      "expected 已完成 disclosure toggle under 未绑定目录 for done fallback work",
    );
    if (doneUnmountedToggle!.getAttribute("aria-expanded") !== "true") {
      await act(async () => {
        doneUnmountedToggle!.click();
        await Promise.resolve();
      });
    }
    const doneAddSessionBtn = container.querySelector(
      `[data-testid="sidebar-done-works-list-unmounted"] [data-testid="sidebar-work-add-session-${targetWork.id}"]`,
    ) as HTMLButtonElement | null;
    assert.ok(
      doneAddSessionBtn,
      "expected '+' new-session button inside 未绑定目录 -> 已完成 row",
    );
    await act(async () => {
      doneAddSessionBtn!.click();
      await Promise.resolve();
    });
    assert.equal(createdWorkSessions.length, 1);
    assert.equal(createdWorkSessions[0]!.workId, targetWork.id);
    assert.equal(
      createdWorkSessions[0]!.cwd,
      "/repo/unregistered-dir",
      "doneUnmounted row must pass entry.mountCwd to onCreateWorkSession instead of null",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }

  // 3. electron-work-actions mountWorkWorkspace hot-patches both works[] and bridge nodes immediately
  const hotState = buildSnapshot(targetWork, null);
  let emits = 0;
  const fakeApi: ElectronDesktopApi = {
    work: {
      async mount(req) {
        if (req.op === "unmount") {
          return {
            ok: true,
            data: {
              ok: true,
              op: "unmount",
              work: {
                ...targetWork,
                workspaceMountId: null,
                projectKey: null,
                revision: 3,
              },
              mount: null,
              previousMountId: "mnt_hot",
            },
          };
        }
        return {
          ok: true,
          data: {
            ok: true,
            op: "mount",
            work: {
              ...targetWork,
              workspaceMountId: "mnt_hot",
              projectKey: req.projectKey ?? "metis",
              revision: 2,
            },
            mount: {
              id: "mnt_hot",
              driver: "git",
              rootPath: req.rootPath ?? "/repo/metis",
              config: {},
              createdAt: "2026-12-28T07:00:00.000Z",
            },
          },
        };
      },
    },
  };
  const actions = createElectronWorkActions(fakeApi, hotState, () => {
    emits += 1;
  });
  const mRes = await actions.mountWorkWorkspace!("local", {
    workId: targetWork.id,
    op: "mount",
    driver: "git",
    rootPath: "/repo/metis",
    projectKey: "Metis Studio",
  });
  assert.equal(mRes.ok, true);
  assert.equal(hotState.workByNode?.local?.works?.[0]?.projectKey, "Metis Studio");
  assert.equal(
    hotState.workByNode?.local?.bridge?.standaloneWorks?.[0]?.work.projectKey,
    "Metis Studio",
  );
  assert.equal(
    hotState.workByNode?.local?.bridge?.standaloneWorks?.[0]?.mount?.rootPath,
    "/repo/metis",
  );
  assert.ok(emits >= 1);

  const uRes = await actions.mountWorkWorkspace!("local", {
    workId: targetWork.id,
    op: "unmount",
  });
  assert.equal(uRes.ok, true);
  assert.equal(hotState.workByNode?.local?.works?.[0]?.projectKey, null);
  assert.equal(
    hotState.workByNode?.local?.bridge?.standaloneWorks?.[0]?.work.projectKey,
    null,
  );
  assert.equal(
    hotState.workByNode?.local?.bridge?.standaloneWorks?.[0]?.mount,
    null,
  );
  assert.deepEqual(
    hotState.workByNode?.local?.bridge?.standaloneWorks?.[0]?.workspaces,
    [],
  );

  // 4. host-subscription-supervisor hotPatchBridgeWorks 0ms patches mount/unmount stream hints
  const { hotPatchBridgeWorks } = await import(
    "../renderer/bridge/host-subscription-supervisor.ts"
  );
  const initialBridge = buildSnapshot(targetWork, null).workByNode!.local!.bridge!;
  const mountedStreamWork: WorkRecordDto = {
    ...targetWork,
    workspaceMountId: "mnt_stream_1",
    projectKey: "Metis Studio",
    revision: 4,
  };
  const patchedMounted = hotPatchBridgeWorks(
    initialBridge,
    new Map([[targetWork.id, mountedStreamWork]]),
    new Map(),
    new Map([
      [
        targetWork.id,
        { op: "mount", mountId: "mnt_stream_1", rootPath: "/repo/metis" },
      ],
    ]),
  );
  assert.equal(
    patchedMounted.standaloneWorks[0]?.work.projectKey,
    "Metis Studio",
  );
  assert.equal(
    patchedMounted.standaloneWorks[0]?.mount?.rootPath,
    "/repo/metis",
  );
  assert.equal(
    patchedMounted.standaloneWorks[0]?.workspaceLabel,
    "Metis Studio",
  );
  assert.ok(
    patchedMounted.standaloneWorks[0]?.workspaces.includes("Metis Studio"),
  );

  const unmountedStreamWork: WorkRecordDto = {
    ...mountedStreamWork,
    workspaceMountId: null,
    projectKey: null,
    revision: 5,
  };
  const patchedUnmounted = hotPatchBridgeWorks(
    patchedMounted,
    new Map([[targetWork.id, unmountedStreamWork]]),
    new Map(),
    new Map([[targetWork.id, { op: "unmount" }]]),
  );
  assert.equal(patchedUnmounted.standaloneWorks[0]?.work.projectKey, null);
  assert.equal(patchedUnmounted.standaloneWorks[0]?.mount, null);
  assert.equal(patchedUnmounted.standaloneWorks[0]?.workspaceLabel, null);
  assert.deepEqual(patchedUnmounted.standaloneWorks[0]?.workspaces, []);
});

test("m1 regression: App L3 right-dock WorkStageDrawer surfaces HTTP 409 action error toast instead of silently swallowing failure", async () => {
  const { win, restore } = installWorkMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const baseBridge = createMockBridge("normal");
  const initialSnap = await baseBridge.getSnapshot();
  const localHost = initialSnap.hosts.find((h) => h.id === "local") ?? initialSnap.hosts[0]!;
  await baseBridge.loadWorkDigest?.(localHost.id);
  await baseBridge.loadWorkBridge?.(localHost.id);
  const snap = await baseBridge.getSnapshot();
  const targetSession =
    snap.sessions.find((s) => s.hostId === localHost.id) ?? snap.sessions[0]!;
  assert.ok(targetSession, "Fixture must include a local session");

  const awaitingWorkId = "wrk_m1_dock_toast_409" as WorkId;
  const awaitingWork: WorkRecordDto = {
    id: awaitingWorkId,
    title: "L3 侧边抽屉提交失败提示验证",
    summary: "验证 409 非摩擦错误弹出 toast",
    livingSpec: "spec",
    status: "review",
    autonomy: "observe",
    prototypeMode: false,
    projectKey: "metis",
    revision: 3,
    createdAt: "2026-12-28T12:00:00Z",
    updatedAt: "2026-12-28T12:05:00Z",
    acceptance: [],
    anchors: [],
    expectedOutputs: [],
    traits: {
      awaitingLanding: {
        mode: "in_place_commit",
        reason: "unattributed_shared_dirty",
        candidatePaths: ["src/clean-a.ts"],
        preselectedPaths: ["src/clean-a.ts"],
        disputedFiles: [],
        overlappingPaths: [],
        suggestedCommitMessage: "feat(work): land clean-a",
        updatedAt: "2026-12-28T12:05:00Z",
      },
    },
    sessionIds: [targetSession.id],
    workspaceMountId: "mnt_1",
  } as unknown as WorkRecordDto;

  const awaitingCard = {
    workId: awaitingWorkId,
    kind: "review",
    title: awaitingWork.title,
    summary: awaitingWork.summary,
    status: "review",
    priorityScore: 100,
    l1: {
      headline: awaitingWork.title,
      whyNow: "等待确认提交本地改动",
      risk: "medium",
      intentionalFriction: false,
      actions: [],
    },
  } as unknown as WorkCardDto;

  const existingWorkState = snap.workByNode?.[localHost.id];
  const existingDigest = existingWorkState?.digest;
  const existingBridge = existingWorkState?.bridge;
  const workState = {
    ...(existingWorkState ?? {}),
    status: "ready" as const,
    error: null,
    works: [awaitingWork],
    cards: [awaitingCard],
    graph: {
      ...(existingWorkState?.graph ?? {}),
      works: [awaitingWork],
      edges: [],
      readyFrontier: [],
    },
    digest: {
      ...(existingDigest ?? {
        hostId: localHost.id,
        generatedAt: "2026-12-28T12:05:00Z",
        totalActive: 1,
        conflictCards: [],
        blockedCards: [],
        reviewCards: [],
        attentionCards: [],
        activeWorks: [],
        readyWorks: [],
        shapingWorks: [],
        doneWorks: [],
      }),
      totalActive: 1,
      cards: [awaitingCard],
      reviewCards: [awaitingCard],
      conflictCards: [],
      blockedCards: [],
      attentionCards: [],
      works: [awaitingWork],
    },
    ...(existingBridge
      ? {
          bridge: {
            ...existingBridge,
            works: [awaitingWork],
            sessionBindings: {
              [targetSession.id]: awaitingWorkId,
            },
            sessions: (existingBridge.sessions ?? []).map((s) =>
              s.id === targetSession.id ? { ...s, workId: awaitingWorkId } : s,
            ),
          },
        }
      : {}),
  };
  snap.sessions = snap.sessions.map((s) =>
    s.id === targetSession.id ? { ...s, workId: awaitingWorkId } : s,
  );
  snap.activeSessionId = targetSession.id;
  snap.activeHostId = localHost.id;
  snap.workByNode = {
    ...(snap.workByNode ?? {}),
    [localHost.id]: workState as never,
  };

  let performActionCalls = 0;
  const failingBridge: RendererBridge = {
    ...baseBridge,
    async getSnapshot() {
      return snap;
    },
    async loadWorkBridge() {
      return { ok: true } as never;
    },
    async loadWorkDigest() {
      return { ok: true } as never;
    },
    async getWorkDetail(_nodeId, workId) {
      if (workId !== awaitingWorkId) {
        return { ok: false, error: "not found" } as never;
      }
      return {
        ok: true,
        work: awaitingWork,
        card: awaitingCard,
        artifacts: [],
        runs: [],
        edges: [],
        leases: [
          {
            id: "lease_m1_dock" as never,
            workId: awaitingWorkId,
            mountId: "mnt_1" as never,
            isolationKind: "none",
            access: "read_write",
            status: "active",
            checkoutPath: "/tmp/repo",
            createdAt: "2026-12-28T12:00:00Z",
            updatedAt: "2026-12-28T12:00:00Z",
          } as never,
        ],
        children: [],
        events: [],
      } as never;
    },
    async performWorkAction() {
      performActionCalls += 1;
      return {
        ok: false,
        code: "IN_PLACE_COMMIT_EMPTY",
        error: "未选择任何待提交文件，无法原地提交",
      };
    },
  };

  try {
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          {
            value: {
              bridge: failingBridge,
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

    // Expand collapsed workspace/work tree nodes so the bound session row is visible in Sidebar
    for (let pass = 0; pass < 3; pass += 1) {
      const chevrons = container.querySelectorAll("button.ws-tree-chevron");
      let clicked = false;
      for (const chevron of chevrons) {
        if ((chevron.getAttribute("aria-label") ?? "").startsWith("展开 ")) {
          clicked = true;
          await act(async () => {
            (chevron as HTMLElement).click();
          });
        }
      }
      if (!clicked) break;
    }

    // Switch from startup WorkLedgerView into the linked session
    const sessionRow =
      container.querySelector(`[data-session-id="${targetSession.id}"]`) ??
      container.querySelector(".session-row");
    assert.ok(sessionRow, "Expected a sidebar session row to enter L3 thread canvas");
    await act(async () => {
      (sessionRow as HTMLElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Open the L3 right-dock WorkStageDrawer
    const signalChip = container.querySelector('[data-testid="thread-work-signal-chip"]');
    assert.ok(signalChip, "Expected thread-work-signal-chip to open L3 right-dock WorkStageDrawer");
    await act(async () => {
      (signalChip as HTMLElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Click '确认提交并完成' inside the right-dock WorkStageDrawer banner
    const commitBtn = container.querySelector('[data-testid="work-inplace-confirm-commit-btn"]');
    assert.ok(commitBtn, "Expected work-inplace-confirm-commit-btn inside L3 right-dock WorkStageDrawer");
    await act(async () => {
      (commitBtn as HTMLElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.equal(performActionCalls, 1, "Clicking right-dock commit button must call bridge.performWorkAction");
    const toast = win.document.body.querySelector('[data-testid="worktree-remove-notice"]');
    assert.ok(
      toast,
      "App must render a visible warn toast when handleThreadDockWorkAction receives a non-friction 409 error",
    );
    assert.ok(
      toast!.textContent?.includes("未选择任何待提交文件，无法原地提交"),
      `Expected toast to surface exact 409 error message, got: ${toast?.textContent}`,
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});
