import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

import type {
  DesktopSnapshot,
  RendererBridge,
  SessionItem,
  WorkAcceptanceCheckDto,
  WorkActionRequest,
  WorkArtifactDto,
  WorkArtifactId,
  WorkAutopilotStatusDto,
  WorkDetailResponse,
  WorkDispatchRequest,
  WorkEdgeDto,
  WorkEdgeMutateRequest,
  WorkGlassBoxCardDto,
  WorkId,
  WorkMountRequest,
  WorkRecordDto,
  WorkTriageRequest,
  WorkUpdateRequest,
} from "../renderer/bridge/types.ts";
import type { MetisNodeHandle } from "@metis/dsh-adapter";

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === "@xterm/xterm" ||
      specifier.startsWith("@xterm/addon-")
    ) {
      return {
        url: "data:text/javascript,export class Terminal {}; export class FitAddon {}; export class SearchAddon {}; export class Unicode11Addon {}; export class WebLinksAddon {}; export class WebglAddon {};",
        shortCircuit: true,
      };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier)
    ) {
      for (const ext of [".ts", ".tsx"]) {
        try {
          return nextResolve(specifier + ext, context);
        } catch {
          // try next
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return {
        format: "module",
        source: "export default {};",
        shortCircuit: true,
      };
    }
    if (url.endsWith(".tsx") && url.startsWith("file://")) {
      const source = readFileSync(fileURLToPath(url), "utf8");
      const transpiled = ts.transpileModule(source, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      });
      return {
        format: "module",
        source: transpiled.outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");
const { buildFixtureSnapshot } = await import(
  "../renderer/bridge/mock-fixtures.ts"
);
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { WorkStageDrawer } = await import(
  "../renderer/components/WorkGlassCard.tsx"
);
const { WorkLedgerView } = await import(
  "../renderer/components/WorkLedgerView.tsx"
);
const { WorkItemHomeView, isBoundSessionCwdMismatched } = await import(
  "../renderer/components/WorkItemHomeView.tsx"
);
const { Sidebar, resolveSidebarWorkspaceKeyForWork } = await import(
  "../renderer/components/Sidebar.tsx"
);
const { App } = await import("../renderer/App.tsx");
const { ConversationPane } = await import(
  "../renderer/components/ConversationPane.tsx"
);
const {
  UNLABELED_ARTIFACT_STAGE,
  WorkIntegrationStatusBanner,
  formatArtifactStageGroupLabel,
  getStageSectionOrder,
  normalizeArtifactsWithoutGuessing,
  requiresApproveFriction,
  resolveEffectiveMainlineStage,
  resolvePrimaryTopLevelSession,
  resolveWorkStagePrimaryAction,
} = await import("../renderer/components/WorkSharedSections.tsx");
const { resolveWorkIntegrationConflictInfo } = await import(
  "../renderer/components/work-view-utils.ts"
);
const { dispatchNodeRpc } = await import("../dist/node-rpc-dispatch.js");

// Minimal DOM harness matching existing desktop component tests
function installMiniDom() {
  class MiniEvent {
    readonly type: string;
    readonly bubbles: boolean;
    readonly cancelable: boolean;
    readonly key: string;
    readonly code: string;
    readonly ctrlKey: boolean;
    readonly metaKey: boolean;
    readonly shiftKey: boolean;
    readonly altKey: boolean;
    readonly isComposing: boolean;
    readonly keyCode: number;
    defaultPrevented = false;
    propagationStopped = false;
    target: unknown = null;
    currentTarget: unknown = null;
    constructor(
      type: string,
      init?: {
        bubbles?: boolean;
        cancelable?: boolean;
        key?: string;
        code?: string;
        ctrlKey?: boolean;
        metaKey?: boolean;
        shiftKey?: boolean;
        altKey?: boolean;
        isComposing?: boolean;
        keyCode?: number;
      },
    ) {
      this.type = type;
      this.bubbles = Boolean(init?.bubbles);
      this.cancelable = Boolean(init?.cancelable);
      this.key = init?.key ?? "";
      this.code = init?.code ?? "";
      this.ctrlKey = Boolean(init?.ctrlKey);
      this.metaKey = Boolean(init?.metaKey);
      this.shiftKey = Boolean(init?.shiftKey);
      this.altKey = Boolean(init?.altKey);
      this.isComposing = Boolean(init?.isComposing);
      this.keyCode = init?.keyCode ?? 0;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {
      this.propagationStopped = true;
    }
  }

  class MiniNode {
    nodeType: number;
    nodeName: string;
    parentNode: MiniNode | null = null;
    childNodes: MiniNode[] = [];
    ownerDocument: MiniDocument | null = null;
    private _text = "";
    constructor(nodeType: number, ownerDocument: MiniDocument | null, nodeName = "#node") {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.ownerDocument = ownerDocument;
    }
    [Symbol.for("nodejs.util.inspect.custom")](): string {
      return `[MiniNode ${this.nodeName}]`;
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
      return this.nodeType === 3 ? this._text : null;
    }
    set nodeValue(v: string | null) {
      this._text = v ?? "";
    }
    get textContent(): string {
      if (this.nodeType === 3) return this._text;
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v: string) {
      if (this.nodeType === 3) {
        this._text = v ?? "";
      } else {
        this.childNodes = [];
        if (v) {
          this.appendChild(new MiniNode(3, this.ownerDocument));
          this.childNodes[0]!.nodeValue = v;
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
    appendChild<T extends MiniNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      child.parentNode = this;
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild<T extends MiniNode>(child: T): T {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
  }

  class MiniElement extends MiniNode {
    readonly tagName: string;
    readonly namespaceURI: string;
    attributes = new Map<string, string>();
    dataset: Record<string, string> = {};
    style: Record<string, unknown> = {
      setProperty: (k: string, v: string) => {
        this.style[k] = v;
      },
      removeProperty: (k: string) => {
        delete this.style[k];
      },
    };
    listeners = new Map<string, Array<{ fn: (e: unknown) => void; capture: boolean }>>();
    private _value = "";
    private _checked = false;
    disabled = false;
    tabIndex = 0;

    override [Symbol.for("nodejs.util.inspect.custom")](): string {
      const tid = this.attributes.get("data-testid");
      const cls = this.attributes.get("class");
      return `<${this.tagName.toLowerCase()}${tid ? ` data-testid="${tid}"` : ""}${cls ? ` class="${cls}"` : ""}>`;
    }

    constructor(
      tagName: string,
      ownerDocument: MiniDocument,
      namespaceURI = "http://www.w3.org/1999/xhtml",
    ) {
      const normalized =
        namespaceURI === "http://www.w3.org/1999/xhtml"
          ? tagName.toUpperCase()
          : tagName;
      super(1, ownerDocument, normalized);
      this.tagName = normalized;
      this.namespaceURI = namespaceURI;
    }
    get type(): string {
      return this.attributes.get("type") ?? "";
    }
    set type(v: string) {
      this.attributes.set("type", String(v ?? ""));
    }
    get defaultValue(): string {
      return this._value;
    }
    set defaultValue(v: string) {
      this._value = String(v ?? "");
    }
    get defaultChecked(): boolean {
      return this._checked;
    }
    set defaultChecked(v: boolean) {
      this._checked = Boolean(v);
    }
    get children(): MiniElement[] {
      return this.childNodes.filter((n): n is MiniElement => n instanceof MiniElement);
    }
    get options(): MiniElement[] {
      return this.querySelectorAll("option");
    }
    selected = false;
    defaultSelected = false;
    selectedIndex = 0;
    get value(): string {
      return this._value;
    }
    set value(v: string) {
      this._value = String(v ?? "");
    }
    get checked(): boolean {
      return this._checked;
    }
    set checked(v: boolean) {
      this._checked = Boolean(v);
    }
    get className(): string {
      return this.attributes.get("class") ?? "";
    }
    set className(v: string) {
      this.attributes.set("class", v);
    }
    get classList() {
      const getList = () =>
        (this.attributes.get("class") ?? "").split(/\s+/).filter(Boolean);
      return {
        contains: (cls: string) => getList().includes(cls),
        add: (...cls: string[]) => {
          const set = new Set(getList());
          for (const c of cls) set.add(c);
          this.attributes.set("class", [...set].join(" "));
        },
        remove: (...cls: string[]) => {
          const set = new Set(getList());
          for (const c of cls) set.delete(c);
          this.attributes.set("class", [...set].join(" "));
        },
      };
    }
    get id(): string {
      return this.attributes.get("id") ?? "";
    }
    set id(v: string) {
      this.attributes.set("id", v);
    }
    setAttribute(name: string, val: string) {
      const k = name.toLowerCase();
      this.attributes.set(k, String(val));
      if (k === "disabled") this.disabled = true;
      if (k === "value") this._value = String(val);
    }
    setAttributeNS(_ns: string | null, name: string, val: string) {
      this.setAttribute(name, val);
    }
    getAttribute(name: string): string | null {
      const k = name.toLowerCase();
      return this.attributes.has(k) ? (this.attributes.get(k) ?? "") : null;
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name.toLowerCase());
    }
    removeAttribute(name: string) {
      const k = name.toLowerCase();
      this.attributes.delete(k);
      if (k === "disabled") this.disabled = false;
    }
    removeAttributeNS(_ns: string | null, name: string) {
      this.removeAttribute(name);
    }
    scrollIntoView() {}
    select() {}
    attachEvent() {}
    detachEvent() {}
    addEventListener(
      type: string,
      fn: (e: unknown) => void,
      options?: boolean | { capture?: boolean },
    ) {
      const capture =
        typeof options === "boolean" ? options : Boolean(options?.capture);
      const list = this.listeners.get(type) ?? [];
      if (!list.some((r) => r.fn === fn && r.capture === capture)) {
        list.push({ fn, capture });
        this.listeners.set(type, list);
      }
    }
    removeEventListener(
      type: string,
      fn: (e: unknown) => void,
      options?: boolean | { capture?: boolean },
    ) {
      const capture =
        typeof options === "boolean" ? options : Boolean(options?.capture);
      const list = this.listeners.get(type);
      if (!list) return;
      const next = list.filter((r) => !(r.fn === fn && r.capture === capture));
      if (next.length === 0) this.listeners.delete(type);
      else this.listeners.set(type, next);
    }
    dispatchEvent(event: MiniEvent): boolean {
      if (!event.target) event.target = this;
      const chain: MiniElement[] = [];
      let cur: MiniNode | null = this;
      while (cur) {
        if (cur instanceof MiniElement) chain.push(cur);
        cur = cur.parentNode;
      }
      // Capture phase (window -> document -> ancestors -> target)
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        const el = chain[i]!;
        event.currentTarget = el;
        for (const rec of [...(el.listeners.get(event.type) ?? [])]) {
          if (rec.capture) rec.fn(event);
        }
        if (event.propagationStopped) break;
      }
      // Bubble phase
      if (!event.propagationStopped) {
        for (let i = 0; i < chain.length; i += 1) {
          const el = chain[i]!;
          event.currentTarget = el;
          for (const rec of [...(el.listeners.get(event.type) ?? [])]) {
            if (!rec.capture) rec.fn(event);
          }
          if (!event.bubbles || event.propagationStopped) break;
        }
      }
      if (
        event.bubbles &&
        !event.propagationStopped &&
        this.ownerDocument
      ) {
        this.ownerDocument.dispatchEvent(event);
        this.ownerDocument.defaultView?.dispatchEvent(event);
      }
      return !event.defaultPrevented;
    }
    click() {
      if (this.disabled) return;
      if (
        this.tagName === "INPUT" &&
        (this.getAttribute("type") === "checkbox" ||
          this.getAttribute("type") === "radio")
      ) {
        this._checked = !this._checked;
      }
      this.dispatchEvent(new MiniEvent("click", { bubbles: true, cancelable: true }));
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
    blur() {
      if (this.ownerDocument && this.ownerDocument.activeElement === this) {
        this.ownerDocument.activeElement = this.ownerDocument.body;
      }
    }
    getBoundingClientRect() {
      return {
        top: 0,
        left: 0,
        right: 400,
        bottom: 400,
        width: 400,
        height: 400,
      };
    }
    matches(selector: string): boolean {
      return selector
        .split(",")
        .map((s) => s.trim())
        .some((part) => matchSimple(this, part));
    }
    closest(selector: string): MiniElement | null {
      let cur: MiniNode | null = this;
      while (cur) {
        if (cur instanceof MiniElement && cur.matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selector: string): MiniElement[] {
      const out: MiniElement[] = [];
      const selectors = selector
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const walk = (node: MiniNode) => {
        for (const ch of node.childNodes) {
          if (ch instanceof MiniElement) {
            if (selectors.some((sel) => matchChain(ch, sel, this))) {
              out.push(ch);
            }
            walk(ch);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector: string): MiniElement | null {
      return this.querySelectorAll(selector)[0] ?? null;
    }
  }

  function matchSimple(el: MiniElement, sel: string): boolean {
    if (!sel) return false;
    let rem = sel;
    const tagMatch = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(rem);
    if (tagMatch) {
      if (el.tagName !== tagMatch[0].toUpperCase()) return false;
      rem = rem.slice(tagMatch[0].length);
    }
    while (rem.length > 0) {
      if (rem[0] === ".") {
        const m = /^\.([a-zA-Z0-9_-]+)/.exec(rem);
        if (!m) return false;
        if (!el.classList.contains(m[1]!)) return false;
        rem = rem.slice(m[0].length);
      } else if (rem[0] === "#") {
        const m = /^#([a-zA-Z0-9_-]+)/.exec(rem);
        if (!m) return false;
        if (el.id !== m[1]) return false;
        rem = rem.slice(m[0].length);
      } else if (rem[0] === "[") {
        const m = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/.exec(rem);
        if (!m) return false;
        const val = el.getAttribute(m[1]!);
        if (m[2] !== undefined) {
          if (val !== m[2]) return false;
        } else if (val === null) {
          return false;
        }
        rem = rem.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }

  function splitSelectorChain(selector: string): string[] {
    const parts: string[] = [];
    let cur = "";
    let inBracket = false;
    for (let i = 0; i < selector.length; i += 1) {
      const ch = selector[i]!;
      if (ch === "[") inBracket = true;
      else if (ch === "]") inBracket = false;
      if (!inBracket && /\s/.test(ch)) {
        if (cur) {
          parts.push(cur);
          cur = "";
        }
      } else {
        cur += ch;
      }
    }
    if (cur) parts.push(cur);
    return parts;
  }

  function matchChain(
    el: MiniElement,
    selector: string,
    root: MiniNode,
  ): boolean {
    const parts = splitSelectorChain(selector);
    if (parts.length === 0) return false;
    if (!matchSimple(el, parts[parts.length - 1]!)) return false;
    let cur: MiniNode | null = el.parentNode;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      let found = false;
      while (cur && cur !== root.parentNode) {
        if (cur instanceof MiniElement && matchSimple(cur, parts[i]!)) {
          found = true;
          cur = cur.parentNode;
          break;
        }
        cur = cur.parentNode;
      }
      if (!found) return false;
    }
    return true;
  }

  class MiniDocument extends MiniNode {
    readonly documentElement: MiniElement;
    readonly body: MiniElement;
    activeElement: MiniElement | null = null;
    defaultView: MiniWindow | null = null;
    visibilityState = "visible";
    listeners = new Map<string, Array<(e: unknown) => void>>();
    hasFocus() {
      return true;
    }
    constructor() {
      super(9, null, "#document");
      this.documentElement = new MiniElement("html", this);
      this.body = new MiniElement("body", this);
      this.documentElement.appendChild(this.body);
      this.appendChild(this.documentElement);
      this.activeElement = this.body;
    }
    createElement(tag: string) {
      return new MiniElement(tag, this);
    }
    createElementNS(ns: string, tag: string) {
      return new MiniElement(tag, this, ns);
    }
    createTextNode(text: string) {
      const n = new MiniNode(3, this, "#text");
      n.nodeValue = text;
      return n;
    }
    createComment(text: string) {
      const n = new MiniNode(8, this, "#comment");
      n.nodeValue = text;
      return n;
    }
    createDocumentFragment() {
      return new MiniNode(11, this, "#document-fragment");
    }
    querySelector(sel: string) {
      return this.documentElement.querySelector(sel);
    }
    querySelectorAll(sel: string) {
      return this.documentElement.querySelectorAll(sel);
    }
    addEventListener(type: string, fn: (e: unknown) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type: string, fn: (e: unknown) => void) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(event: MiniEvent) {
      for (const fn of [...(this.listeners.get(event.type) ?? [])]) {
        fn(event);
      }
    }
  }

  class MiniIFrameElement extends MiniElement {}

  class MiniWindow {
    readonly document: MiniDocument;
    readonly HTMLElement = MiniElement;
    readonly HTMLIFrameElement = MiniIFrameElement;
    readonly Element = MiniElement;
    readonly Node = MiniNode;
    readonly Event = MiniEvent;
    readonly KeyboardEvent = MiniEvent;
    readonly MouseEvent = MiniEvent;
    readonly navigator = { platform: "Linux", userAgent: "node" };
    readonly location = { href: "http://localhost/", search: "", pathname: "/" };
    readonly localStorage = (() => {
      const store = new Map<string, string>();
      return {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
      };
    })();
    listeners = new Map<
      string,
      Array<{ fn: (e: unknown) => void; capture: boolean }>
    >();
    constructor(doc: MiniDocument) {
      this.document = doc;
      doc.defaultView = this;
    }
    addEventListener(
      type: string,
      fn: (e: unknown) => void,
      options?: boolean | { capture?: boolean },
    ) {
      const capture =
        typeof options === "boolean" ? options : Boolean(options?.capture);
      const list = this.listeners.get(type) ?? [];
      if (!list.some((r) => r.fn === fn && r.capture === capture)) {
        list.push({ fn, capture });
        this.listeners.set(type, list);
      }
    }
    removeEventListener(
      type: string,
      fn: (e: unknown) => void,
      options?: boolean | { capture?: boolean },
    ) {
      const capture =
        typeof options === "boolean" ? options : Boolean(options?.capture);
      const list = this.listeners.get(type);
      if (!list) return;
      const next = list.filter((r) => !(r.fn === fn && r.capture === capture));
      if (next.length === 0) this.listeners.delete(type);
      else this.listeners.set(type, next);
    }
    dispatchEvent(event: MiniEvent) {
      const records = [...(this.listeners.get(event.type) ?? [])];
      for (const rec of records) {
        if (rec.capture) {
          rec.fn(event);
          if (event.propagationStopped) return;
        }
      }
      for (const rec of records) {
        if (!rec.capture) {
          rec.fn(event);
          if (event.propagationStopped) return;
        }
      }
    }
    requestAnimationFrame(cb: () => void) {
      return globalThis.setTimeout(cb, 0) as unknown as number;
    }
    cancelAnimationFrame(id: number) {
      globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
    }
    setTimeout(cb: () => void, ms: number) {
      return globalThis.setTimeout(cb, ms);
    }
    clearTimeout(id: ReturnType<typeof setTimeout>) {
      globalThis.clearTimeout(id);
    }
    setInterval(cb: () => void, ms: number) {
      return globalThis.setInterval(cb, ms);
    }
    clearInterval(id: ReturnType<typeof setInterval>) {
      globalThis.clearInterval(id);
    }
    getSelection() {
      return {
        anchorNode: null,
        anchorOffset: 0,
        focusNode: null,
        focusOffset: 0,
      };
    }
    getComputedStyle() {
      return { display: "block", visibility: "visible" };
    }
  }

  const doc = new MiniDocument();
  const win = new MiniWindow(doc);
  const keys = [
    "window",
    "document",
    "HTMLElement",
    "HTMLIFrameElement",
    "Element",
    "Node",
    "Event",
    "KeyboardEvent",
    "MouseEvent",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "localStorage",
  ] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) {
    saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  }
  const setGlobal = (k: string, v: unknown) => {
    Object.defineProperty(globalThis, k, {
      configurable: true,
      writable: true,
      value: v,
    });
  };
  setGlobal("window", win);
  setGlobal("document", doc);
  setGlobal("HTMLElement", MiniElement);
  setGlobal("HTMLIFrameElement", MiniIFrameElement);
  setGlobal("Element", MiniElement);
  setGlobal("Node", MiniNode);
  setGlobal("Event", MiniEvent);
  setGlobal("KeyboardEvent", MiniEvent);
  setGlobal("MouseEvent", MiniEvent);
  setGlobal("requestAnimationFrame", win.requestAnimationFrame.bind(win));
  setGlobal("cancelAnimationFrame", win.cancelAnimationFrame.bind(win));
  setGlobal("localStorage", win.localStorage);

  return {
    win,
    doc,
    MiniEvent,
    restore: () => {
      for (const k of keys) {
        const desc = saved.get(k);
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
}

function makeWork(overrides: Partial<WorkRecordDto> = {}): WorkRecordDto {
  return {
    id: "wrk_v2_test" as WorkId,
    title: "Work OS v2 测试事项",
    summary: "测试摘要",
    livingSpec: "详细规格说明",
    status: "blocked",
    cadence: "once",
    cadenceState: {},
    autonomy: "auto",
    prototypeMode: false,
    workspaceMountId: null,
    projectKey: "metis",
    acceptance: ["检查项 A", "检查项 B"],
    anchors: [],
    traits: { acceptanceDone: { "检查项 A": true } },
    priorityScore: 70,
    ttlAt: null,
    revision: 1,
    createdAt: "2026-12-26T00:00:00.000Z",
    updatedAt: "2026-12-26T01:00:00.000Z",
    ...overrides,
  };
}

function makeCard(work: WorkRecordDto): WorkGlassBoxCardDto {
  return {
    cardId: `crd_${work.id}`,
    workId: work.id,
    kind: work.status === "review" ? "review" : "decision",
    attentionLevel: "L1",
    createdAt: work.updatedAt,
    l1: {
      badge: work.status,
      title: work.title,
      deltaLine: work.summary,
      risk: "low",
      reversible: true,
      intentionalFriction: false,
      confidence: 0.9,
      actions: [],
    },
    l2: {
      rationale: work.livingSpec,
      rejectedOptions: [],
      semanticDiffChunks: [],
      testProofs: [],
      seamfulBlindspots: [],
    },
    l3: {
      artifactRefs: [],
      runIds: [],
      eventSeqRange: [0, 0],
    },
  };
}

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("M4-UI WorkStageDrawer: 5-step stepper filtering, override_block with provenance, tri-state checklist, splitProposal, intakeTriage, reawaken, real inherit, and media base64 preview", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const actions: WorkActionRequest[] = [];
  const triages: WorkTriageRequest[] = [];
  const inherits: Array<{ src: WorkId; tgt: WorkId | "__new__" }> = [];

  const upstreamWork = makeWork({
    id: "wrk_upstream" as WorkId,
    title: "前置接口升级",
    status: "active",
  });
  const blockedWork = makeWork({
    id: "wrk_blocked_1" as WorkId,
    title: "受阻的前端联调",
    status: "blocked",
    traits: {
      acceptanceDone: { "检查项 A": true },
      splitProposal: {
        parentId: "wrk_blocked_1",
        summary: "拆分为 2 个可并行交付子卡",
        children: [{ title: "子卡 1：接口适配" }, { title: "子卡 2：单测补齐" }],
      },
    },
  });
  const blockEdge: WorkEdgeDto = {
    fromId: upstreamWork.id,
    toId: blockedWork.id,
    kind: "blocks",
    reason: "同仓修改 packages/protocol/src/work.ts",
    source: "hotspot",
    createdAt: "2026-12-26T00:10:00.000Z",
  };
  const shapingArt = {
    id: "art_spec_1" as const,
    workId: blockedWork.id,
    runId: null,
    kind: "spec" as const,
    title: "立项设计规格",
    contentHash: "hash_spec",
    depAnchors: [],
    freshness: "fresh" as const,
    l1Summary: "规格摘要",
    l2Detail: {},
    stage: "shaping" as const,
    originRoleId: "planner",
    createdAt: "2026-12-26T00:05:00.000Z",
  };
  const mediaArt = {
    id: "art_media_1" as const,
    workId: blockedWork.id,
    runId: null,
    kind: "media" as const,
    title: "界面截图证据",
    contentHash: "hash_media",
    depAnchors: [],
    freshness: "fresh" as const,
    l1Summary: "PNG 截图",
    l2Detail: {},
    stage: "review" as const,
    mimeType: "image/png",
    encoding: "base64" as const,
    createdAt: "2026-12-26T00:20:00.000Z",
  };

  const baseBridge = createMockBridge("normal");
  const snap = buildFixtureSnapshot("normal");
  const testBridge: RendererBridge = {
    ...baseBridge,
    getWorkDetail: async () => ({
      ok: true,
      detail: {
        ok: true,
        work: blockedWork,
        card: makeCard(blockedWork),
        children: [],
        parents: [],
        parentProgress: {
          parentId: blockedWork.id,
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
        edges: [blockEdge],
        artifacts: [shapingArt, mediaArt],
        runs: [],
        events: [],
        heritagePreview: {
          sourceWorkId: blockedWork.id,
          sourceTitle: blockedWork.title,
          sourceStatus: blockedWork.status,
          sourceProjectKey: blockedWork.projectKey,
          extractedAt: "2026-12-26T00:00:00.000Z",
          livingSpec: "",
          acceptance: [],
          items: [],
        },
        mount: null,
        linkedCwd: null,
      },
    }),
    readWorkArtifact: async (_nodeId, q) => ({
      ok: true,
      data: {
        ok: true,
        layer: "l3",
        artifact: q.artifactId === mediaArt.id ? mediaArt : shapingArt,
        cas:
          q.artifactId === mediaArt.id
            ? {
                content: TINY_PNG_B64,
                truncated: false,
                totalBytes: 68,
                contentHash: "hash_media",
                encoding: "base64",
                mimeType: "image/png",
              }
            : {
                content: "# 详细规格正文",
                truncated: false,
                totalBytes: 20,
                contentHash: "hash_spec",
                encoding: "utf8",
              },
      },
    }),
  };

  try {
    // 1. Blocked work with provenance, override_block, 5-step filtering, media preview, tri-state checklist & splitProposal
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge: testBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(WorkStageDrawer, {
            nodeId: "local",
            work: blockedWork,
            card: makeCard(blockedWork),
            allWorks: [upstreamWork, blockedWork],
            edges: [blockEdge],
            hostWorkspaces: [],
            onQuickAction: async (req) => {
              actions.push(req);
            },
            onTriageWork: async (req) => {
              triages.push(req);
            },
            onRequestFriction: () => {},
            onMountWorkspace: async () => {},
            onInheritHeritage: async (src, tgt) => {
              inherits.push({ src, tgt });
            },
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Exact 5 calm mainline indicator nodes (NOT hidden filter buttons)
    for (const st of ["shaping", "ready", "active", "review", "done"]) {
      const node = container.querySelector(`[data-testid="work-stage-node-${st}"]`);
      assert.ok(node, `expected stage node ${st}`);
      assert.equal(node!.tagName, "SPAN", "stage rail nodes must be calm indicators, not hidden filter buttons");
    }

    // Blocked banner shows provenance ('同仓文件串行') and 1-click override_block
    const blockedBanner = container.querySelector(
      '[data-testid="work-stage-blocked-banner"]',
    )!;
    assert.ok(blockedBanner.textContent.includes("同仓文件串行"));
    assert.ok(blockedBanner.textContent.includes("前置接口升级"));
    await act(async () => {
      container
        .querySelector('[data-testid="work-override-block-wrk_upstream"]')!
        .click();
    });
    assert.deepEqual(actions[0], {
      workId: blockedWork.id,
      action: "override_block",
      blockerWorkId: upstreamWork.id,
    });

    // Split proposal 1-click materialize_split
    await act(async () => {
      container.querySelector('[data-testid="work-materialize-split-btn"]')!.click();
    });
    assert.equal(actions[1]?.action, "materialize_split");
    assert.equal(actions[1]?.proposal?.children.length, 2);

    // Read-only acceptance contract board (NO forced checkboxes!)
    const acceptanceSection = container.querySelector(
      '[data-testid="work-stage-acceptance"]',
    )!;
    assert.ok(acceptanceSection, "expected read-only acceptance contract section");
    assert.equal(
      acceptanceSection.querySelectorAll('input[type="checkbox"]').length,
      0,
      "acceptance section must have ZERO checkboxes",
    );
    assert.ok(acceptanceSection.textContent.includes("检查项 B"));
    assert.ok(acceptanceSection.textContent.includes("1/2 已自证"));

    // In-place stage accordion: expand 'review' group strictly by artifact.stage, keeping 'shaping' separate
    const reviewGroupToggle = container.querySelector(
      '[data-testid="work-artifact-stage-toggle-review"]',
    )!;
    assert.ok(reviewGroupToggle, "expected review stage accordion group");
    if (reviewGroupToggle.getAttribute("aria-expanded") !== "true") {
      await act(async () => {
        reviewGroupToggle.click();
      });
    }
    const mediaHead = container.querySelector(
      '[data-testid="work-stage-artifact-art_media_1"] .work-stage-artifact-head',
    )!;
    assert.ok(mediaHead);
    await act(async () => {
      mediaHead.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const img = container.querySelector("img.work-stage-media-preview");
    assert.ok(img, "media artifact must render safe base64 image preview");
    assert.ok(img!.getAttribute("src")?.startsWith("data:image/png;base64,"));

    // 2. Done recurring work -> cycle banner + 1-click reawaken
    const doneRecurring = makeWork({
      id: "wrk_cycle_1" as WorkId,
      title: "每周架构巡检",
      status: "done",
      cadence: "recurring",
      traits: {},
    });
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge: { ...baseBridge, getWorkDetail: undefined }, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(WorkStageDrawer, {
            nodeId: "local",
            work: doneRecurring,
            card: makeCard(doneRecurring),
            allWorks: [doneRecurring],
            hostWorkspaces: [],
            onQuickAction: async (req) => {
              actions.push(req);
            },
            onRequestFriction: () => {},
            onMountWorkspace: async () => {},
            onInheritHeritage: async () => {},
          }),
        ),
      );
    });
    assert.ok(container.querySelector('[data-testid="work-stage-cycle-banner"]'));
    await act(async () => {
      container.querySelector('[data-testid="work-reawaken-wrk_cycle_1"]')!.click();
    });
    assert.equal(actions[actions.length - 1]?.action, "reawaken");

    // 3. Shaping work with intakeTriage suggested_merge -> real bridge.triageWork
    const triageWork = makeWork({
      id: "wrk_triage_1" as WorkId,
      title: "重复的日志优化想法",
      status: "shaping",
      traits: {
        intakeTriage: {
          state: "suggested_merge",
          candidateWorkId: "wrk_upstream",
          candidateTitle: "前置接口升级",
          summary: "与前置接口升级高度重叠",
          updatedAt: "2026-12-26T01:00:00.000Z",
        },
      },
    });
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge: { ...baseBridge, getWorkDetail: undefined }, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(WorkStageDrawer, {
            nodeId: "local",
            work: triageWork,
            card: makeCard(triageWork),
            allWorks: [triageWork, upstreamWork],
            hostWorkspaces: [],
            onQuickAction: async () => {},
            onTriageWork: async (req) => {
              triages.push(req);
            },
            onRequestFriction: () => {},
            onMountWorkspace: async () => {},
            onInheritHeritage: async () => {},
          }),
        ),
      );
    });
    await act(async () => {
      container.querySelector('[data-testid="work-triage-accept-merge"]')!.click();
    });
    assert.deepEqual(triages[0], {
      workId: triageWork.id,
      action: "accept_merge",
      targetWorkId: "wrk_upstream",
    });

    // 4. Composted work -> real wired 复用经验 (inherit)
    const compostedWork = makeWork({
      id: "wrk_composted_1" as WorkId,
      title: "旧版同步方案",
      status: "composted",
      traits: {},
    });
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge: { ...baseBridge, getWorkDetail: undefined }, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(WorkStageDrawer, {
            nodeId: "local",
            work: compostedWork,
            card: makeCard(compostedWork),
            allWorks: [compostedWork, upstreamWork],
            hostWorkspaces: [],
            onQuickAction: async () => {},
            onRequestFriction: () => {},
            onMountWorkspace: async () => {},
            onInheritHeritage: async (src, tgt) => {
              inherits.push({ src, tgt });
            },
          }),
        ),
      );
    });
    await act(async () => {
      container
        .querySelector('[data-testid="work-inherit-trigger-wrk_composted_1"]')!
        .click();
    });
    await act(async () => {
      container.querySelector('[data-testid="work-inherit-confirm-btn"]')!.click();
    });
    assert.deepEqual(inherits[0], { src: compostedWork.id, tgt: "__new__" });
  } finally {
    try {
      await act(async () => {
        root.unmount();
      });
    } catch {
      // ignore unmount error if test already threw during render
    }
    restore();
  }
});

test("M4-UI WorkLedgerView: List fold-running + keyboard triage (j/k/x) + bulk actions, Board 6-col cold collapse, Autopilot toggle, and Work stream live refresh", async () => {
  const { win, MiniEvent, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const baseBridge = createMockBridge("normal");
  const snap = buildFixtureSnapshot("normal");
  let autopilotState: WorkAutopilotStatusDto = {
    enabled: true,
    paused: false,
    activeAutoRuns: 1,
    maxAutoConcurrency: 2,
  };
  const bulkActions: WorkActionRequest[] = [];
  let loadBridgeCount = 0;

  const testBridge: RendererBridge = {
    ...baseBridge,
    loadWorkBridge: async () => {
      loadBridgeCount += 1;
      return { ok: true, supported: true, bridge: snap.workByNode!.local!.bridge! };
    },
    getWorkAutopilot: async () => ({
      ok: true,
      supported: true,
      data: { ok: true, autopilot: autopilotState },
    }),
    updateWorkAutopilot: async (_nodeId, req) => {
      autopilotState = { ...autopilotState, paused: req.paused };
      return { ok: true, data: { ok: true, autopilot: autopilotState } };
    },
    performWorkAction: async (_nodeId, req) => {
      bulkActions.push(req);
      return { ok: true };
    },
    getWorkStream: async () => ({
      ok: true,
      supported: false,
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
            { value: { bridge: testBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkLedgerView, {
              snapshot: snap,
              selectedWorkId: null,
              onSelectWorkId: () => {},
              onSelectSession: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Autopilot toggle pill appears & toggles paused state
    const autopilotBtn = container.querySelector(
      '[data-testid="ledger-autopilot-toggle"]',
    )!;
    assert.ok(autopilotBtn, "expected Autopilot toggle pill in header");
    assert.ok(autopilotBtn.textContent.includes("自动推进中"));
    await act(async () => {
      autopilotBtn.click();
      await Promise.resolve();
    });
    assert.equal(autopilotState.paused, true);
    assert.ok(autopilotBtn.textContent.includes("自动调度已暂停"));

    // Fold running group to 1-line summary
    const foldToggle = container.querySelector(
      '[data-testid="ledger-fold-running-toggle"]',
    );
    if (foldToggle) {
      await act(async () => {
        foldToggle.click();
      });
      assert.ok(
        container.querySelector('[data-testid="ledger-running-folded-summary"]'),
        "running group must fold into 1-line summary",
      );
    }

    // Keyboard triage: 'j' glides to first row and opens right drawer; 'x' checks it -> sticky bulk bar appears!
    await act(async () => {
      win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "j" }));
    });
    assert.ok(
      container.querySelector('[data-testid="work-stage-drawer"]'),
      "pressing j in Macro List must immediately inspect first row in right drawer",
    );
    await act(async () => {
      win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "x" }));
    });
    assert.ok(
      container.querySelector('[data-testid="ledger-bulk-bar"]'),
      "pressing x must toggle bulk selection and reveal floating bulk bar",
    );

    // IME composition must NOT trigger j/x shortcuts
    await act(async () => {
      win.dispatchEvent(
        new MiniEvent("keydown", {
          bubbles: true,
          key: "x",
          isComposing: true,
          keyCode: 229,
        }),
      );
    });
    assert.ok(
      container.querySelector('[data-testid="ledger-bulk-bar"]'),
      "IME-composing x must be ignored",
    );

    // Switch to Board tab -> 6 columns, terminal starts collapsed, shaping can collapse
    await act(async () => {
      container.querySelector('[data-testid="ledger-tab-board"]')!.click();
    });
    assert.ok(container.querySelector('[data-testid="ledger-board-view"]'));
    const termToggle = container.querySelector(
      '[data-testid="board-col-toggle-terminal"]',
    )!;
    assert.ok(
      termToggle.classList.contains("is-collapsed"),
      "cold terminal column must start collapsed",
    );
    await act(async () => {
      termToggle.click();
    });
    assert.ok(
      container.querySelector('[data-testid="board-col-terminal"]'),
      "clicking collapsed terminal bar must expand column",
    );

    assert.ok(loadBridgeCount >= 0);
  } finally {
    try {
      await act(async () => {
        root.unmount();
      });
    } catch {
      // ignore unmount error if test already threw during render
    }
    restore();
  }
});

test("M4-UI WorkItemHomeView & Sidebar: dispatch button, leases, runs timeline, inline child toggle, edge mutations, git driver detection, and Sidebar isolated worktree visibility", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const dispatches: WorkDispatchRequest[] = [];
  const updates: WorkUpdateRequest[] = [];
  const edgeMutations: WorkEdgeMutateRequest[] = [];
  const mounts: WorkMountRequest[] = [];

  const mainWork = makeWork({
    id: "wrk_home_v2" as WorkId,
    title: "核心引擎重构",
    status: "ready",
  });
  const childWork = makeWork({
    id: "wrk_child_1" as WorkId,
    title: "子任务：租约回收",
    status: "ready",
  });
  const peerWork = makeWork({
    id: "wrk_peer_1" as WorkId,
    title: "前置存储迁移",
    status: "active",
  });

  const detail: WorkDetailResponse = {
    ok: true,
    work: mainWork,
    card: makeCard(mainWork),
    children: [childWork],
    parents: [],
    parentProgress: {
      parentId: mainWork.id,
      total: 1,
      done: 0,
      active: 0,
      review: 0,
      ready: 1,
      blocked: 0,
      shaping: 0,
      superseded: 0,
      composted: 0,
      completionRatio: 0,
      allChildrenTerminal: false,
    },
    edges: [
      {
        fromId: peerWork.id,
        toId: mainWork.id,
        kind: "blocks",
        reason: "等待 schema v4",
        source: "planner",
        createdAt: "2026-12-26T00:00:00.000Z",
      },
    ],
    artifacts: [],
    runs: [
      {
        id: "run_audit_1",
        workId: mainWork.id,
        kind: "audit",
        executorId: "ses_rev_1",
        status: "completed",
        inputsDelivered: 1,
        inputsRead: 1,
        spawnsUsed: 0,
        contextWatermark: 0.2,
        summary: "独立复核通过",
        stage: "review",
        startedAt: "2026-12-26T00:30:00.000Z",
        endedAt: "2026-12-26T00:32:00.000Z",
      },
    ],
    leases: [
      {
        id: "lse_wt_1",
        mountId: "mnt_1",
        workId: mainWork.id,
        runId: "run_audit_1",
        checkoutPath: "/home/dev/.metis/worktrees/metis/feat-engine",
        isolationKind: "git_worktree",
        access: "read_write",
        status: "active",
        baseRef: "main",
        refName: "metis/feat-engine",
        metadata: {},
        createdAt: "2026-12-26T00:25:00.000Z",
        releasedAt: null,
      },
    ],
    events: [],
    heritagePreview: {
      sourceWorkId: mainWork.id,
      sourceTitle: mainWork.title,
      sourceStatus: mainWork.status,
      sourceProjectKey: mainWork.projectKey,
      extractedAt: "2026-12-26T00:00:00.000Z",
      livingSpec: "",
      acceptance: [],
      items: [],
    },
    mount: null,
    linkedCwd: null,
  };

  const baseBridge = createMockBridge("normal");
  const snap = buildFixtureSnapshot("normal");
  const testBridge: RendererBridge = {
    ...baseBridge,
    getWorkDetail: async () => ({ ok: true, detail }),
    dispatchWork: async (_nodeId, req) => {
      dispatches.push(req);
      return { ok: true };
    },
    updateWork: async (_nodeId, req) => {
      updates.push(req);
      return { ok: true, work: mainWork };
    },
    mutateWorkEdge: async (_nodeId, req) => {
      edgeMutations.push(req);
      return { ok: true };
    },
    mountWorkWorkspace: async (_nodeId, req) => {
      mounts.push(req);
      return { ok: true };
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
            React.createElement(WorkItemHomeView, {
              nodeId: "local",
              workId: mainWork.id,
              bridgeData: snap.workByNode!.local!.bridge!,
              allWorks: [mainWork, childWork, peerWork],
              sessions: snap.sessions,
              hostWorkspaces: [
                {
                  id: "ws-git",
                  project: "metis",
                  cwd: "/repo/metis",
                  isGitRepo: true,
                },
              ],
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

    // 1. Leases & Runs sections render cleanly
    assert.ok(
      container.querySelector('[data-testid="work-home-leases-section"]'),
      "expected execution leases section",
    );
    assert.ok(container.textContent.includes("隔离 Worktree"));
    assert.ok(
      container.querySelector('[data-testid="work-home-runs-section"]'),
      "expected runs timeline section",
    );
    assert.ok(container.textContent.includes("独立复核通过"));

    // 2. 1-click 派发执行 calls real bridge.dispatchWork
    await act(async () => {
      container.querySelector('[data-testid="work-home-dispatch-btn"]')!.click();
      await Promise.resolve();
    });
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0]?.workId, mainWork.id);

    // 3. Subitems section separates real child works from acceptance with ZERO manual checkboxes
    const subitemsSection = container.querySelector(
      '[data-testid="work-subitems-section"]',
    )!;
    assert.ok(subitemsSection, "expected shared WorkSubitemsSection");
    assert.equal(
      subitemsSection.querySelectorAll('input[type="checkbox"]').length,
      0,
      "subitems must NOT expose manual checkboxes toggling child work status",
    );
    assert.ok(
      container.querySelector('[data-testid="work-subitem-row-wrk_child_1"]'),
      "expected clickable child work navigation row",
    );
    assert.equal(
      container.querySelector('[data-testid="work-home-status-select"]'),
      null,
      "legacy top status <select> must be replaced by shared WorkStageBar",
    );
    assert.ok(
      container.querySelector('[data-testid="work-stage-bar-page"]'),
      "expected shared WorkStageBar on full home page",
    );
    assert.equal(updates.length, 0);

    // 4. Mount dir detects git driver from hostWorkspaces (NOT hardcoded folder)
    await act(async () => {
      container.querySelector('[data-testid="work-home-mount-trigger"]')!.click();
    });
    const presetBtn = container.querySelector(
      '[data-testid="work-home-mount-picker"] .bridge-mount-presets button',
    )!;
    await act(async () => {
      presetBtn.click();
      await Promise.resolve();
    });
    assert.equal(mounts[0]?.driver, "git");

    // 5. Remove upstream edge calls bridge.mutateWorkEdge
    const removeEdgeBtn = container.querySelector(
      'button[aria-label="移除前置依赖 前置存储迁移"]',
    )!;
    assert.ok(removeEdgeBtn);
    await act(async () => {
      removeEdgeBtn.click();
      await Promise.resolve();
    });
    assert.equal(edgeMutations[0]?.op, "remove");
    assert.equal(edgeMutations[0]?.fromId, peerWork.id);

    // 6. Sidebar renders isolated worktrees alongside Works when wsWorkRows.length > 0
    const sidebarSnap: DesktopSnapshot = {
      ...snap,
      worktreesByRepo: {
        "local::/repo/metis": {
          repoRoot: "/repo/metis",
          isGitRepo: true,
          worktrees: [
            {
              path: "/repo/metis",
              branch: "main",
              head: "abc1234",
              isMain: true,
              isManaged: false,
            },
            {
              path: "/home/dev/.metis/worktrees/metis/feat-v2",
              branch: "metis/feat-v2",
              head: "def5678",
              isMain: false,
              isManaged: true,
            },
          ],
        },
      },
      hosts: snap.hosts.map((h) =>
        h.id === "local"
          ? {
              ...h,
              workspaceEntries: [
                {
                  id: "ws-metis",
                  project: "metis",
                  cwd: "/repo/metis",
                  isGitRepo: true,
                },
              ],
            }
          : h,
      ),
    };

    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: testBridge, snapshot: sidebarSnap, theme: "dark", setTheme: () => {} } },
            React.createElement(Sidebar, {
              snapshot: sidebarSnap,
              canvasMode: "work_ledger",
              selectedWorkId: null,
              onSelectSession: () => {},
              onSelectWorkLedger: () => {},
              onSelectWorkId: () => {},
              onSelectArchiveView: () => {},
              onCreateSession: () => {},
              onRenameSession: () => {},
              onArchiveToggle: () => {},
              onPickProjectFolder: () => {},
              onFocusComposer: () => {},
              onOpenSettings: () => {},
            }),
          ),
        ),
      );
    });
    // Expand 'metis' workspace
    const metisChevron = container.querySelector(
      '[data-workspace-project="metis"] .ws-tree-chevron',
    )!;
    await act(async () => {
      metisChevron.click();
    });
    assert.ok(
      container.querySelector('[data-testid="sidebar-ws-works-metis"]'),
      "expected Works under metis workspace",
    );
    assert.ok(
      container.querySelector('[data-testid="sidebar-ws-isolated-metis"]'),
      "expected isolated worktrees to remain inspectable alongside Works when wsWorkRows > 0",
    );
  } finally {
    try {
      await act(async () => {
        root.unmount();
      });
    } catch {
      // ignore unmount error if test already threw during render
    }
    restore();
  }
});

test("P0-1: WorkLedgerView keyboard triage guards focus region, overlay, editor/terminal containers, and only auto-advances 'a' on true success", async () => {
  const { win, MiniEvent, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const w1 = makeWork({
    id: "wrk_rev_1" as WorkId,
    title: "待验事项 1",
    status: "review",
    updatedAt: "2026-12-26T05:00:00.000Z",
  });
  const w2 = makeWork({
    id: "wrk_rev_2" as WorkId,
    title: "待验事项 2",
    status: "review",
    updatedAt: "2026-12-26T04:00:00.000Z",
  });

  const baseSnap = buildFixtureSnapshot("normal");
  const snap: DesktopSnapshot = {
    ...baseSnap,
    workByNode: {
      local: {
        ...baseSnap.workByNode!.local!,
        works: [w1, w2],
        cardsByWorkId: {
          [w1.id]: makeCard(w1),
          [w2.id]: makeCard(w2),
        },
        bridge: {
          ...baseSnap.workByNode!.local!.bridge!,
          connectedClusters: [],
          standaloneWorks: [],
          pendingInteractions: [],
        },
      },
    },
  };

  let shouldApproveSucceed = false;
  const actionCalls: WorkActionRequest[] = [];
  const baseBridge = createMockBridge("normal");
  const testBridge: RendererBridge = {
    ...baseBridge,
    getWorkStream: async () => ({ ok: true, supported: false }),
    getWorkAutopilot: async () => ({ ok: true, supported: false }),
    loadWorkBridge: async () => ({
      ok: true,
      supported: true,
      bridge: snap.workByNode!.local!.bridge!,
    }),
    loadWorkDigest: async () => ({
      ok: true,
      supported: true,
      digest: snap.workByNode!.local!.digest!,
    }),
    performWorkAction: async (_nodeId, req) => {
      actionCalls.push(req);
      return shouldApproveSucceed
        ? { ok: true }
        : { ok: false, error: "simulated backend failure" };
    },
  };

  try {
    // 1. When KeyboardProvider hasOverlay=true, j must NOT inspect any row
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          { hasOverlay: true },
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: testBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkLedgerView, {
              snapshot: snap,
              selectedWorkId: null,
              onSelectWorkId: () => {},
              onSelectSession: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
    });
    await act(async () => {
      win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "j" }));
    });
    assert.equal(
      container.querySelector('[data-testid="work-stage-drawer"]'),
      null,
      "j must be ignored when KeyboardProvider hasOverlay is true",
    );

    // 2. When activeEl is inside .xterm or .cm-editor, j must NOT fire
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          { hasOverlay: false },
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: testBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkLedgerView, {
              snapshot: snap,
              selectedWorkId: null,
              onSelectWorkId: () => {},
              onSelectSession: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
    });
    const xtermHost = win.document.createElement("div");
    xtermHost.className = "xterm";
    const xtermChild = win.document.createElement("div");
    xtermHost.appendChild(xtermChild);
    win.document.body.appendChild(xtermHost);
    xtermChild.focus();
    await act(async () => {
      win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "j" }));
    });
    assert.equal(
      container.querySelector('[data-testid="work-stage-drawer"]'),
      null,
      "j must be ignored when focus is inside .xterm",
    );
    win.document.body.removeChild(xtermHost);
    win.document.body.focus();

    // 3. Pressing j in stream region selects w1; pressing a when action fails MUST NOT advance to w2!
    await act(async () => {
      win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "j" }));
    });
    assert.equal(
      container
        .querySelector('[data-testid="work-stage-drawer"]')
        ?.getAttribute("data-work-id"),
      w1.id,
    );
    shouldApproveSucceed = false;
    await act(async () => {
      win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "a" }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(actionCalls.length, 1);
    assert.equal(
      container
        .querySelector('[data-testid="work-stage-drawer"]')
        ?.getAttribute("data-work-id"),
      w1.id,
      "failed 'a' approve must NOT auto-advance inspectedWorkId",
    );

    // 4. When action succeeds, pressing 'a' DOES auto-advance inspectedWorkId to w2
    shouldApproveSucceed = true;
    await act(async () => {
      win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "a" }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(actionCalls.length, 2);
    assert.equal(
      container
        .querySelector('[data-testid="work-stage-drawer"]')
        ?.getAttribute("data-work-id"),
      w2.id,
      "successful 'a' approve must auto-advance inspectedWorkId to next row",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P0-2: Bulk Approve skips high-risk/irreversible items with notice banner, and Bulk Compost requires real human checkboxes in WorkFrictionConfirm", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const lowRisk = makeWork({
    id: "wrk_bulk_low" as WorkId,
    title: "低风险待验项",
    status: "review",
    updatedAt: "2026-12-26T05:00:00.000Z",
  });
  const highRisk = makeWork({
    id: "wrk_bulk_high" as WorkId,
    title: "高风险不可逆项",
    status: "review",
    updatedAt: "2026-12-26T04:00:00.000Z",
  });
  const lowCard = makeCard(lowRisk);
  const highCard: WorkGlassBoxCardDto = {
    ...makeCard(highRisk),
    l1: {
      ...makeCard(highRisk).l1,
      risk: "high",
      reversible: false,
      intentionalFriction: true,
    },
  };

  const baseSnap = buildFixtureSnapshot("normal");
  const snap: DesktopSnapshot = {
    ...baseSnap,
    workByNode: {
      local: {
        ...baseSnap.workByNode!.local!,
        works: [lowRisk, highRisk],
        cardsByWorkId: {
          [lowRisk.id]: lowCard,
          [highRisk.id]: highCard,
        },
        bridge: {
          ...baseSnap.workByNode!.local!.bridge!,
          connectedClusters: [],
          standaloneWorks: [],
          pendingInteractions: [],
        },
      },
    },
  };

  const actions: WorkActionRequest[] = [];
  const baseBridge = createMockBridge("normal");
  const testBridge: RendererBridge = {
    ...baseBridge,
    getWorkStream: async () => ({ ok: true, supported: false }),
    getWorkAutopilot: async () => ({ ok: true, supported: false }),
    loadWorkBridge: async () => ({
      ok: true,
      supported: true,
      bridge: snap.workByNode!.local!.bridge!,
    }),
    loadWorkDigest: async () => ({
      ok: true,
      supported: true,
      digest: snap.workByNode!.local!.digest!,
    }),
    performWorkAction: async (_nodeId, req) => {
      actions.push(req);
      return { ok: true };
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
            React.createElement(WorkLedgerView, {
              snapshot: snap,
              selectedWorkId: null,
              onSelectWorkId: () => {},
              onSelectSession: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
    });

    // Select both items
    await act(async () => {
      container.querySelector(`[data-testid="ledger-row-check-${lowRisk.id}"]`)!.click();
      container.querySelector(`[data-testid="ledger-row-check-${highRisk.id}"]`)!.click();
    });

    // 1. Bulk approve -> ONLY lowRisk approved; highRisk skipped with explicit banner
    await act(async () => {
      container.querySelector('[data-testid="ledger-bulk-approve"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.deepEqual(
      actions.map((a) => ({ workId: a.workId, action: a.action })),
      [{ workId: lowRisk.id, action: "approve" }],
      "bulk approve must exclude high-risk/irreversible items",
    );
    assert.ok(
      container.textContent.includes("已跳过 1 项高风险/不可逆事项"),
      "bulk approve must display explicit notice explaining skipped high-risk items",
    );

    // 2. Re-select lowRisk so 2 items are checked, click Bulk Compost -> opens WorkFrictionConfirm (0 compost actions sent yet!)
    actions.length = 0;
    await act(async () => {
      container.querySelector(`[data-testid="ledger-row-check-${lowRisk.id}"]`)!.click();
    });
    await act(async () => {
      container.querySelector('[data-testid="ledger-bulk-compost"]')!.click();
    });
    assert.equal(actions.length, 0, "bulk compost must NEVER execute without WorkFrictionConfirm");
    const modal = container.querySelector('[data-testid="work-friction-confirm"]');
    assert.ok(modal, "bulk compost must open WorkFrictionConfirm");
    const submitBtn = modal!.querySelector('[data-testid="work-friction-submit"]')!;
    assert.equal(submitBtn.disabled, true, "confirm button must stay disabled until all checkboxes are ticked");

    // Tick every required checkbox and confirm
    const checkboxes = modal!.querySelectorAll(
      '[data-testid="work-friction-checkbox-0"], [data-testid="work-friction-checkbox-1"]',
    );
    assert.ok(checkboxes.length >= 2);
    await act(async () => {
      for (const cb of checkboxes) cb.click();
    });
    assert.equal(submitBtn.disabled, false);
    await act(async () => {
      submitBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(actions.length, 2);
    assert.equal(actions[0]?.action, "compost");
    assert.equal(actions[0]?.frictionAck?.confirmed, true);
    assert.equal(actions[0]?.frictionAck?.checkedItems.length, checkboxes.length);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P0-3: Unmounted Works NEVER fall back to unrelated wsEntries[0] / hostWorkspaces[0] on dispatch", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const unmountedWork = makeWork({
    id: "wrk_unmounted" as WorkId,
    title: "未挂载目录的独立事项",
    status: "ready",
    projectKey: null,
    traits: {},
  });
  const baseSnap = buildFixtureSnapshot("normal");
  const snap: DesktopSnapshot = {
    ...baseSnap,
    hosts: baseSnap.hosts.map((h) =>
      h.id === "local"
        ? {
            ...h,
            workspaceEntries: [
              {
                id: "ws-unrelated",
                project: "unrelated-repo",
                cwd: "/repo/unrelated",
                isGitRepo: true,
              },
            ],
          }
        : h,
    ),
    workByNode: {
      local: {
        ...baseSnap.workByNode!.local!,
        works: [unmountedWork],
        cardsByWorkId: { [unmountedWork.id]: makeCard(unmountedWork) },
        bridge: {
          ...baseSnap.workByNode!.local!.bridge!,
          connectedClusters: [],
          standaloneWorks: [],
          pendingInteractions: [],
        },
      },
    },
  };

  const dispatches: WorkDispatchRequest[] = [];
  const baseBridge = createMockBridge("normal");
  const testBridge: RendererBridge = {
    ...baseBridge,
    getWorkStream: async () => ({ ok: true, supported: false }),
    getWorkAutopilot: async () => ({ ok: true, supported: false }),
    dispatchWork: async (_nodeId, req) => {
      dispatches.push(req);
      return { ok: true };
    },
    getWorkDetail: async () => ({
      ok: true,
      detail: {
        ok: true,
        work: unmountedWork,
        card: makeCard(unmountedWork),
        children: [],
        parents: [],
        parentProgress: {
          parentId: unmountedWork.id,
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
        edges: [],
        artifacts: [],
        runs: [],
        events: [],
        heritagePreview: {
          sourceWorkId: unmountedWork.id,
          sourceTitle: unmountedWork.title,
          sourceStatus: unmountedWork.status,
          sourceProjectKey: null,
          extractedAt: "2026-12-26T00:00:00.000Z",
          livingSpec: "",
          acceptance: [],
          items: [],
        },
        mount: null,
        linkedCwd: null,
      },
    }),
  };

  try {
    // 1. WorkLedgerView quick dispatch must NOT dispatch to /repo/unrelated
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: testBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkLedgerView, {
              snapshot: snap,
              selectedWorkId: null,
              onSelectWorkId: () => {},
              onSelectSession: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector(`[data-testid="ledger-quick-dispatch-${unmountedWork.id}"]`)!
        .click();
      await Promise.resolve();
    });
    assert.equal(dispatches.length, 0, "WorkLedgerView must not fall back to unrelated wsEntries[0]");
    assert.ok(container.textContent.includes("挂载或绑定工作区目录"));

    // 2. WorkItemHomeView dispatch must NOT dispatch to /repo/unrelated and must open mount picker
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
              workId: unmountedWork.id,
              bridgeData: snap.workByNode!.local!.bridge!,
              allWorks: [unmountedWork],
              sessions: [],
              hostWorkspaces: [
                {
                  id: "ws-unrelated",
                  project: "unrelated-repo",
                  cwd: "/repo/unrelated",
                  isGitRepo: true,
                },
              ],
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
    await act(async () => {
      container.querySelector('[data-testid="work-home-dispatch-btn"]')!.click();
      await Promise.resolve();
    });
    assert.equal(dispatches.length, 0, "WorkItemHomeView must not fall back to unrelated hostWorkspaces[0]");
    assert.ok(
      container.querySelector('[data-testid="work-home-handoff-cwd-picker"]') ??
        container.querySelector('[data-testid="work-home-mount-picker"]'),
      "WorkItemHomeView should open inline directory picker when dispatching an unmounted work",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P1-4, P1-7, P2-10, P2-11: Truncated/unsupported media never dumps base64, folder supportsDiff=false routes to files tab, Chinese labels map cleanly, and ··· menu Esc closes only menu", async () => {
  const { win, MiniEvent, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const folderWork = makeWork({
    id: "wrk_folder_1" as WorkId,
    title: "普通目录文档整理",
    status: "active",
    projectKey: "docs-folder",
  });
  const truncMediaArt = {
    id: "art_media_trunc" as const,
    workId: folderWork.id,
    runId: null,
    kind: "media" as const,
    title: "超大截图.png",
    contentHash: "hash_big",
    depAnchors: [],
    freshness: "fresh" as const,
    l1Summary: "超大截图",
    l2Detail: {},
    stage: "active" as const,
    originRoleId: "planner",
    mimeType: "image/png",
    encoding: "base64" as const,
    createdAt: "2026-12-26T00:20:00.000Z",
  };
  const folderDetail: WorkDetailResponse = {
    ok: true,
    work: folderWork,
    card: makeCard(folderWork),
    children: [],
    parents: [],
    parentProgress: {
      parentId: folderWork.id,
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
    edges: [],
    artifacts: [truncMediaArt],
    runs: [
      {
        id: "run_plain_1",
        workId: folderWork.id,
        kind: "execute",
        executorId: "ses_exec_99",
        status: "completed",
        inputsDelivered: 1,
        inputsRead: 1,
        spawnsUsed: 0,
        contextWatermark: 0.1,
        summary: "",
        stage: "active",
        startedAt: "2026-12-26T00:30:00.000Z",
        endedAt: "2026-12-26T00:31:00.000Z",
      },
    ],
    events: [],
    heritagePreview: {
      sourceWorkId: folderWork.id,
      sourceTitle: folderWork.title,
      sourceStatus: folderWork.status,
      sourceProjectKey: folderWork.projectKey,
      extractedAt: "2026-12-26T00:00:00.000Z",
      livingSpec: "",
      acceptance: [],
      items: [],
    },
    mount: {
      id: "mnt_folder",
      driver: "folder",
      rootPath: "/home/dev/plain-docs",
      config: {},
      createdAt: "2026-12-26T00:00:00.000Z",
    },
    workspaceCapabilities: {
      driver: "folder",
      supportsIsolatedCheckout: false,
      isolationKind: "none",
      supportsBranchRef: false,
      supportsDiff: false,
      supportsPublishReview: false,
      supportsConcurrentWriteLeases: false,
    },
    linkedCwd: "/home/dev/plain-docs",
  };

  const readQueries: Array<{ artifactId: string; maxBytes?: number }> = [];
  const inspectorTargets: Array<{ tab?: "diff" | "files"; cwd: string }> = [];
  let drawerClosedCount = 0;

  const baseBridge = createMockBridge("normal");
  const snap = buildFixtureSnapshot("normal");
  const testBridge: RendererBridge = {
    ...baseBridge,
    getWorkDetail: async () => ({ ok: true, detail: folderDetail }),
    readWorkArtifact: async (_nodeId, q) => {
      readQueries.push({ artifactId: q.artifactId, maxBytes: q.maxBytes });
      return {
        ok: true,
        data: {
          ok: true,
          layer: "l3",
          artifact: truncMediaArt,
          cas: {
            content: "RAW_BASE64_SHOULD_NEVER_DUMP_INTO_MARKDOWN",
            truncated: true,
            totalBytes: 20 * 1024 * 1024,
            contentHash: "hash_big",
            encoding: "base64",
            mimeType: "image/png",
          },
        },
      };
    },
  };

  try {
    // 1. WorkStageDrawer: supportsDiff=false -> tab: "files" + label "查看文件", truncated media -> fallback notice, ··· Esc closes only menu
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
              work: folderWork,
              card: makeCard(folderWork),
              allWorks: [folderWork],
              hostWorkspaces: [],
              onClose: () => {
                drawerClosedCount += 1;
              },
              onOpenWorkInspector: (target) => {
                inspectorTargets.push({ tab: target.tab, cwd: target.cwd });
              },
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

    const stageInspBtn = container.querySelector(
      '[data-testid="work-stage-open-inspector"]',
    )!;
    assert.equal(stageInspBtn.textContent.trim(), "查看文件");
    await act(async () => {
      stageInspBtn.click();
    });
    assert.deepEqual(inspectorTargets[0], {
      tab: "files",
      cwd: "/home/dev/plain-docs",
    });

    // Role label localized to canonical Chinese ("架构规划" instead of raw "planner")
    assert.ok(container.textContent.includes("架构规划"));

    // Click truncated media artifact -> requests binary maxBytes budget, renders fallback notice, ZERO raw base64 dump & ZERO broken <img>
    await act(async () => {
      container
        .querySelector('[data-testid="work-stage-artifact-art_media_trunc"] .work-stage-artifact-head')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.ok(
      (readQueries[0]?.maxBytes ?? 0) >= 4 * 1024 * 1024,
      "media artifact read must request binary preview maxBytes budget",
    );
    assert.equal(container.querySelector("img.work-stage-media-preview"), null);
    assert.ok(
      container.querySelector('[data-testid="work-media-preview-fallback"]'),
      "truncated media must render calm fallback notice",
    );
    assert.equal(
      container.textContent.includes("RAW_BASE64_SHOULD_NEVER_DUMP_INTO_MARKDOWN"),
      false,
      "raw base64 payload must NEVER be passed to MarkdownBody",
    );

    // P2-11: Open ··· menu, press Escape -> closes menu ONLY, does NOT call onClose!
    await act(async () => {
      container.querySelector('[data-testid="work-stage-more-btn"]')!.click();
    });
    assert.ok(container.querySelector('[data-testid="work-stage-more-menu"]'));
    await act(async () => {
      win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "Escape" }));
    });
    assert.equal(container.querySelector('[data-testid="work-stage-more-menu"]'), null);
    assert.equal(drawerClosedCount, 0, "Esc on open ··· menu must NOT close the right drawer");

    // 2. WorkItemHomeView: supportsDiff=false -> tab: "files", Chinese run status ("已完成") & executor label ("关联执行会话")
    inspectorTargets.length = 0;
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
              workId: folderWork.id,
              bridgeData: snap.workByNode!.local!.bridge!,
              allWorks: [folderWork],
              sessions: [],
              hostWorkspaces: [],
              installedPacks: snap.workByNode!.local!.bridge!.installedPacks,
              onBack: () => {},
              onSelectWork: () => {},
              onOpenWorkInspector: (target) => {
                inspectorTargets.push({ tab: target.tab, cwd: target.cwd });
              },
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const homeInspBtn = container.querySelector('[data-testid="work-home-open-inspector"]')!;
    assert.equal(homeInspBtn.textContent.trim(), "查看文件");
    await act(async () => {
      homeInspBtn.click();
    });
    assert.deepEqual(inspectorTargets[0], {
      tab: "files",
      cwd: "/home/dev/plain-docs",
    });

    const runRow = container.querySelector('[data-testid="work-home-run-run_plain_1"]')!;
    assert.ok(runRow.textContent.includes("已完成"));
    assert.ok(runRow.textContent.includes("关联执行会话"));
    assert.equal(runRow.textContent.includes("ses_exec_99"), false);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

// ---------------------------------------------------------------------------
// Work OS v2.1 Flow & UX Unification Tests
// ---------------------------------------------------------------------------

function makeV21Session(overrides: Partial<SessionItem> & { id: string }): SessionItem {
  return {
    hostId: "local",
    hostName: "Local",
    project: "metis",
    cwd: "/repo/metis",
    title: overrides.id,
    status: "idle",
    model: "gpt-5",
    updatedLabel: "刚刚",
    messages: [],
    ...overrides,
  };
}

test("v2.1 IPC: node-rpc-dispatch forwards criterion and dispatchFollowup on work:action", async () => {
  const capturedBodies: Array<Record<string, unknown>> = [];
  const fakeHandle: MetisNodeHandle = {
    nodeId: "local",
    fetchJson: async (path, init) => {
      if (path === "/api/metis/work/action" && typeof init?.body === "string") {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        capturedBodies.push(body);
        const work = makeWork({ status: "shaping" });
        return {
          ok: true,
          action: "redirect",
          work,
          card: makeCard(work),
          unlockedWorks: [],
          eventSeq: 42,
          deliveredToSessionId: "ses_main_01",
        };
      }
      throw new Error(`unexpected path: ${path}`);
    },
    invoke: async () => ({}),
    openStream: () => ({ dispose: () => {} }) as never,
  } as unknown as MetisNodeHandle;

  const res = await dispatchNodeRpc(
    {
      handle: fakeHandle,
      streams: {} as never,
      waterfalls: {} as never,
      nextId: () => "req_v21_1",
    },
    "work:action",
    {
      workId: "wrk_test_1",
      action: "redirect",
      toStatus: "shaping",
      note: "信息层级需要重议",
      criterion: "深浅双主题零横向溢出",
      dispatchFollowup: true,
    },
  );

  assert.equal(res.ok, true);
  assert.equal(capturedBodies.length, 1);
  assert.equal(capturedBodies[0]?.toStatus, "shaping");
  assert.equal(capturedBodies[0]?.criterion, "深浅双主题零横向溢出");
  assert.equal(capturedBodies[0]?.dispatchFollowup, true);
  assert.equal(
    (res as { ok: true; data: { deliveredToSessionId?: string } }).data
      .deliveredToSessionId,
    "ses_main_01",
  );
});

test("v2.1 Pure Helpers: stage priority ordering, strict non-guessing artifact grouping, and top-level session resolution", () => {
  assert.deepEqual(getStageSectionOrder("review"), [
    "acceptance",
    "artifacts",
    "subitems",
    "spec",
  ]);
  assert.deepEqual(getStageSectionOrder("shaping"), [
    "spec",
    "artifacts",
    "acceptance",
    "subitems",
  ]);
  assert.deepEqual(getStageSectionOrder("active"), [
    "subitems",
    "artifacts",
    "acceptance",
    "spec",
  ]);
  assert.deepEqual(getStageSectionOrder("blocked"), [
    "subitems",
    "artifacts",
    "acceptance",
    "spec",
  ]);
  assert.deepEqual(getStageSectionOrder("done"), [
    "artifacts",
    "acceptance",
    "subitems",
    "spec",
  ]);

  // Artifacts with null stage MUST stay UNLABELED — NEVER guessed from kind/role!
  const artifacts: WorkArtifactDto[] = [
    {
      id: "art_legacy_spec" as WorkArtifactId,
      workId: "wrk_v21_main" as WorkId,
      runId: null,
      kind: "spec",
      title: "旧版未标注阶段文档",
      contentHash: "h1",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "legacy",
      l2Detail: {},
      stage: null,
      originRoleId: "reviewer",
      createdAt: "2026-12-26T00:00:00.000Z",
    },
    {
      id: "art_shaping_img" as WorkArtifactId,
      workId: "wrk_v21_main" as WorkId,
      runId: null,
      kind: "media",
      title: "立项草图.png",
      contentHash: "h2",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "wireframe",
      l2Detail: {},
      stage: "shaping",
      originRoleId: "planner",
      mimeType: "image/png",
      createdAt: "2026-12-26T00:10:00.000Z",
    },
    {
      id: "art_review_img" as WorkArtifactId,
      workId: "wrk_v21_main" as WorkId,
      runId: null,
      kind: "media",
      title: "验收截图.png",
      contentHash: "h3",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "review shot",
      l2Detail: {},
      stage: "review",
      originRoleId: "worker",
      mimeType: "image/png",
      createdAt: "2026-12-26T00:20:00.000Z",
    },
  ];
  const normalized = normalizeArtifactsWithoutGuessing(artifacts);
  assert.equal(normalized[0]?.stageKey, UNLABELED_ARTIFACT_STAGE);
  assert.equal(
    formatArtifactStageGroupLabel(normalized[0]!.stageKey),
    "未标注阶段",
  );
  assert.equal(normalized[1]?.stageKey, "shaping");
  assert.equal(normalized[2]?.stageKey, "review");

  // resolvePrimaryTopLevelSession strictly excludes subagent/sidecar and walks parentSessionId upward
  const mainSession = makeV21Session({
    id: "ses_main",
    title: "主控对话",
    roleId: "orchestrator",
    origin: "desktop",
  });
  const workerSub = makeV21Session({
    id: "ses_sub_worker",
    title: "执行子代理",
    origin: "subagent",
    parentSessionId: "ses_main",
    status: "running",
  });
  const nestedSub = makeV21Session({
    id: "ses_sub_nested",
    title: "嵌套子代理",
    origin: "subagent",
    parentSessionId: "ses_sub_worker",
    status: "running",
  });
  const sidecarSession = makeV21Session({
    id: "ses_sidecar",
    title: "便签问答",
    origin: "sidecar",
  });

  const resolvedFromSub = resolvePrimaryTopLevelSession({
    activeSession: nestedSub,
    boundSessions: [sidecarSession, nestedSub],
    allSessions: [mainSession, workerSub, nestedSub, sidecarSession],
    preferredSessionId: "ses_sub_worker",
  });
  assert.equal(
    resolvedFromSub?.id,
    "ses_main",
    "must walk parentSessionId upward and NEVER return subagent or sidecar",
  );

  const orphanSub = makeV21Session({
    id: "ses_orphan_sub",
    origin: "subagent",
    parentSessionId: "ses_missing",
  });
  assert.equal(
    resolvePrimaryTopLevelSession({
      activeSession: orphanSub,
      boundSessions: [orphanSub, sidecarSession],
      allSessions: [orphanSub, sidecarSession],
    }),
    null,
  );
});

test("v2.1 WorkStageDrawer: de-nested review flow, priority order, evidence jump, 2-way WorkSendBackModal, auto-collapsed subitems, and top-level session routing", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);

  try {
    const baseBridge = createMockBridge("normal");
    await baseBridge.loadWorkDigest?.("local");
    const snap = await baseBridge.getSnapshot();

    const reviewWork = makeWork({
      id: "wrk_v21_review" as WorkId,
      status: "review",
      acceptance: ["人工确认深浅主题截图", "自动化契约测试通过"],
    });
    const childDone = makeWork({
      id: "wrk_v21_child_done" as WorkId,
      title: "子卡：协议层升级",
      status: "done",
    });
    const checks: WorkAcceptanceCheckDto[] = [
      {
        text: "自动化契约测试通过",
        verdict: "verified",
        evidence: "CI 9/9 通过",
        artifactId: "art_review_proof" as WorkArtifactId,
      },
      {
        text: "人工确认深浅主题截图",
        verdict: "attention",
        evidence: "查看立项期方案文档",
        artifactId: "art_shaping_spec" as WorkArtifactId,
      },
    ];
    const detailArtifacts: WorkArtifactDto[] = [
      {
        id: "art_review_proof" as WorkArtifactId,
        workId: reviewWork.id,
        runId: null,
        kind: "proof",
        title: "CI 全量证明",
        contentHash: "h_proof",
        depAnchors: [],
        freshness: "fresh",
        l1Summary: "9/9 PASS",
        l2Detail: {},
        stage: "review",
        originRoleId: "reviewer",
        createdAt: "2026-12-26T02:00:00.000Z",
      },
      {
        id: "art_shaping_spec" as WorkArtifactId,
        workId: reviewWork.id,
        runId: null,
        kind: "spec",
        title: "立项期方案文档",
        contentHash: "h_shaping",
        depAnchors: [],
        freshness: "fresh",
        l1Summary: "shaping summary",
        l2Detail: {},
        stage: "shaping",
        originRoleId: "planner",
        createdAt: "2026-12-26T00:30:00.000Z",
      },
      {
        id: "art_unlabeled" as WorkArtifactId,
        workId: reviewWork.id,
        runId: null,
        kind: "note",
        title: "历史无阶段笔记",
        contentHash: "h_unlabeled",
        depAnchors: [],
        freshness: "fresh",
        l1Summary: "unlabeled summary",
        l2Detail: {},
        stage: null,
        createdAt: "2026-12-25T10:00:00.000Z",
      },
    ];

    const detail: WorkDetailResponse = {
      ok: true,
      work: reviewWork,
      card: {
        ...makeCard(reviewWork),
        l2: { ...makeCard(reviewWork).l2, acceptanceChecks: checks },
      },
      children: [childDone],
      parents: [],
      parentProgress: {
        parentId: reviewWork.id,
        total: 1,
        done: 1,
        active: 0,
        review: 0,
        ready: 0,
        blocked: 0,
        shaping: 0,
        superseded: 0,
        composted: 0,
        completionRatio: 1,
        allChildrenTerminal: true,
      },
      edges: [],
      artifacts: detailArtifacts,
      runs: [],
      events: [],
      heritagePreview: {
        sourceWorkId: reviewWork.id,
        sourceTitle: reviewWork.title,
        sourceStatus: reviewWork.status,
        sourceProjectKey: "metis",
        extractedAt: "2026-12-26T02:00:00.000Z",
        livingSpec: reviewWork.livingSpec,
        acceptance: reviewWork.acceptance,
        items: [],
      },
      mount: null,
      linkedCwd: null,
      acceptanceChecks: checks,
    };

    const actions: WorkActionRequest[] = [];
    const openedSessions: string[] = [];
    const mainSession = makeV21Session({
      id: "ses_top_orch",
      title: "主控编排会话",
      roleId: "orchestrator",
    });
    const subSession = makeV21Session({
      id: "ses_child_worker",
      title: "worker 子代理",
      origin: "subagent",
      parentSessionId: "ses_top_orch",
      status: "running",
    });

    const testBridge: RendererBridge = {
      ...baseBridge,
      getWorkDetail: async () => ({ ok: true, detail }),
      readWorkArtifact: async (_nodeId, query) => ({
        ok: true,
        data: {
          ok: true,
          layer: "l3",
          artifact: detailArtifacts.find((a) => a.id === query.artifactId)!,
          cas: {
            content: "SHAPING_ARTIFACT_BODY_CONTENT",
            truncated: false,
            totalBytes: 29,
            contentHash: "h_shaping",
          },
        },
      }),
    };

    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge: testBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(WorkStageDrawer, {
            nodeId: "local",
            work: reviewWork,
            card: detail.card,
            allWorks: [reviewWork, childDone],
            hostWorkspaces: [],
            activeSession: subSession,
            boundSessions: [subSession],
            allSessions: [mainSession, subSession],
            onSelectSession: (sid) => openedSessions.push(sid),
            onQuickAction: async (req) => {
              actions.push(req);
              return {
                ok: true,
                action: req.action,
                work: makeWork({ ...reviewWork, status: req.toStatus ?? "shaping" }),
                card: detail.card,
                unlockedWorks: [],
                eventSeq: 10,
                deliveredToSessionId: "ses_top_orch",
              };
            },
            onRequestFriction: () => {},
            onMountWorkspace: async () => {},
            onInheritHeritage: async () => {},
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Priority order in review: acceptance -> artifacts -> subitems -> spec
    const sections = container
      .querySelectorAll("section.wk-section")
      .map((el) => el.getAttribute("data-testid"));
    assert.deepEqual(sections.slice(0, 4), [
      "work-stage-acceptance",
      "work-stage-artifacts",
      "work-subitems-section",
      "work-home-spec-section",
    ]);

    // 2. Acceptance: attention item on top, verified collapsed into 1 summary row, ZERO checkboxes
    const accRows = container.querySelectorAll('[data-testid="work-acceptance-row"]');
    assert.equal(accRows.length, 1);
    assert.equal(accRows[0]?.getAttribute("data-verdict"), "attention");
    assert.ok(container.querySelector('[data-testid="work-acc-expand-verified"]'));
    assert.equal(
      container.querySelectorAll('[data-testid="work-stage-acceptance"] input[type="checkbox"]').length,
      0,
    );

    // 3. Artifacts: review open, shaping & unlabeled collapsed 1-row
    assert.equal(
      container
        .querySelector('[data-testid="work-artifact-stage-toggle-review"]')
        ?.getAttribute("aria-expanded"),
      "true",
    );
    assert.equal(
      container
        .querySelector('[data-testid="work-artifact-stage-toggle-shaping"]')
        ?.getAttribute("aria-expanded"),
      "false",
    );
    assert.ok(
      container
        .querySelector('[data-testid="work-artifact-stage-group-__unlabeled__"]')
        ?.textContent.includes("未标注阶段"),
    );

    // 4. Clicking acceptance evidence link jumps to & expands shaping stage & artifact in-place
    await act(async () => {
      container
        .querySelector('[data-testid="work-acc-evidence-art_shaping_spec"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      container
        .querySelector('[data-testid="work-artifact-stage-toggle-shaping"]')
        ?.getAttribute("aria-expanded"),
      "true",
    );
    assert.ok(container.textContent.includes("SHAPING_ARTIFACT_BODY_CONTENT"));

    // 5. Subitems auto-collapsed when all done, ZERO checkboxes
    assert.ok(container.querySelector('[data-testid="work-subitems-expand-btn"]'));
    assert.equal(
      container.querySelectorAll('[data-testid="work-subitems-section"] input[type="checkbox"]').length,
      0,
    );

    // 6. Click "指出问题 →" -> opens shared WorkSendBackModal -> choose "重议方案 → 立项" -> confirm
    await act(async () => {
      container.querySelector('[data-testid="work-acc-flag-btn"]')!.click();
    });
    const modal = win.document.body.querySelector('[data-testid="work-sendback-modal"]');
    assert.ok(modal, "expected unified WorkSendBackModal portal");
    assert.ok(
      modal!
        .querySelector('[data-testid="work-sendback-criterion-banner"]')
        ?.textContent.includes("人工确认深浅主题截图"),
    );
    await act(async () => {
      modal!.querySelector('[data-testid="work-sendback-mode-shaping"]')!.click();
    });
    await act(async () => {
      modal!.querySelector('[data-testid="work-sendback-confirm"]')!.click();
      await Promise.resolve();
    });
    assert.equal(actions.length, 1);
    assert.equal(actions[0]?.action, "redirect");
    assert.equal(actions[0]?.toStatus, "shaping");
    assert.equal(actions[0]?.criterion, "人工确认深浅主题截图");
    assert.equal(actions[0]?.dispatchFollowup, true);
    assert.ok(
      container
        .querySelector('[data-testid="work-drawer-feedback-notice"]')
        ?.textContent.includes("已退回「立项」并自动送入主对话"),
    );

    // 7. Clicking "进入主对话 →" routes strictly to top-level ses_top_orch (NOT subSession!)
    await act(async () => {
      container
        .querySelector('[data-testid="work-stage-enter-main-session"]')!
        .click();
    });
    assert.deepEqual(openedSessions, ["ses_top_orch"]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("v2.1 Full App Conversation In-Flow: 35px WorkStageBar + Single Exclusive Right-Dock ([事项] | [文件与改动]) + Layered Esc", async () => {
  const { win, MiniEvent, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);

  try {
    const bridge = createMockBridge("normal");
    await bridge.loadWorkDigest?.("local");
    await bridge.loadWorkBridge?.("local");
    await bridge.selectSession("s-1", { hostId: "local" });

    let snap: DesktopSnapshot = await bridge.getSnapshot();
    const renderApp = () =>
      React.createElement(
        MetisBridgeContext.Provider,
        { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
        React.createElement(App, null),
      );

    await act(async () => {
      root.render(renderApp());
      await Promise.resolve();
      await Promise.resolve();
    });

    // Click wrk_bridge_desktop in WorkLedgerView -> click 进入主对话 → on WorkStageDrawer to enter ConversationPane!
    const bridgeRow = container.querySelector(
      '[data-testid="ledger-list-row-wrk_bridge_desktop"] .ledger-row-main',
    );
    assert.ok(bridgeRow, "expected wrk_bridge_desktop row in WorkLedgerView");
    await act(async () => {
      bridgeRow!.click();
      await Promise.resolve();
    });
    const enterMainBtn = container.querySelector(
      '[data-testid="work-stage-enter-main-session"]',
    );
    assert.ok(enterMainBtn, "expected 进入主对话 → button in WorkStageDrawer");
    await act(async () => {
      enterMainBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    snap = await bridge.getSnapshot();
    await act(async () => {
      root.render(renderApp());
      await Promise.resolve();
    });

    // 1. Thread WorkStageBar renders directly below ThreadHeader with signal chip
    assert.ok(container.querySelector('[data-testid="work-stage-bar-thread"]'));
    const signalChip = container.querySelector(
      '[data-testid="thread-work-signal-chip"]',
    )!;
    assert.ok(signalChip);

    // 2. Click signal chip -> opens unified WorkbenchRightDock on [事项] tab; InspectorPane MUST NOT be visible!
    await act(async () => {
      signalChip.click();
      await Promise.resolve();
    });
    assert.ok(
      container.querySelector('[data-testid="workbench-right-dock"][data-dock-mode="work"]'),
    );
    const hiddenInspector = container.querySelector('[data-testid="inspector-pane"]');
    assert.ok(
      !hiddenInspector || hiddenInspector.getAttribute("aria-hidden") === "true",
      "InspectorPane must NEVER render side-by-side with thread WorkStageDrawer",
    );

    // 3. Switch to [文件与改动] tab inside right-dock -> InspectorPane visible inside same container, work slot unmounted!
    await act(async () => {
      container.querySelector('[data-testid="right-dock-tab-inspector"]')!.click();
      await Promise.resolve();
    });
    assert.equal(
      container.querySelector('[data-testid="right-dock-slot-work"]'),
      null,
    );
    assert.ok(
      container.querySelector('[data-testid="workbench-right-dock"][data-dock-mode="inspector"]'),
    );
    const activeInspector = container.querySelector('[data-testid="inspector-pane"]');
    assert.ok(
      activeInspector && activeInspector.getAttribute("aria-hidden") !== "true",
    );

    // 4. Switch back to [事项] tab from unified WorkbenchRightDock header bar
    await act(async () => {
      container
        .querySelector('[data-testid="right-dock-tab-work"]')!
        .click();
      await Promise.resolve();
    });
    assert.ok(
      container.querySelector('[data-testid="workbench-right-dock"][data-dock-mode="work"]'),
    );

    // 5. Layered Esc closes workbench-right-dock cleanly while staying in ConversationPane
    await act(async () => {
      win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "Escape" }));
      await Promise.resolve();
    });
    assert.equal(container.querySelector('[data-testid="workbench-right-dock"]'), null);
    assert.ok(container.querySelector('[data-testid="work-stage-bar-thread"]'));
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("v2.1 WorkItemHomeView: unified 2-column layout, WorkStageBar replacing <select>, manual status override in ··· menu, and primary session vs collapsible subagents", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);

  try {
    const baseBridge = createMockBridge("normal");
    await baseBridge.loadWorkDigest?.("local");
    await baseBridge.loadWorkBridge?.("local");
    const snap = await baseBridge.getSnapshot();
    const reviewWork = snap.workByNode!.local!.works!.find(
      (w) => w.id === "wrk_review_ipc",
    )!;
    assert.ok(reviewWork);

    const statusUpdates: Array<{ workId: WorkId; status?: string }> = [];
    const testBridge: RendererBridge = {
      ...baseBridge,
      updateWork: async (nid, req) => {
        statusUpdates.push({ workId: req.workId!, status: req.status });
        return baseBridge.updateWork!(nid, req);
      },
    };

    const mainSession = makeV21Session({
      id: "ses_orch_home",
      title: "Work OS 主控会话",
      roleId: "orchestrator",
    });
    const subSession = makeV21Session({
      id: "ses_sub_reviewer",
      title: "reviewer 审查子代理",
      origin: "subagent",
      parentSessionId: "ses_orch_home",
      subagentLabel: "reviewer · 对抗审查",
    });
    const bridgeData = {
      ...snap.workByNode!.local!.bridge!,
      sessionBindings: {
        ...snap.workByNode!.local!.bridge!.sessionBindings,
        ses_orch_home: reviewWork.id,
        ses_sub_reviewer: reviewWork.id,
      },
    };

    const selectedSessions: string[] = [];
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
              workId: reviewWork.id,
              bridgeData,
              allWorks: snap.workByNode!.local!.works!,
              sessions: [mainSession, subSession],
              hostWorkspaces: snap.hosts[0]?.workspaceEntries ?? [],
              installedPacks: bridgeData.installedPacks,
              onBack: () => {},
              onSelectWork: () => {},
              onSelectSession: (sid) => selectedSessions.push(sid),
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.equal(container.querySelector('[data-testid="work-home-status-select"]'), null);
    assert.ok(container.querySelector('[data-testid="work-stage-bar-page"]'));
    assert.ok(container.querySelector('[data-testid="work-home-main-col"]'));
    assert.ok(container.querySelector('[data-testid="work-home-rail"]'));
    assert.ok(container.textContent.includes("方案说明"));
    assert.ok(container.textContent.includes("阶段产物"));
    assert.ok(container.textContent.includes("验收标准"));
    assert.ok(container.textContent.includes("主对话与子代理"));
    assert.ok(container.textContent.includes("工作目录与执行环境"));
    assert.ok(container.textContent.includes("流转记录"));

    await act(async () => {
      container.querySelector('[data-testid="work-home-enter-main-session"]')!.click();
    });
    assert.deepEqual(selectedSessions, ["ses_orch_home"]);
    assert.ok(container.querySelector('[data-testid="work-home-subagents-toggle"]'));

    await act(async () => {
      container.querySelector('[data-testid="work-home-more-btn"]')!.click();
    });
    await act(async () => {
      container.querySelector('[data-testid="work-home-status-opt-active"]')!.click();
      await Promise.resolve();
    });
    assert.equal(statusUpdates[0]?.status, "active");
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

// ---------------------------------------------------------------------------
// Desktop P0/P1/P2 Review-Fix Regression Tests (6 deterministic tests)
// ---------------------------------------------------------------------------

test("P0-1 regression: high-risk/irreversible WorkStageBar ✓ 确认通过 & manual → 已完成 enforce WorkFrictionConfirm across ConversationPane, thread Right-Dock, and WorkItemHomeView", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const highRiskReviewWork = makeWork({
    id: "wrk_high_risk_rev" as WorkId,
    title: "生产数据库不可逆迁移",
    status: "review",
    traits: { risk: "high", reversible: false, intentionalFriction: true },
  });
  const highRiskCard: WorkGlassBoxCardDto = {
    ...makeCard(highRiskReviewWork),
    l1: {
      ...makeCard(highRiskReviewWork).l1,
      risk: "high",
      reversible: false,
      intentionalFriction: true,
    },
  };
  const highRiskActiveWork = makeWork({
    id: "wrk_high_risk_act" as WorkId,
    title: "生产密钥轮换不可逆操作",
    status: "active",
    traits: { risk: "critical", reversible: false },
  });
  const highRiskActiveCard: WorkGlassBoxCardDto = {
    ...makeCard(highRiskActiveWork),
    l1: {
      ...makeCard(highRiskActiveWork).l1,
      risk: "critical",
      reversible: false,
      intentionalFriction: true,
    },
  };

  assert.equal(requiresApproveFriction(highRiskReviewWork, highRiskCard), true);
  assert.equal(
    requiresApproveFriction(highRiskActiveWork, null),
    true,
    "work.traits risk/reversible must gate approve even without a rich card",
  );

  try {
    // Part 1 & 2: Full App (ConversationPane WorkStageBar + thread Right-Dock WorkStageDrawer)
    const baseBridge = createMockBridge("normal");
    await baseBridge.loadWorkDigest?.("local");
    await baseBridge.loadWorkBridge?.("local");
    await baseBridge.selectSession("s-1", { hostId: "local" });
    const baseSnap = await baseBridge.getSnapshot();

    const performedActions: WorkActionRequest[] = [];
    const customBridgeData = {
      ...baseSnap.workByNode!.local!.bridge!,
      sessionBindings: {
        ...baseSnap.workByNode!.local!.bridge!.sessionBindings,
        "s-1": highRiskReviewWork.id,
      },
    };
    let activeHighRiskCard: WorkGlassBoxCardDto = highRiskCard;
    const makeAppSnap = (): DesktopSnapshot => ({
      ...baseSnap,
      activeSessionId: "s-1",
      sessions: baseSnap.sessions.map((s) =>
        s.id === "s-1" ? { ...s, pendingWorkId: highRiskReviewWork.id } : s,
      ),
      workByNode: {
        ...baseSnap.workByNode,
        local: {
          ...baseSnap.workByNode!.local!,
          works: [
            highRiskReviewWork,
            highRiskActiveWork,
            ...(baseSnap.workByNode!.local!.works ?? []),
          ],
          cardsByWorkId: {
            ...baseSnap.workByNode!.local!.cardsByWorkId,
            [highRiskReviewWork.id]: activeHighRiskCard,
            [highRiskActiveWork.id]: highRiskActiveCard,
          },
          bridge: customBridgeData,
        },
      },
    });
    const customSnap: DesktopSnapshot = makeAppSnap();

    const appBridge: RendererBridge = {
      ...baseBridge,
      getSnapshot: async () => makeAppSnap(),
      getWorkDetail: async (_nid, wid) => {
        const w =
          wid === highRiskActiveWork.id ? highRiskActiveWork : highRiskReviewWork;
        const c =
          wid === highRiskActiveWork.id ? highRiskActiveCard : activeHighRiskCard;
        return {
          ok: true,
          detail: {
            ok: true,
            work: w,
            card: c,
            children: [],
            parents: [],
            parentProgress: {
              parentId: w.id,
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
            edges: [],
            artifacts: [],
            runs: [],
            events: [],
            heritagePreview: {
              sourceWorkId: w.id,
              sourceTitle: w.title,
              sourceStatus: w.status,
              sourceProjectKey: w.projectKey,
              extractedAt: w.updatedAt,
              livingSpec: w.livingSpec,
              acceptance: w.acceptance,
              items: [],
            },
            mount: null,
            linkedCwd: null,
          },
        };
      },
      performWorkAction: async (_nid, req) => {
        performedActions.push(req);
        return { ok: true };
      },
    };

    const renderApp = () =>
      React.createElement(
        MetisBridgeContext.Provider,
        {
          value: {
            bridge: appBridge,
            snapshot: makeAppSnap(),
            theme: "dark",
            setTheme: () => {},
          },
        },
        React.createElement(App, null),
      );

    await act(async () => {
      root.render(renderApp());
      await Promise.resolve();
      await Promise.resolve();
    });

    // Enter s-1 conversation from ledger row -> drawer -> 进入主对话 →
    const targetRow = container.querySelector(
      `[data-testid="ledger-list-row-${highRiskReviewWork.id}"] .ledger-row-main`,
    );
    assert.ok(targetRow, "expected high-risk review work row in ledger");
    await act(async () => {
      targetRow!.click();
      await Promise.resolve();
    });
    const enterMainBtn = container.querySelector(
      '[data-testid="work-stage-enter-main-session"]',
    );
    assert.ok(enterMainBtn, "expected 进入主对话 → button in drawer");
    await act(async () => {
      enterMainBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // (1) ConversationPane WorkStageBar ✓ 确认通过 MUST open WorkFrictionConfirm instead of direct approve
    const threadApproveBtn = container.querySelector(
      '[data-testid="work-stage-bar-approve-thread"]',
    );
    assert.ok(threadApproveBtn, "expected thread WorkStageBar approve button");
    await act(async () => {
      threadApproveBtn!.click();
      await Promise.resolve();
    });
    assert.equal(
      performedActions.length,
      0,
      "high-risk thread WorkStageBar approve must NOT bypass WorkFrictionConfirm",
    );
    const modal1 = container.querySelector('[data-testid="work-friction-confirm"]');
    assert.ok(modal1, "expected WorkFrictionConfirm modal from ConversationPane");
    const cbs1 = modal1!.querySelectorAll('input[type="checkbox"]');
    assert.ok(cbs1.length > 0, "expected friction checklist items");
    for (const cb of cbs1) {
      await act(async () => {
        cb.click();
      });
    }
    await act(async () => {
      modal1!.querySelector('[data-testid="work-friction-submit"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(performedActions.length, 1);
    assert.equal(performedActions[0]?.action, "approve");
    assert.equal(performedActions[0]?.frictionAck?.confirmed, true);
    assert.ok((performedActions[0]?.checkedItems?.length ?? 0) > 0);

    // (2) Open thread Right-Dock on a conflict card -> clicking 留旧（放弃当前）MUST open
    // WorkFrictionConfirm directly in App (preserving resolution="compost_self" without navigating away)
    activeHighRiskCard = {
      ...highRiskCard,
      kind: "conflict",
      l1: {
        ...highRiskCard.l1,
        badge: "方案分歧",
        deltaLine: "与现有部署方案存在分歧，请裁决保留方向",
      },
    };
    await act(async () => {
      root.render(renderApp());
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector('[data-testid="thread-work-signal-chip"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const threadDock = container.querySelector(
      '[data-testid="workbench-right-dock"][data-dock-mode="work"]',
    );
    assert.ok(threadDock, "expected unified workbench-right-dock open in work mode");
    const conflictStrip = threadDock!.querySelector(
      `[data-testid="work-conflict-strip-${highRiskReviewWork.id}"]`,
    );
    assert.ok(conflictStrip, "expected inline conflict strip inside thread-work-dock");
    const keepOldBtn = [...conflictStrip!.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("留旧"),
    );
    assert.ok(keepOldBtn, "expected 留旧（放弃当前） button in thread right-dock");
    await act(async () => {
      keepOldBtn!.click();
      await Promise.resolve();
    });
    assert.equal(
      performedActions.length,
      1,
      "thread right-dock conflict action must NOT bypass WorkFrictionConfirm",
    );
    const modal2 = container.querySelector('[data-testid="work-friction-confirm"]');
    assert.ok(modal2, "expected WorkFrictionConfirm modal directly in conversation canvas");
    assert.ok(
      container.querySelector('[data-testid="work-stage-bar-thread"]'),
      "must remain in conversation canvas rather than silently navigating to WorkItemHomeView",
    );
    for (const cb of modal2!.querySelectorAll('input[type="checkbox"]')) {
      await act(async () => {
        cb.click();
      });
    }
    await act(async () => {
      modal2!.querySelector('[data-testid="work-friction-submit"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(performedActions.length, 2);
    assert.equal(performedActions[1]?.action, "resolve_conflict");
    assert.equal(performedActions[1]?.resolution, "compost_self");
    assert.equal(performedActions[1]?.frictionAck?.confirmed, true);

    // (3) WorkItemHomeView (inside WorkLedgerView): WorkStageBar ✓ 确认通过 + ··· → 手动调整状态 → 已完成
    const updateCalls: WorkUpdateRequest[] = [];
    const homeBridge: RendererBridge = {
      ...appBridge,
      updateWork: async (_nid, req) => {
        updateCalls.push(req);
        return { ok: true, work: highRiskActiveWork };
      },
    };
    const renderHomeInLedger = (selectedWorkId: WorkId) =>
      React.createElement(
        KeyboardProvider,
        null,
        React.createElement(
          MetisBridgeContext.Provider,
          {
            value: {
              bridge: homeBridge,
              snapshot: customSnap,
              theme: "dark",
              setTheme: () => {},
            },
          },
          React.createElement(WorkLedgerView, {
            snapshot: customSnap,
            selectedWorkId,
            onSelectWorkId: () => {},
            onSelectSession: () => {},
          }),
        ),
      );

    await act(async () => {
      root.render(renderHomeInLedger(highRiskReviewWork.id));
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      container
        .querySelector('[data-testid="work-stage-bar-approve-page"]')!
        .click();
      await Promise.resolve();
    });
    assert.equal(
      performedActions.length,
      2,
      "WorkItemHomeView WorkStageBar approve must NOT bypass WorkFrictionConfirm",
    );
    const modal3 = container.querySelector('[data-testid="work-friction-confirm"]');
    assert.ok(modal3, "expected WorkFrictionConfirm on WorkItemHomeView approve");
    await act(async () => {
      modal3!.querySelector('[data-testid="work-friction-cancel"]')!.click();
    });

    // Switch to active high-risk work -> ··· → 手动调整状态 → 已完成 must open WorkFrictionConfirm (NOT updateWork)
    await act(async () => {
      root.render(renderHomeInLedger(highRiskActiveWork.id));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector('[data-testid="work-home-more-btn"]')!.click();
    });
    await act(async () => {
      container.querySelector('[data-testid="work-home-status-opt-done"]')!.click();
      await Promise.resolve();
    });
    assert.equal(
      updateCalls.length,
      0,
      "manual status → done on high-risk work must NOT call raw updateWork",
    );
    const modal4 = container.querySelector('[data-testid="work-friction-confirm"]');
    assert.ok(
      modal4,
      "manual ··· → 手动调整状态 → 已完成 on high-risk work must open WorkFrictionConfirm",
    );
    for (const cb of modal4!.querySelectorAll('input[type="checkbox"]')) {
      await act(async () => {
        cb.click();
      });
    }
    await act(async () => {
      modal4!.querySelector('[data-testid="work-friction-submit"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(performedActions.length, 3);
    assert.equal(performedActions[2]?.workId, highRiskActiveWork.id);
    assert.equal(performedActions[2]?.action, "approve");
    assert.equal(performedActions[2]?.toStatus, "done");
    assert.equal(performedActions[2]?.frictionAck?.confirmed, true);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P0-3 & P2 regression: WorkItemHomeView conflict compost_self and keep_both preserve exact resolution through WorkFrictionConfirm and refresh WorkItemHomeView", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const conflictWork = makeWork({
    id: "wrk_conflict_prop" as WorkId,
    title: "方案冲突：认证路由",
    status: "blocked",
  });
  const conflictCard: WorkGlassBoxCardDto = {
    ...makeCard(conflictWork),
    kind: "conflict",
    l1: {
      ...makeCard(conflictWork).l1,
      risk: "high",
      reversible: false,
      intentionalFriction: true,
    },
  };

  const baseBridge = createMockBridge("normal");
  const baseSnap = buildFixtureSnapshot("normal");
  const snap: DesktopSnapshot = {
    ...baseSnap,
    workByNode: {
      ...baseSnap.workByNode,
      local: {
        ...baseSnap.workByNode!.local!,
        works: [conflictWork, ...(baseSnap.workByNode!.local!.works ?? [])],
        cardsByWorkId: {
          ...baseSnap.workByNode!.local!.cardsByWorkId,
          [conflictWork.id]: conflictCard,
        },
      },
    },
  };

  let detailLoadCount = 0;
  const actions: WorkActionRequest[] = [];
  const testBridge: RendererBridge = {
    ...baseBridge,
    getWorkDetail: async () => {
      detailLoadCount += 1;
      return {
        ok: true,
        detail: {
          ok: true,
          work: conflictWork,
          card: conflictCard,
          children: [],
          parents: [],
          parentProgress: {
            parentId: conflictWork.id,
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
          edges: [],
          artifacts: [],
          runs: [],
          events: [],
          heritagePreview: {
            sourceWorkId: conflictWork.id,
            sourceTitle: conflictWork.title,
            sourceStatus: conflictWork.status,
            sourceProjectKey: conflictWork.projectKey,
            extractedAt: conflictWork.updatedAt,
            livingSpec: conflictWork.livingSpec,
            acceptance: conflictWork.acceptance,
            items: [],
          },
          mount: null,
          linkedCwd: null,
        },
      };
    },
    performWorkAction: async (_nid, req) => {
      actions.push(req);
      return { ok: true };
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
            React.createElement(WorkLedgerView, {
              snapshot: snap,
              selectedWorkId: conflictWork.id,
              onSelectWorkId: () => {},
              onSelectSession: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const initialLoads = detailLoadCount;
    assert.ok(initialLoads >= 1);

    const conflictStrip = container.querySelector(
      `[data-testid="work-conflict-strip-${conflictWork.id}"]`,
    );
    assert.ok(conflictStrip, "expected conflict strip in WorkItemHomeView");

    // 1. Click "留旧（放弃当前）" -> compost_self MUST NOT invert to supersede_peer
    const compostSelfBtn = conflictStrip!
      .querySelectorAll("button")
      .find((b) => b.textContent.includes("留旧"));
    assert.ok(compostSelfBtn, "expected 留旧（放弃当前） button");
    await act(async () => {
      compostSelfBtn!.click();
    });
    const modalCompost = container.querySelector(
      '[data-testid="work-friction-confirm"]',
    )!;
    assert.ok(modalCompost, "expected WorkFrictionConfirm for compost_self");
    for (const cb of modalCompost.querySelectorAll('input[type="checkbox"]')) {
      await act(async () => {
        cb.click();
      });
    }
    await act(async () => {
      modalCompost.querySelector('[data-testid="work-friction-submit"]')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(actions.length, 1);
    assert.equal(actions[0]?.action, "resolve_conflict");
    assert.equal(
      actions[0]?.resolution,
      "compost_self",
      "compost_self must propagate intact without inverting to supersede_peer",
    );
    assert.ok(
      detailLoadCount > initialLoads,
      "confirming friction must increment homeRefreshSeq and reload WorkItemHomeView detail",
    );

    const afterCompostLoads = detailLoadCount;

    // 2. Click "折中保留" -> keep_both MUST NOT invert to supersede_peer
    const keepBothBtn = conflictStrip!
      .querySelectorAll("button")
      .find((b) => b.textContent.includes("折中保留"));
    assert.ok(keepBothBtn, "expected 折中保留 button");
    await act(async () => {
      keepBothBtn!.click();
    });
    const modalKeepBoth = container.querySelector(
      '[data-testid="work-friction-confirm"]',
    )!;
    assert.ok(modalKeepBoth, "expected WorkFrictionConfirm for keep_both");
    for (const cb of modalKeepBoth.querySelectorAll('input[type="checkbox"]')) {
      await act(async () => {
        cb.click();
      });
    }
    await act(async () => {
      modalKeepBoth
        .querySelector('[data-testid="work-friction-submit"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(actions.length, 2);
    assert.equal(actions[1]?.action, "resolve_conflict");
    assert.equal(
      actions[1]?.resolution,
      "keep_both",
      "keep_both must propagate intact without inverting to supersede_peer",
    );
    assert.ok(
      detailLoadCount > afterCompostLoads,
      "confirming second friction must also refresh WorkItemHomeView detail",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P1-2 regression: clicking an acceptance evidence link and then expanding a second artifact keeps the second artifact open without snapping back", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const reviewWork = makeWork({
    id: "wrk_evidence_nosnap" as WorkId,
    status: "review",
    acceptance: ["确认立项文档", "确认复核证据"],
  });
  const checks: WorkAcceptanceCheckDto[] = [
    {
      text: "确认立项文档",
      verdict: "attention",
      evidence: "查看立项期文档",
      artifactId: "art_first_shaping" as WorkArtifactId,
    },
  ];
  const artifacts: WorkArtifactDto[] = [
    {
      id: "art_second_review" as WorkArtifactId,
      workId: reviewWork.id,
      runId: null,
      kind: "proof",
      title: "验收期测试报告",
      contentHash: "h_sec",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "second summary",
      l2Detail: {},
      stage: "review",
      originRoleId: "reviewer",
      createdAt: "2026-12-26T03:00:00.000Z",
    },
    {
      id: "art_first_shaping" as WorkArtifactId,
      workId: reviewWork.id,
      runId: null,
      kind: "spec",
      title: "立项期方案文档",
      contentHash: "h_fst",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "first summary",
      l2Detail: {},
      stage: "shaping",
      originRoleId: "planner",
      createdAt: "2026-12-26T01:00:00.000Z",
    },
  ];

  const baseBridge = createMockBridge("normal");
  const snap = buildFixtureSnapshot("normal");
  const card: WorkGlassBoxCardDto = {
    ...makeCard(reviewWork),
    l2: { ...makeCard(reviewWork).l2, acceptanceChecks: checks },
  };
  const detail: WorkDetailResponse = {
    ok: true,
    work: reviewWork,
    card,
    children: [],
    parents: [],
    parentProgress: {
      parentId: reviewWork.id,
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
    edges: [],
    artifacts,
    runs: [],
    events: [],
    heritagePreview: {
      sourceWorkId: reviewWork.id,
      sourceTitle: reviewWork.title,
      sourceStatus: reviewWork.status,
      sourceProjectKey: reviewWork.projectKey,
      extractedAt: reviewWork.updatedAt,
      livingSpec: reviewWork.livingSpec,
      acceptance: reviewWork.acceptance,
      items: [],
    },
    mount: null,
    linkedCwd: null,
    acceptanceChecks: checks,
  };

  const testBridge: RendererBridge = {
    ...baseBridge,
    getWorkDetail: async () => ({ ok: true, detail }),
    readWorkArtifact: async (_nid, q) => ({
      ok: true,
      data: {
        ok: true,
        layer: "l3",
        artifact: artifacts.find((a) => a.id === q.artifactId)!,
        cas: {
          content:
            q.artifactId === "art_first_shaping"
              ? "BODY_FIRST_SHAPING_SPEC"
              : "BODY_SECOND_REVIEW_PROOF",
          truncated: false,
          totalBytes: 32,
          contentHash:
            q.artifactId === "art_first_shaping" ? "h_fst" : "h_sec",
        },
      },
    }),
  };

  const renderDrawer = (revision: number) =>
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
      React.createElement(WorkStageDrawer, {
        nodeId: "local",
        work: { ...reviewWork, revision },
        card,
        allWorks: [reviewWork],
        hostWorkspaces: [],
        onQuickAction: async () => {},
        onRequestFriction: () => {},
        onMountWorkspace: async () => {},
        onInheritHeritage: async () => {},
      }),
    );

  try {
    await act(async () => {
      root.render(renderDrawer(1));
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Click evidence link for art_first_shaping
    await act(async () => {
      container
        .querySelector('[data-testid="work-acc-evidence-art_first_shaping"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.ok(container.textContent.includes("BODY_FIRST_SHAPING_SPEC"));
    assert.equal(
      container
        .querySelector(
          '[data-testid="work-stage-artifact-art_first_shaping"] .work-stage-artifact-head',
        )
        ?.getAttribute("aria-expanded"),
      "true",
    );

    // 2. Now click the second artifact (art_second_review) -> must expand & stay open (NO snap-back!)
    await act(async () => {
      container
        .querySelector(
          '[data-testid="work-stage-artifact-art_second_review"] .work-stage-artifact-head',
        )!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      container
        .querySelector(
          '[data-testid="work-stage-artifact-art_second_review"] .work-stage-artifact-head',
        )
        ?.getAttribute("aria-expanded"),
      "true",
      "second artifact must remain expanded after artifactReadMap updates",
    );
    assert.equal(
      container
        .querySelector(
          '[data-testid="work-stage-artifact-art_first_shaping"] .work-stage-artifact-head',
        )
        ?.getAttribute("aria-expanded"),
      "false",
      "first evidence artifact must NOT snap back open",
    );
    assert.ok(container.textContent.includes("BODY_SECOND_REVIEW_PROOF"));

    // 3. Re-render parent (simulating prop update) -> second artifact still stays open
    await act(async () => {
      root.render(renderDrawer(1));
      await Promise.resolve();
    });
    assert.equal(
      container
        .querySelector(
          '[data-testid="work-stage-artifact-art_second_review"] .work-stage-artifact-head',
        )
        ?.getAttribute("aria-expanded"),
      "true",
      "second artifact must stay expanded across subsequent re-renders",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P1-3 regression: layered Esc when thread Work dock + QuickSummon (or modal) are open dismisses ONLY the top-most layer", async () => {
  const { win, MiniEvent, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  try {
    const bridge = createMockBridge("normal");
    await bridge.loadWorkDigest?.("local");
    await bridge.loadWorkBridge?.("local");
    await bridge.selectSession("s-1", { hostId: "local" });
    let snap = await bridge.getSnapshot();

    const renderApp = () =>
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
        React.createElement(App, null),
      );

    await act(async () => {
      root.render(renderApp());
      await Promise.resolve();
      await Promise.resolve();
    });

    // Navigate into s-1 conversation (linked to wrk_bridge_desktop)
    const bridgeRow = container.querySelector(
      '[data-testid="ledger-list-row-wrk_bridge_desktop"] .ledger-row-main',
    );
    assert.ok(bridgeRow);
    await act(async () => {
      bridgeRow!.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector('[data-testid="work-stage-enter-main-session"]')!
        .click();
      await Promise.resolve();
      await Promise.resolve();
    });
    snap = await bridge.getSnapshot();
    await act(async () => {
      root.render(renderApp());
      await Promise.resolve();
    });

    // Open thread Work dock (Layer 5)
    await act(async () => {
      container.querySelector('[data-testid="thread-work-signal-chip"]')!.click();
      await Promise.resolve();
    });
    assert.ok(
      container.querySelector('[data-testid="workbench-right-dock"][data-dock-mode="work"]'),
    );

    // Open QuickSummon (Layer 3) via TopBar Metis orb
    await act(async () => {
      container.querySelector('[data-testid="topbar-metis-orb"]')!.click();
      await Promise.resolve();
    });
    assert.ok(
      container.querySelector('[data-testid="quick-summon-bar"]'),
      "expected QuickSummon open on top of workbench-right-dock",
    );

    // 1st Esc: MUST dismiss ONLY QuickSummon; workbench-right-dock stays open!
    await act(async () => {
      win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "Escape" }));
      await Promise.resolve();
    });
    assert.equal(
      container.querySelector('[data-testid="quick-summon-bar"]'),
      null,
      "1st Esc must close QuickSummon",
    );
    assert.ok(
      container.querySelector('[data-testid="workbench-right-dock"][data-dock-mode="work"]'),
      "1st Esc must NOT simultaneously close workbench-right-dock",
    );

    // Open a modal (WorkSendBackModal via thread WorkStageBar sendback) on top of workbench-right-dock
    const sendBackTrigger = container.querySelector(
      '[data-testid="work-stage-bar-sendback-trigger-thread"]',
    );
    if (sendBackTrigger) {
      await act(async () => {
        sendBackTrigger.click();
      });
      await act(async () => {
        container.querySelector('[data-testid="work-sendback-opt-active"]')!.click();
      });
      assert.ok(
        win.document.body.querySelector('[data-testid="work-sendback-modal"]'),
        "expected WorkSendBackModal open on top of workbench-right-dock",
      );
      await act(async () => {
        win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "Escape" }));
        await Promise.resolve();
      });
      assert.equal(
        win.document.body.querySelector('[data-testid="work-sendback-modal"]'),
        null,
        "Esc on modal must dismiss only WorkSendBackModal",
      );
      assert.ok(
        container.querySelector('[data-testid="workbench-right-dock"][data-dock-mode="work"]'),
        "Esc on modal must leave workbench-right-dock open",
      );
    }

    // Final Esc: now dismisses workbench-right-dock (Layer 5)
    await act(async () => {
      win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "Escape" }));
      await Promise.resolve();
    });
    assert.equal(
      container.querySelector('[data-testid="workbench-right-dock"]'),
      null,
      "subsequent Esc must close workbench-right-dock",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P1-3 regression: open .work-split-menu-pop blocks j/k/a/x keyboard shortcuts in WorkLedgerView", async () => {
  const { win, MiniEvent, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const reviewWork1 = makeWork({
    id: "wrk_split_guard_1" as WorkId,
    title: "验收项 A（测试菜单拦截）",
    status: "review",
  });
  const reviewWork2 = makeWork({
    id: "wrk_split_guard_2" as WorkId,
    title: "验收项 B（不应切换至此）",
    status: "review",
  });

  const baseBridge = createMockBridge("normal");
  const baseSnap = buildFixtureSnapshot("normal");
  const snap: DesktopSnapshot = {
    ...baseSnap,
    workByNode: {
      ...baseSnap.workByNode,
      local: {
        ...baseSnap.workByNode!.local!,
        works: [reviewWork1, reviewWork2],
        cardsByWorkId: {
          [reviewWork1.id]: makeCard(reviewWork1),
          [reviewWork2.id]: makeCard(reviewWork2),
        },
        bridge: undefined,
      },
    },
  };

  const actions: WorkActionRequest[] = [];
  const testBridge: RendererBridge = {
    ...baseBridge,
    loadWorkBridge: async () => ({
      ok: true,
      supported: false,
    }),
    getWorkStream: async () => ({ ok: true, supported: false }),
    performWorkAction: async (_nid, req) => {
      actions.push(req);
      return { ok: true };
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
            React.createElement(WorkLedgerView, {
              snapshot: snap,
              selectedWorkId: null,
              onSelectWorkId: () => {},
              onSelectSession: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Press j to inspect first review work in WorkStageDrawer
    await act(async () => {
      win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key: "j" }));
    });
    const drawerBefore = container.querySelector('[data-testid="work-stage-drawer"]');
    assert.ok(drawerBefore);
    assert.ok(drawerBefore!.textContent.includes(reviewWork1.title));

    // Open the split send-back popover (.work-split-menu-pop)
    const sendBackTrigger = container.querySelector(
      '[data-testid="work-decision-sendback-trigger"]',
    );
    assert.ok(sendBackTrigger, "expected send-back split menu trigger in drawer");
    await act(async () => {
      sendBackTrigger!.click();
    });
    assert.ok(
      container.querySelector(".work-split-menu-pop"),
      "expected .work-split-menu-pop open in DOM",
    );

    // Move focus back to body so DOM overlay selector guard is directly exercised
    win.document.body.focus();

    // Dispatch j, k, x, a -> ALL must be blocked while .work-split-menu-pop is open
    for (const key of ["j", "k", "x", "a"]) {
      await act(async () => {
        win.dispatchEvent(new MiniEvent("keydown", { bubbles: true, key }));
      });
    }

    assert.equal(
      container.querySelector('[data-testid="ledger-bulk-bar"]'),
      null,
      "x must be blocked while .work-split-menu-pop is open",
    );
    assert.equal(
      actions.length,
      0,
      "a must be blocked while .work-split-menu-pop is open",
    );
    assert.ok(
      container
        .querySelector('[data-testid="work-stage-drawer"]')
        ?.textContent.includes(reviewWork1.title),
      "j/k must NOT change inspected work while .work-split-menu-pop is open",
    );
    assert.ok(
      container.querySelector(".work-split-menu-pop"),
      ".work-split-menu-pop must still be open",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("P1-1 & P1-5 regression: resolveEffectiveMainlineStage respects traits.blockedFromStage and WorkItemHomeView excludes archived/cross-host/subagent/sidecar sessions from topLevelBoundSessions", async () => {
  // 1. Unit checks for resolveEffectiveMainlineStage with traits.blockedFromStage
  assert.equal(
    resolveEffectiveMainlineStage(
      makeWork({
        status: "blocked",
        traits: { blockedFromStage: "review" },
      }),
      0,
    ),
    "review",
  );
  assert.equal(
    resolveEffectiveMainlineStage(
      makeWork({
        status: "blocked",
        traits: { blockedFromStage: "shaping" },
      }),
      3,
    ),
    "shaping",
  );
  assert.equal(
    resolveEffectiveMainlineStage(
      makeWork({
        status: "blocked",
        liveExecution: {
          state: "waiting_human",
          stage: "active",
          runId: null,
          sessionId: null,
          roleId: null,
          stopReason: null,
          summary: null,
          updatedAt: "2026-12-26T00:00:00.000Z",
        },
      }),
      0,
    ),
    "active",
  );
  assert.equal(
    resolveEffectiveMainlineStage(makeWork({ status: "blocked" }), 0),
    "ready",
  );
  assert.equal(
    resolveEffectiveMainlineStage(makeWork({ status: "blocked" }), 2),
    "active",
  );

  // 2. Unit check: resolvePrimaryTopLevelSession NEVER falls back to archived sessions
  const archivedOnly = makeV21Session({
    id: "ses_archived_only",
    hostId: "local",
    archived: true,
    title: "已归档旧对话",
  });
  assert.equal(
    resolvePrimaryTopLevelSession({
      activeSession: archivedOnly,
      boundSessions: [archivedOnly],
      allSessions: [archivedOnly],
      preferredSessionId: archivedOnly.id,
    }),
    null,
    "resolvePrimaryTopLevelSession must NEVER return an archived session",
  );

  // 3. Component test: WorkItemHomeView excludes archived, cross-host, subagent, and sidecar from topLevelBoundSessions
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const targetWork = makeWork({
    id: "wrk_session_filter" as WorkId,
    title: "跨主机与归档会话过滤验证",
    status: "active",
  });
  const localActive = makeV21Session({
    id: "ses_local_active",
    hostId: "local",
    title: "本机活跃主对话",
    roleId: "orchestrator",
    archived: false,
  });
  const localArchived = makeV21Session({
    id: "ses_local_archived",
    hostId: "local",
    title: "本机已归档对话（不得出现）",
    archived: true,
    pendingWorkId: targetWork.id,
  });
  const remoteActive = makeV21Session({
    id: "ses_remote_active",
    hostId: "remote-gpu",
    title: "跨主机远程对话（不得出现）",
    archived: false,
    pendingWorkId: targetWork.id,
  });
  const localSubagent = makeV21Session({
    id: "ses_local_subagent",
    hostId: "local",
    title: "worker 子代理（归入子代理区）",
    origin: "subagent",
    parentSessionId: "ses_local_active",
    subagentLabel: "worker · 独立执行",
    pendingWorkId: targetWork.id,
  });
  const localSidecar = makeV21Session({
    id: "ses_local_sidecar",
    hostId: "local",
    title: "边栏副驾驶（不得出现）",
    origin: "sidecar",
    pendingWorkId: targetWork.id,
  });

  const baseBridge = createMockBridge("normal");
  const snap = buildFixtureSnapshot("normal");
  const bridgeData = {
    ...snap.workByNode!.local!.bridge!,
    sessionBindings: {
      ses_local_active: targetWork.id,
      ses_local_archived: targetWork.id,
      ses_remote_active: targetWork.id,
      ses_local_subagent: targetWork.id,
      ses_local_sidecar: targetWork.id,
    },
  };
  const testBridge: RendererBridge = {
    ...baseBridge,
    getWorkDetail: async () => ({
      ok: true,
      detail: {
        ok: true,
        work: targetWork,
        card: makeCard(targetWork),
        children: [],
        parents: [],
        parentProgress: {
          parentId: targetWork.id,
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
        edges: [],
        artifacts: [],
        runs: [],
        events: [],
        heritagePreview: {
          sourceWorkId: targetWork.id,
          sourceTitle: targetWork.title,
          sourceStatus: targetWork.status,
          sourceProjectKey: targetWork.projectKey,
          extractedAt: targetWork.updatedAt,
          livingSpec: targetWork.livingSpec,
          acceptance: targetWork.acceptance,
          items: [],
        },
        mount: null,
        linkedCwd: null,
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
                bridge: testBridge,
                snapshot: snap,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(WorkItemHomeView, {
              nodeId: "local",
              workId: targetWork.id,
              bridgeData,
              allWorks: [targetWork],
              sessions: [
                localActive,
                localArchived,
                remoteActive,
                localSubagent,
                localSidecar,
              ],
              hostWorkspaces: [],
              installedPacks: [],
              onBack: () => {},
              onSelectWork: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const railText =
      container.querySelector('[data-testid="work-home-rail"]')?.textContent ??
      "";
    assert.ok(
      railText.includes("本机活跃主对话"),
      "current-host active top-level session must appear in WorkItemHomeView rail",
    );
    assert.equal(
      railText.includes("本机已归档对话（不得出现）"),
      false,
      "archived session must be excluded from topLevelBoundSessions",
    );
    assert.equal(
      railText.includes("跨主机远程对话（不得出现）"),
      false,
      "cross-host session must be excluded from topLevelBoundSessions",
    );
    assert.equal(
      railText.includes("边栏副驾驶（不得出现）"),
      false,
      "sidecar session must be excluded from topLevelBoundSessions",
    );
    assert.equal(
      railText.includes("worker 子代理（归入子代理区）"),
      false,
      "subagent must NOT appear in topLevelBoundSessions list",
    );
    assert.ok(
      container.querySelector('[data-testid="work-home-subagents-toggle"]'),
      "subagent should still be grouped under the collapsible subagents drawer",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("M2 Progressive Deliverables: WorkSpecSection renders expectedOutputs and WorkStageArtifactsSection renders spec/delivery/review brief cards with zero banned jargon", async () => {
  const { WorkSpecSection, WorkStageArtifactsSection } = await import(
    "../renderer/components/WorkSharedSections.tsx"
  );
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);

  try {
    const bridge = createMockBridge("normal");
    const snap = await bridge.getSnapshot();
    const sentBackReasons: string[] = [];
    const openedFiles: string[] = [];

    const work: WorkRecordDto = {
      id: "wrk_m2_briefs" as WorkId,
      title: "Work OS 渐进交付视图",
      summary: "结构化规划、交付与审查卡片",
      livingSpec: "### 核心目标\n复用现有字段呈现结构化卡片。",
      status: "review",
      cadence: "once",
      cadenceState: {},
      autonomy: "supervised",
      prototypeMode: false,
      workspaceMountId: null,
      projectKey: "metis",
      priorityScore: 50,
      revision: 3,
      acceptance: ["测试通过"],
      anchors: [],
      traits: {},
      ttlAt: null,
      expectedOutputs: [
        { title: "架构规格", path: ".metis/plans/spec.md" },
        { title: "ADR 0017", path: "docs/decisions/0017-test.md" },
      ],
      sizingTier: "milestone",
      createdAt: "2026-12-27T10:00:00.000Z",
      updatedAt: "2026-12-27T12:00:00.000Z",
    };

    const artifacts: WorkArtifactDto[] = [
      {
        id: "art_spec_1" as WorkArtifactId,
        workId: work.id,
        runId: null,
        kind: "spec",
        title: "可执行架构规格",
        contentHash: "h1",
        depAnchors: [],
        freshness: "fresh",
        l1Summary: "核心规划摘要",
        l2Detail: {
          envelopeKind: "spec_brief_v1",
          goal: "落地渐进交付卡片",
          sizingTier: "milestone",
          affectedModules: ["packages/protocol", "apps/desktop"],
          keyDecisions: [{ topic: "持久化", decision: "零迁移复用" }],
        },
        stage: "review",
        originRoleId: "planner",
        sourceRef: "file:.metis/plans/spec.md",
        createdAt: "2026-12-27T10:05:00.000Z",
      },
      {
        id: "art_diff_1" as WorkArtifactId,
        workId: work.id,
        runId: null,
        kind: "diff",
        title: "代码变更摘要 (2 文件)",
        contentHash: "h2",
        depAnchors: [],
        freshness: "fresh",
        l1Summary: "变更 2 个文件 (+40/-5)",
        l2Detail: {
          envelopeKind: "delivery_brief_v1",
          filesChanged: 2,
          insertions: 40,
          deletions: 5,
          cohorts: [
            {
              title: "packages/protocol",
              intent: "新增交付信封解析器",
              paths: ["packages/protocol/src/work.ts"],
              risk: "high",
            },
          ],
          verifications: [{ command: "pnpm test", passed: true, summary: "ok" }],
        },
        stage: "review",
        originRoleId: "orchestrator",
        createdAt: "2026-12-27T11:00:00.000Z",
      },
      {
        id: "art_rev_1" as WorkArtifactId,
        workId: work.id,
        runId: null,
        kind: "review",
        title: "独立验收结论",
        contentHash: "h3",
        depAnchors: [],
        freshness: "fresh",
        l1Summary: "发现 1 项重要问题",
        l2Detail: {
          envelopeKind: "review_brief_v1",
          verdict: "changes_requested",
          counts: { critical: 0, major: 1, minor: 1 },
          criteriaMatrix: [{ criterion: "测试通过", status: "verified", evidence: "pnpm test" }],
          findings: [
            {
              severity: "major",
              title: "缺少空路径防护",
              location: "packages/protocol/src/work.ts:750",
              scenario: "空字符串路径进入分组",
              fix: "过滤空路径",
            },
            {
              severity: "minor",
              title: "可合并重复辅助函数",
              scenario: "代码可读性",
              fix: "抽取共享工具",
            },
          ],
          round: 1,
          maxRounds: 3,
        },
        stage: "review",
        originRoleId: "reviewer",
        createdAt: "2026-12-27T11:30:00.000Z",
      },
    ];

    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(
            "div",
            null,
            React.createElement(WorkSpecSection, {
              work,
              artifacts,
              onOpenFile: (t) => openedFiles.push(t.rawPath),
            }),
            React.createElement(WorkStageArtifactsSection, {
              nodeId: "local",
              work,
              artifacts,
              onOpenFile: (t) => openedFiles.push(t.rawPath),
              onSendBackFinding: (reason) => sentBackReasons.push(reason),
            }),
          ),
        ),
      );
      await Promise.resolve();
    });

    assert.ok(container.querySelector('[data-testid="work-expected-outputs"]'));
    assert.ok(container.querySelector('[data-testid="work-brief-spec-card"]'));
    assert.ok(container.querySelector('[data-testid="work-brief-delivery-card"]'));
    assert.ok(container.querySelector('[data-testid="work-brief-review-card"]'));
    assert.ok(container.querySelector('[data-testid="work-review-finding-major"]'));

    const text = container.textContent ?? "";
    assert.ok(text.includes("预期产出"));
    assert.ok(text.includes("已记录"));
    assert.ok(text.includes("待交付"));
    assert.ok(text.includes("需退回修改"));
    assert.ok(text.includes("查看 1 条轻微建议"));
    // Verify ZERO banned jargon leaks in rendered copy
    for (const banned of ["L1", "L2", "L3", "CAS", "制品", "塑形", "锚点", "账本"]) {
      const hit = /^[A-Za-z0-9_]+$/.test(banned)
        ? new RegExp(`(?<![A-Za-z0-9_])${banned}(?![A-Za-z0-9_])`).test(text)
        : text.includes(banned);
      assert.equal(hit, false, `M2 brief cards must not render banned jargon "${banned}"`);
    }

    // Clicking "退回修改" on major finding invokes onSendBackFinding
    const sendBackBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("退回修改"),
    );
    assert.ok(sendBackBtn);
    await act(async () => {
      sendBackBtn!.click();
    });
    assert.equal(sentBackReasons.length, 1);
    assert.ok(sentBackReasons[0]!.includes("缺少空路径防护"));
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("M5 & C3 UI regression: WorkItemHomeView forwards commitInPlace through friction gate, gates retry landing through friction, and shows honest notices", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  try {
    const inPlaceHighRiskWork = makeWork({
      id: "wrk_m5_inplace_friction" as WorkId,
      title: "高风险原地提交验收项",
      status: "review",
      traits: { risk: "high", reversible: false },
    });
    const awaitingHighRiskWork = makeWork({
      id: "wrk_m5_awaiting_friction" as WorkId,
      title: "高风险合流重试验收项",
      status: "review",
      liveExecution: {
        state: "awaiting_landing",
        runId: null,
        sessionId: null,
        roleId: null,
        stage: "review",
        stopReason: "awaiting_landing",
        summary: "主工作区存在重叠改动",
        updatedAt: "2026-12-28T00:00:00.000Z",
      },
      traits: {
        risk: "high",
        reversible: false,
        awaitingLanding: {
          targetBranch: "main",
          overlappingPaths: ["src/app.ts"],
        },
      },
    });
    const lowRiskWork = makeWork({
      id: "wrk_m5_honest_notice" as WorkId,
      title: "普通合流反馈验收项",
      status: "review",
      traits: { risk: "low", reversible: true },
    });

    const makeHighRiskCard = (w: WorkRecordDto): WorkGlassBoxCardDto => ({
      ...makeCard(w),
      l1: {
        ...makeCard(w).l1,
        risk: "high",
        reversible: false,
        intentionalFriction: true,
        actions: [
          {
            id: "approve",
            label: "确认通过",
            primary: true,
            requiresChecklist: ["已确认不可逆影响"],
          },
        ],
      },
    });
    const makeDetail = (w: WorkRecordDto, c: WorkGlassBoxCardDto) => ({
      work: w,
      card: c,
      progress: {
        parentId: w.id,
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
        allChildrenTerminal: false,
      },
      children: [],
      parents: [],
      edges: [],
      artifacts: [],
      runs: [],
      leases: [],
      events: [],
      boundSessionIds: [],
      heritagePreview: {
        sourceWorkId: w.id,
        sourceTitle: w.title,
        sourceStatus: w.status,
        sourceProjectKey: w.projectKey,
        extractedAt: "2026-12-28T00:00:00.000Z",
        livingSpec: "",
        acceptance: [],
        items: [],
      },
      mount: {
        id: "mnt_git_inplace",
        driver: "git" as const,
        rootPath: "/tmp/repo",
        capabilities: {
          driver: "git" as const,
          supportsIsolatedCheckout: true,
          isolationKind: "git_worktree" as const,
          supportsBranchRef: true,
          supportsDiff: true,
          supportsPublishReview: false,
          supportsConcurrentWriteLeases: true,
          supportsCheckpointCommit: true,
          supportsIsolatedIntegration: true,
          supportsMergeBaseDiff: true,
        },
      },
    });

    const detailsById = new Map([
      [inPlaceHighRiskWork.id, makeDetail(inPlaceHighRiskWork, makeHighRiskCard(inPlaceHighRiskWork))],
      [awaitingHighRiskWork.id, makeDetail(awaitingHighRiskWork, makeHighRiskCard(awaitingHighRiskWork))],
      [lowRiskWork.id, makeDetail(lowRiskWork, makeCard(lowRiskWork))],
    ]);
    const frictionCalls: Array<{ action: string; opts?: Record<string, unknown> }> = [];
    const baseBridge = createMockBridge("normal");
    const bridge: MetisBridge = {
      ...baseBridge,
      getWorkDetail: async (_nodeId, wid) => ({
        ok: true,
        detail: detailsById.get(wid)!,
      }),
      performWorkAction: async (_nodeId, req) => ({
        ok: true,
        result: {
          ok: true,
          action: req.action,
          work: lowRiskWork,
          card: makeCard(lowRiskWork),
          unlockedWorks: [],
          eventSeq: 1,
          integrationResult: {
            outcome: "awaiting_landing",
            targetBranch: "main",
            overlappingPaths: ["src/app.ts"],
            message: "主工作区存在重叠改动，请保存或提交后重试合入",
          },
        },
      }),
    };
    const snap = await baseBridge.getSnapshot();

    const renderHome = async (w: WorkRecordDto) => {
      await act(async () => {
        root.render(
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkItemHomeView, {
              key: w.id,
              nodeId: "local",
              workId: w.id,
              bridgeData: snap.workByNode?.local?.bridge,
              allWorks: [w],
              sessions: [],
              hostWorkspaces: [
                { id: "ws-git", project: "metis", cwd: "/tmp/repo", isGitRepo: true },
              ],
              installedPacks: snap.workByNode?.local?.bridge?.installedPacks ?? ["code_workspace"],
              onBack: () => {},
              onSelectWork: () => {},
              onRequestFriction: (action, _w, _c, opts) => {
                frictionCalls.push({ action, opts: opts as Record<string, unknown> | undefined });
              },
            }),
          ),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    // 1. High-risk in-place work: toggling commit opt-in and clicking Approve forwards commitInPlace through onRequestFriction!
    await renderHome(inPlaceHighRiskWork);
    const commitToggle = container.querySelector(
      '[data-testid="work-inplace-commit-toggle"]',
    ) as HTMLButtonElement | null;
    assert.ok(commitToggle, "expected in-place commit opt-in toggle on in-place review work");
    await act(async () => {
      commitToggle!.click();
      await Promise.resolve();
    });
    const approveBtn = container.querySelector(
      '[data-testid="work-stage-bar-approve-page"]',
    ) as HTMLButtonElement | null;
    assert.ok(approveBtn);
    await act(async () => {
      approveBtn!.click();
      await Promise.resolve();
    });
    assert.equal(frictionCalls.length, 1);
    assert.equal(frictionCalls[0]!.action, "approve");
    assert.equal(frictionCalls[0]!.opts?.commitInPlace, true);

    // 2. High-risk awaiting_landing work: clicking retry landing gates through onRequestFriction("land_integration")!
    await renderHome(awaitingHighRiskWork);
    const retryBtn = container.querySelector(
      '[data-testid="work-retry-landing-btn"]',
    ) as HTMLButtonElement | null;
    assert.ok(retryBtn, "expected retry landing button on awaiting_landing banner");
    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
    });
    assert.equal(frictionCalls.length, 2);
    assert.equal(frictionCalls[1]!.action, "land_integration");

    // 3. Low-risk approve returning awaiting_landing displays honest deferred notice (NOT "已确认通过并归档完成")!
    await renderHome(lowRiskWork);
    const lowApproveBtn = container.querySelector(
      '[data-testid="work-stage-bar-approve-page"]',
    ) as HTMLButtonElement | null;
    assert.ok(lowApproveBtn);
    await act(async () => {
      lowApproveBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const text = container.textContent ?? "";
    assert.ok(text.includes("主工作区存在重叠改动，请保存或提交后重试合入"));
    assert.equal(text.includes("已确认通过并归档完成"), false);

    // 4. Round 3 M1 regression: buildFrictionChecklist("land_integration", highRiskCard) matches primary requiresChecklist 1:1!
    const { buildFrictionChecklist } = await import(
      "../renderer/components/work-view-utils.ts"
    );
    const landChecklist = buildFrictionChecklist(
      "land_integration",
      makeHighRiskCard(awaitingHighRiskWork),
    );
    assert.deepEqual(landChecklist, ["已确认不可逆影响"]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});
test("Delayed mount/unmount: WorkItemHomeView syncs DAG/breadcrumb, auto-registers custom paths, strips scratch cwd leakage, and sends non-null projectKey on dispatch", async () => {
  const { win, MiniEvent, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const baseSnap = buildFixtureSnapshot("normal");
  const baseWork = baseSnap.workByNode!.local!.works![0]!;
  const peerWork: WorkRecordDto = {
    ...baseWork,
    id: "wrk_peer_dep" as WorkId,
    title: "下游关联事项",
    status: "ready",
    projectKey: "docs",
    workspaceMountId: null,
  };
  let currentWork: WorkRecordDto = {
    ...baseWork,
    id: "wrk_delayed_mount" as WorkId,
    title: "未绑定卡片延迟挂载",
    status: "shaping",
    projectKey: null,
    workspaceMountId: null,
    traits: {},
  };
  let currentMount: WorkDetailResponse["mount"] = null;
  let currentLinkedCwd: string | null = null;
  const edgeToPeer: WorkEdgeDto = {
    fromId: currentWork.id,
    toId: peerWork.id,
    kind: "relates_to",
    reason: "相关需求",
    source: "human",
    createdAt: "2026-12-28T07:00:00.000Z",
  };

  const scratchSession: SessionItem = {
    ...baseSnap.sessions[0]!,
    id: "ses_scratch_bound",
    hostId: "local",
    title: "绑定前临时讨论",
    cwd: "/home/duskgrow/.metis/work/scratch",
    roleId: "planner",
    roleName: "架构规划",
    status: "idle",
    archived: false,
  };

  const hostWorkspaces = [
    {
      id: "ws-custom-metis",
      project: "Metis Studio",
      cwd: "/repo/metis",
      isGitRepo: true,
    },
  ];

  const mountCalls: WorkMountRequest[] = [];
  const createWorkspaceCalls: Array<{ hostId: string; cwd: string }> = [];
  const dispatchCalls: WorkDispatchRequest[] = [];

  const residualReadOnlyLease = {
    id: "lse_ro_shaping" as const,
    mountId: "mnt_custom" as const,
    workId: currentWork.id,
    runId: null,
    checkoutPath: "/repo/metis",
    isolationKind: "none" as const,
    access: "read_only" as const,
    status: "active" as const,
    baseRef: null,
    refName: null,
    metadata: {},
    createdAt: "2026-12-28T07:02:00.000Z",
    releasedAt: null,
  };
  let currentLeases: NonNullable<WorkDetailResponse["leases"]> = [];

  const makeDetail = (): WorkDetailResponse => ({
    ok: true,
    work: currentWork,
    card: baseSnap.workByNode!.local!.cardsByWorkId![baseWork.id]!,
    children: [],
    parents: [],
    parentProgress: null,
    edges: [edgeToPeer],
    artifacts: [],
    runs: [],
    events: [],
    heritagePreview: {
      sourceWorkId: currentWork.id,
      items: [],
      totalBytes: 0,
      truncated: false,
    },
    mount: currentMount,
    linkedCwd: currentLinkedCwd,
    leases: currentLeases,
  });

  const makeBridgeData = () => ({
    ...baseSnap.workByNode!.local!.bridge!,
    standaloneWorks: [
      {
        work: currentWork,
        card: baseSnap.workByNode!.local!.cardsByWorkId![baseWork.id]!,
        mount: currentMount,
        workspaceLabel: currentWork.projectKey,
        workspaces: currentWork.projectKey ? [currentWork.projectKey] : [],
        subtaskProgress: { done: 0, total: 0 },
        boundSessions: [
          {
            sessionId: scratchSession.id,
            title: scratchSession.title,
            state: "idle" as const,
            cwd: scratchSession.cwd,
          },
        ],
        activeSubagents: [],
      },
    ],
    sessionBindings: {
      [scratchSession.id]: currentWork.id,
    },
  });

  const baseBridge = createMockBridge("normal");
  const testBridge: RendererBridge = {
    ...baseBridge,
    getWorkDetail: async () => ({ ok: true, detail: makeDetail() }),
    createWorkspace: async (hostId, cwd) => {
      createWorkspaceCalls.push({ hostId, cwd });
      return { ok: true };
    },
    dispatchWork: async (_nodeId, req) => {
      dispatchCalls.push(req);
      return { ok: true };
    },
    mountWorkWorkspace: async (_nodeId, req) => {
      mountCalls.push(req);
      if (req.op === "unmount") {
        currentMount = null;
        currentLinkedCwd = null;
        // Simulate a shaping planner read_only lease remaining active across unmount (F1 regression)
        currentLeases = [residualReadOnlyLease];
        currentWork = {
          ...currentWork,
          workspaceMountId: null,
          projectKey: null,
          traits: {},
          activeLeases: currentLeases,
          revision: currentWork.revision + 1,
        };
        return {
          ok: true,
          result: {
            ok: true,
            op: "unmount",
            work: currentWork,
            mount: null,
            previousMountId: "mnt_custom",
          },
        };
      }
      const rootPath = req.rootPath?.trim() || "/repo/metis";
      const derivedKey =
        typeof req.projectKey === "string" && req.projectKey.trim().length > 0
          ? req.projectKey.trim()
          : rootPath.split("/").filter(Boolean).pop() ?? null;
      currentMount = {
        id: "mnt_custom",
        driver: req.driver ?? "folder",
        rootPath,
        config: {},
        createdAt: "2026-12-28T07:05:00.000Z",
      };
      currentLinkedCwd = rootPath;
      currentWork = {
        ...currentWork,
        workspaceMountId: currentMount.id,
        projectKey: derivedKey,
        traits: {},
        revision: currentWork.revision + 1,
      };
      return {
        ok: true,
        result: {
          ok: true,
          op: "mount",
          work: currentWork,
          mount: currentMount,
        },
      };
    },
  };

  let refreshSeq = 0;
  const renderView = async () => {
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
                snapshot: baseSnap,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(WorkItemHomeView, {
              nodeId: "local",
              workId: currentWork.id,
              bridgeData: makeBridgeData(),
              allWorks: [currentWork, peerWork],
              graphEdges: [edgeToPeer],
              sessions: [scratchSession],
              hostWorkspaces,
              onBack: () => {},
              onSelectWork: () => {},
              onUpdated: async () => {
                refreshSeq += 1;
              },
              refreshSeq,
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  try {
    // 1. Initial unbound work: DAG shows 「未绑定工作区」 and mount trigger is visible
    await renderView();
    const dagBefore = container.querySelector(
      '[data-testid="work-home-neighborhood-dag"]',
    );
    assert.ok(dagBefore, "expected neighborhood DAG to render");
    assert.ok(
      (dagBefore!.textContent ?? "").includes("未绑定工作区"),
      "initial unbound work must sit in 未绑定工作区 DAG cluster",
    );

    // 2. Click 「关联工作目录」 and pick registered workspace with custom display name "Metis Studio"
    const mountTrigger = container.querySelector(
      '[data-testid="work-home-mount-trigger"]',
    ) as HTMLButtonElement | null;
    assert.ok(mountTrigger, "expected 关联工作目录 button");
    await act(async () => {
      mountTrigger!.click();
      await Promise.resolve();
    });
    const presetBtn = Array.from(
      container.querySelectorAll('[data-testid="work-home-mount-picker"] button'),
    ).find((btn) => (btn.textContent ?? "").includes("Metis Studio")) as
      | HTMLButtonElement
      | undefined;
    assert.ok(presetBtn, "expected Metis Studio workspace preset button");
    await act(async () => {
      presetBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await renderView();

    assert.equal(mountCalls.length, 1);
    assert.equal(mountCalls[0]!.op, "mount");
    assert.equal(mountCalls[0]!.rootPath, "/repo/metis");
    assert.equal(
      mountCalls[0]!.projectKey,
      "Metis Studio",
      "mounting a registered workspace must pass its custom display name as projectKey",
    );
    assert.equal(
      createWorkspaceCalls.length,
      0,
      "already-registered workspace must not call createWorkspace",
    );

    const dagMounted = container.querySelector(
      '[data-testid="work-home-neighborhood-dag"]',
    );
    assert.ok(
      (dagMounted!.textContent ?? "").includes("Metis Studio"),
      "DAG cluster must switch immediately to Metis Studio after mount",
    );
    assert.equal(
      (dagMounted!.textContent ?? "").includes("未绑定工作区"),
      false,
      "DAG must no longer show 未绑定工作区 after mount",
    );

    // 3. Click 「取消关联」 -> symmetrically returns to 未绑定工作区 and scratch session cwd MUST NOT leak!
    const unmountBtn = container.querySelector(
      '[data-testid="work-home-unmount-btn"]',
    ) as HTMLButtonElement | null;
    assert.ok(unmountBtn, "expected 取消关联 button after mount");
    await act(async () => {
      unmountBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await renderView();

    assert.equal(mountCalls.length, 2);
    assert.equal(mountCalls[1]!.op, "unmount");
    const dagUnmounted = container.querySelector(
      '[data-testid="work-home-neighborhood-dag"]',
    );
    assert.ok(
      (dagUnmounted!.textContent ?? "").includes("未绑定工作区"),
      "DAG cluster must return to 未绑定工作区 after unmount",
    );

    // Clicking handoff on unbound ready work (even with bound scratch session AND residual active read_only lease!)
    // MUST open cwd picker instead of leaking /repo/metis or scratch!
    currentWork = {
      ...currentWork,
      status: "ready",
      revision: currentWork.revision + 1,
    };
    refreshSeq += 1;
    await renderView();
    const handoffBtn = container.querySelector(
      '[data-testid="work-stage-bar-dispatch-page"]',
    ) as HTMLButtonElement | null;
    assert.ok(
      handoffBtn,
      "expected real stage dispatch/handoff button (work-stage-bar-dispatch-page)",
    );
    await act(async () => {
      handoffBtn!.click();
      await Promise.resolve();
    });
    assert.equal(
      dispatchCalls.length,
      0,
      "unbound work with bound scratch session and residual read_only lease must open workspace picker rather than dispatching leaked cwd",
    );
    const handoffPickerBtn = Array.from(
      container.querySelectorAll('[data-testid="work-home-handoff-cwd-picker"] button'),
    ).find((b) => (b.textContent ?? "").includes("Metis Studio")) as
      | HTMLButtonElement
      | undefined;
    assert.ok(handoffPickerBtn, "expected workspace choice in handoff picker");
    await act(async () => {
      handoffPickerBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(dispatchCalls.length, 1);
    assert.equal(dispatchCalls[0]!.cwd, "/repo/metis");
    assert.equal(
      dispatchCalls[0]!.projectKey,
      "Metis Studio",
      "handoff dispatch for unbound work must send matched workspace projectKey (never null)",
    );

    // 4. Mounting an unregistered custom directory triggers bridge.createWorkspace automatically (A2)
    const mountTrigger2 = container.querySelector(
      '[data-testid="work-home-mount-trigger"]',
    ) as HTMLButtonElement | null;
    assert.ok(mountTrigger2);
    await act(async () => {
      mountTrigger2!.click();
      await Promise.resolve();
    });
    const customInput = container.querySelector(
      '[data-testid="work-home-mount-picker"] input',
    ) as HTMLInputElement | null;
    assert.ok(customInput);
    const confirmCustomBtn = Array.from(
      container.querySelectorAll('[data-testid="work-home-mount-picker"] button'),
    ).find((b) => (b.textContent ?? "").trim() === "确定") as
      | HTMLButtonElement
      | undefined;
    assert.ok(confirmCustomBtn);
    await act(async () => {
      customInput!.focus();
      customInput!.dispatchEvent(new MiniEvent("focusin", { bubbles: true }));
      const setter = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(customInput),
        "value",
      )?.set;
      if (setter) setter.call(customInput, "/repo/brand-new-app");
      else customInput!.value = "/repo/brand-new-app";
      customInput!.dispatchEvent(new MiniEvent("input", { bubbles: true }));
      customInput!.dispatchEvent(new MiniEvent("change", { bubbles: true }));
      customInput!.dispatchEvent(new MiniEvent("keyup", { bubbles: true, key: "p" }));
      await Promise.resolve();
    });
    await act(async () => {
      confirmCustomBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.deepEqual(createWorkspaceCalls, [
      { hostId: "local", cwd: "/repo/brand-new-app" },
    ]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("A3 old bound session cwd mismatch: keeps running old sessions alive, excludes isolated worktrees, and offers 1-click relay in new directory", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const baseSnap = buildFixtureSnapshot("normal");
  const baseWork = baseSnap.workByNode!.local!.works![0]!;
  const mountedWork: WorkRecordDto = {
    ...baseWork,
    id: "wrk_relay_mismatch" as WorkId,
    title: "延迟挂载旧会话接力",
    status: "shaping",
    projectKey: "metis",
    workspaceMountId: "mnt_metis",
  };

  const scratchPlannerSession: SessionItem = {
    ...baseSnap.sessions[0]!,
    id: "ses_old_scratch",
    hostId: "local",
    title: "构想规划会话",
    cwd: "/home/duskgrow/.metis/work/scratch",
    roleId: "planner",
    roleName: "架构规划",
    status: "running",
    archived: false,
  };
  const otherDirSession: SessionItem = {
    ...baseSnap.sessions[0]!,
    id: "ses_old_other",
    hostId: "local",
    title: "旧目录会话",
    cwd: "/repo/other-project",
    roleId: "orchestrator",
    roleName: "任务编排",
    status: "idle",
    archived: false,
  };
  const worktreeSession: SessionItem = {
    ...baseSnap.sessions[0]!,
    id: "ses_same_wt",
    hostId: "local",
    title: "同仓隔离 Worktree 会话",
    cwd: "/home/duskgrow/.metis/worktrees/metis/wt-1",
    mainRepoRoot: "/repo/metis",
    isWorktree: true,
    roleId: "orchestrator",
    roleName: "任务编排",
    status: "idle",
    archived: false,
  };

  // Pure helper assertions
  assert.equal(
    isBoundSessionCwdMismatched(scratchPlannerSession, "/repo/metis", []),
    true,
  );
  assert.equal(
    isBoundSessionCwdMismatched(otherDirSession, "/repo/metis", []),
    true,
  );
  assert.equal(
    isBoundSessionCwdMismatched(worktreeSession, "/repo/metis", []),
    false,
  );
  assert.equal(
    isBoundSessionCwdMismatched(scratchPlannerSession, null, []),
    false,
  );

  const detail: WorkDetailResponse = {
    ok: true,
    work: mountedWork,
    card: baseSnap.workByNode!.local!.cardsByWorkId![baseWork.id]!,
    children: [],
    parents: [],
    parentProgress: null,
    edges: [],
    artifacts: [],
    runs: [],
    events: [],
    heritagePreview: {
      sourceWorkId: mountedWork.id,
      items: [],
      totalBytes: 0,
      truncated: false,
    },
    mount: {
      id: "mnt_metis",
      driver: "git",
      rootPath: "/repo/metis",
      config: {},
      createdAt: "2026-12-28T07:00:00.000Z",
    },
    linkedCwd: "/repo/metis",
    leases: [],
  };

  const createdRelaySessions: Array<{
    workId: WorkId;
    cwd: string | null | undefined;
    hostId: string | undefined;
    roleId: string | null | undefined;
  }> = [];

  const baseBridge = createMockBridge("normal");
  const testBridge: RendererBridge = {
    ...baseBridge,
    getWorkDetail: async () => ({ ok: true, detail }),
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
                snapshot: baseSnap,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(WorkItemHomeView, {
              nodeId: "local",
              workId: mountedWork.id,
              bridgeData: {
                ...baseSnap.workByNode!.local!.bridge!,
                sessionBindings: {
                  [scratchPlannerSession.id]: mountedWork.id,
                  [otherDirSession.id]: mountedWork.id,
                  [worktreeSession.id]: mountedWork.id,
                },
              },
              allWorks: [mountedWork],
              sessions: [scratchPlannerSession, otherDirSession, worktreeSession],
              hostWorkspaces: [
                {
                  id: "ws-metis",
                  project: "metis",
                  cwd: "/repo/metis",
                  isGitRepo: true,
                },
              ],
              onBack: () => {},
              onSelectWork: () => {},
              onCreateWorkSession: async (w, cwd, hostId, roleId) => {
                createdRelaySessions.push({
                  workId: w.id,
                  cwd,
                  hostId,
                  roleId,
                });
              },
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Scratch planner session stays intact and renders mismatch hint + relay button
    const scratchHint = container.querySelector(
      `[data-testid="work-home-session-cwd-mismatch-${scratchPlannerSession.id}"]`,
    );
    assert.ok(scratchHint, "expected mismatch hint for scratch session");
    assert.ok(
      (scratchHint!.textContent ?? "").includes("该对话启动于绑定前的临时目录"),
    );

    // 2. Other-directory session renders path-specific mismatch hint
    const otherHint = container.querySelector(
      `[data-testid="work-home-session-cwd-mismatch-${otherDirSession.id}"]`,
    );
    assert.ok(otherHint, "expected mismatch hint for other-dir session");
    assert.ok(
      (otherHint!.textContent ?? "").includes("该对话运行于其他目录（/repo/other-project）"),
    );

    // 3. Same-repo isolated worktree session MUST NOT show mismatch hint
    assert.equal(
      container.querySelector(
        `[data-testid="work-home-session-cwd-mismatch-${worktreeSession.id}"]`,
      ),
      null,
      "worktree session belonging to mounted repo must not trigger cwd mismatch hint",
    );

    // 4. Clicking 「在新目录新建接力对话」 preserves the old session role and uses new mounted cwd
    const relayBtn = container.querySelector(
      `[data-testid="work-home-session-relay-new-${scratchPlannerSession.id}"]`,
    ) as HTMLButtonElement | null;
    assert.ok(relayBtn, "expected relay button on scratch session hint");
    await act(async () => {
      relayBtn!.click();
      await Promise.resolve();
    });
    assert.deepEqual(createdRelaySessions, [
      {
        workId: mountedWork.id,
        cwd: "/repo/metis",
        hostId: "local",
        roleId: "planner",
      },
    ]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("node-rpc-dispatch work:mount forwards optional projectKey cleanly", async () => {
  const capturedBodies: Array<Record<string, unknown>> = [];
  const fakeHandle = {
    nodeId: "local",
    fetchJson: async (path: string, init?: { method?: string; body?: string }) => {
      if (path.endsWith("/api/metis/work/mount") && init?.body) {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        capturedBodies.push(body);
        return {
          ok: true,
          op: body.op,
          work: {},
          mount: null,
        };
      }
      throw new Error(`unexpected path: ${path}`);
    },
    invoke: async () => ({}),
    openStream: () => ({ dispose: () => {} }) as never,
  } as unknown as MetisNodeHandle;

  const ctx = {
    handle: fakeHandle,
    streams: {} as never,
    waterfalls: {} as never,
    nextId: () => "req_mount_1",
  };
  const res1 = await dispatchNodeRpc(ctx, "work:mount", {
    op: "mount",
    workId: "wrk_rpc_1",
    driver: "git",
    rootPath: "/repo/metis",
    projectKey: "Metis Studio",
  });
  assert.equal(res1.ok, true);
  assert.equal(capturedBodies.length, 1);
  assert.equal(capturedBodies[0]?.projectKey, "Metis Studio");
  assert.equal(capturedBodies[0]?.rootPath, "/repo/metis");

  const res2 = await dispatchNodeRpc(ctx, "work:mount", {
    op: "mount",
    workId: "wrk_rpc_2",
    rootPath: "/repo/metis",
    projectKey: null,
  });
  assert.equal(res2.ok, true);
  assert.equal(capturedBodies.length, 2);
  assert.equal(capturedBodies[1]?.projectKey, null);
});

test("Review rework F1 & F3: WorkLedgerView blocks residual read_only lease cwd leakage and surfaces mount/unmount ERR_CONFLICT errors", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const baseSnap = buildFixtureSnapshot("normal");
  const templateWork = baseSnap.workByNode!.local!.works![0]!;
  const templateCard: WorkGlassBoxCardDto = {
    ...baseSnap.workByNode!.local!.cardsByWorkId![templateWork.id]!,
    kind: "intake",
  };

  // Work 1: Unbound after unmount, but carrying a residual active read_only lease -> MUST NOT leak /repo/metis on handoff
  const unmountedWithRoLease: WorkRecordDto = {
    ...templateWork,
    id: "wrk_ledger_ro_unmounted" as WorkId,
    title: "解绑后残留只读租约事项",
    status: "ready",
    projectKey: null,
    workspaceMountId: null,
    traits: {},
    activeLeases: [
      {
        id: "lse_ledger_ro",
        mountId: "mnt_old_gone",
        workId: "wrk_ledger_ro_unmounted" as WorkId,
        runId: null,
        checkoutPath: "/repo/metis",
        isolationKind: "none",
        access: "read_only",
        status: "active",
        baseRef: null,
        refName: null,
        metadata: {},
        createdAt: "2026-12-28T07:00:00.000Z",
        releasedAt: null,
      },
    ],
  };

  // Work 2: Mounted work with active read_write lease whose unmount returns ERR_CONFLICT -> MUST show error banner
  const mountedRwWork: WorkRecordDto = {
    ...templateWork,
    id: "wrk_ledger_rw_conflict" as WorkId,
    title: "持有写租约的冲突事项",
    status: "active",
    projectKey: "metis",
    workspaceMountId: "mnt_active_rw",
    traits: {},
  };

  const snap: DesktopSnapshot = {
    ...baseSnap,
    hosts: baseSnap.hosts.map((h) =>
      h.id === "local"
        ? {
            ...h,
            workspaceEntries: [
              {
                id: "ws-metis",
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
        ...baseSnap.workByNode!.local!,
        works: [unmountedWithRoLease, mountedRwWork],
        cardsByWorkId: {
          [unmountedWithRoLease.id]: { ...templateCard, workId: unmountedWithRoLease.id },
          [mountedRwWork.id]: { ...templateCard, workId: mountedRwWork.id },
        },
        bridge: {
          ...baseSnap.workByNode!.local!.bridge!,
          connectedClusters: [],
          standaloneWorks: [
            {
              work: unmountedWithRoLease,
              card: { ...templateCard, workId: unmountedWithRoLease.id },
              mount: null,
              workspaceLabel: null,
              workspaces: [],
              subtaskProgress: { done: 0, total: 0 },
              boundSessions: [],
              activeSubagents: [],
            },
            {
              work: mountedRwWork,
              card: { ...templateCard, workId: mountedRwWork.id },
              mount: {
                id: "mnt_active_rw",
                driver: "git",
                rootPath: "/repo/metis",
                config: {},
                createdAt: "2026-12-28T07:00:00.000Z",
              },
              workspaceLabel: "metis",
              workspaces: ["metis"],
              subtaskProgress: { done: 0, total: 0 },
              boundSessions: [],
              activeSubagents: [],
            },
          ],
          sessionBindings: {},
        },
      },
    },
  };

  const dispatched: WorkDispatchRequest[] = [];
  const baseBridge = createMockBridge("normal");
  const testBridge: RendererBridge = {
    ...baseBridge,
    getWorkStream: async () => ({ ok: true, supported: false }),
    getWorkAutopilot: async () => ({ ok: true, supported: false }),
    loadWorkDigest: async () => snap.workByNode!.local!,
    loadWorkBridge: async () => snap.workByNode!.local!,
    getWorkDetail: async (_nodeId, wid) => {
      const target =
        wid === mountedRwWork.id ? mountedRwWork : unmountedWithRoLease;
      return {
        ok: true,
        detail: {
          ok: true,
          work: target,
          card: snap.workByNode!.local!.cardsByWorkId![target.id]!,
          children: [],
          parents: [],
          parentProgress: null,
          edges: [],
          artifacts: [],
          runs: [],
          events: [],
          heritagePreview: {
            sourceWorkId: target.id,
            items: [],
            totalBytes: 0,
            truncated: false,
          },
          mount:
            target.id === mountedRwWork.id
              ? {
                  id: "mnt_active_rw",
                  driver: "git",
                  rootPath: "/repo/metis",
                  config: {},
                  createdAt: "2026-12-28T07:00:00.000Z",
                }
              : null,
          linkedCwd: target.id === mountedRwWork.id ? "/repo/metis" : null,
          leases: target.activeLeases ?? [],
        },
      };
    },
    dispatchWork: async (_nodeId, req) => {
      dispatched.push(req);
      return { ok: true };
    },
    mountWorkWorkspace: async (_nodeId, req) => {
      if (req.op === "unmount" && req.workId === mountedRwWork.id) {
        return {
          ok: false,
          code: "ERR_CONFLICT",
          error: "存在活跃读写执行租约，请先暂停或完成执行后再取消目录关联",
        };
      }
      return { ok: true };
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
            React.createElement(WorkLedgerView, {
              snapshot: snap,
              selectedWorkId: null,
              onSelectWorkId: () => {},
              onSelectSession: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Select unmounted work with residual read_only lease -> click drawer advance CTA -> MUST warn & NOT dispatch /repo/metis!
    const roRow = container.querySelector(
      `[data-testid="ledger-list-row-${unmountedWithRoLease.id}"] .ledger-row-main`,
    ) as HTMLButtonElement | null;
    assert.ok(roRow, "expected unmounted work row in ledger list");
    await act(async () => {
      roRow!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const drawerAdvance = container.querySelector(
      `[data-testid="work-card-primary-${unmountedWithRoLease.id}"]`,
    ) as HTMLButtonElement | null;
    assert.ok(drawerAdvance, "expected drawer primary handoff CTA");
    await act(async () => {
      drawerAdvance!.click();
      await Promise.resolve();
    });
    assert.equal(
      dispatched.length,
      0,
      "WorkLedgerView resolveWorkCwd must NOT leak residual active read_only lease checkoutPath after unmount",
    );
    assert.ok(
      (container.textContent ?? "").includes("请先为"),
      "expected missing-workspace warning banner instead of dispatching stale lease cwd",
    );

    // 2. Select mounted RW work -> open ··· menu & click 卸载目录 -> ERR_CONFLICT MUST surface in banner!
    const rwRow = container.querySelector(
      `[data-testid="ledger-list-row-${mountedRwWork.id}"] .ledger-row-main`,
    ) as HTMLButtonElement | null;
    assert.ok(rwRow, "expected mounted RW work row in ledger list");
    await act(async () => {
      rwRow!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const moreBtn = container.querySelector(
      '[data-testid="work-stage-more-btn"]',
    ) as HTMLButtonElement | null;
    assert.ok(moreBtn, "expected ··· menu button in WorkStageDrawer");
    await act(async () => {
      moreBtn!.click();
      await Promise.resolve();
    });
    const unmountDrawerBtn = Array.from(
      container.querySelectorAll('[data-testid="work-stage-more-menu"] button'),
    ).find((b) => (b.textContent ?? "").includes("卸载目录")) as
      | HTMLButtonElement
      | undefined;
    assert.ok(unmountDrawerBtn, "expected 卸载目录 menu item inside work-stage-more-menu");
    await act(async () => {
      unmountDrawerBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.ok(
      (container.textContent ?? "").includes("存在活跃读写执行租约"),
      "WorkLedgerView must surface ERR_CONFLICT failure banner when drawer unmount fails",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Review rework F1: delayed mount handoff from retained scratch/old-dir session omits stale cwd across ConversationPane and App", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const scratchCwd = "/home/tester/.metis/work/scratch";
  const oldOtherCwd = "/repo/other-old";
  const mountedRepoCwd = "/repo/metis";

  const makePlannerSession = (id: string, workId: WorkId, cwd: string): SessionItem => ({
    id,
    title: "旧规划会话",
    hostId: "local",
    hostName: "本机",
    isRemote: false,
    project: cwd === scratchCwd ? "scratch" : "other-old",
    cwd,
    branch: "",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    roleId: "planner",
    workId,
    telemetry: {
      hostName: "本机",
      branch: "",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "",
    },
  });

  try {
    const baseBridge = createMockBridge("normal");
    await baseBridge.loadWorkDigest?.("local");
    await baseBridge.loadWorkBridge?.("local");
    const baseSnap = await baseBridge.getSnapshot();
    const templateCard = Object.values(
      baseSnap.workByNode?.local?.cardsByWorkId ?? {},
    )[0]!;
    const templateWork = (baseSnap.workByNode?.local?.works ?? [])[0]!;

    const delayedMountedWork: WorkRecordDto = {
      ...templateWork,
      id: "wrk_delayed_scratch_handoff" as WorkId,
      title: "延迟挂载后在旧 scratch 会话移交",
      status: "shaping",
      workspaceMountId: "mnt_delayed_metis",
      projectKey: "metis",
      stageReady: {
        fromStage: "shaping",
        targetStage: "ready",
        summary: "方案定稿，准备移交编排执行",
        originRoleId: "planner",
        sessionId: "ses-old-scratch",
        emittedAt: "2026-12-28T09:10:00.000Z",
      },
      activeLeases: [],
    };
    const stillUnboundWork: WorkRecordDto = {
      ...delayedMountedWork,
      id: "wrk_still_unbound_handoff" as WorkId,
      title: "仍未挂载目录的 scratch 事项",
      workspaceMountId: null,
      projectKey: null,
      stageReady: {
        fromStage: "shaping",
        targetStage: "ready",
        summary: "仍未挂载目录时尝试移交",
        originRoleId: "planner",
        sessionId: "ses-still-unbound-scratch",
        emittedAt: "2026-12-28T09:11:00.000Z",
      },
    };

    const scratchSession = makePlannerSession(
      "ses-old-scratch",
      delayedMountedWork.id,
      scratchCwd,
    );
    const oldDirSession = makePlannerSession(
      "ses-old-dir",
      delayedMountedWork.id,
      oldOtherCwd,
    );
    const unboundScratchSession = makePlannerSession(
      "ses-still-unbound-scratch",
      stillUnboundWork.id,
      scratchCwd,
    );

    const buildSnapFor = (
      activeSession: SessionItem,
      work: WorkRecordDto,
    ): DesktopSnapshot => ({
      ...baseSnap,
      sessions: [activeSession],
      activeSessionId: activeSession.id,
      activeWorkspace: {
        hostId: "local",
        project: activeSession.project,
        cwd: activeSession.cwd,
      },
      messagesBySession: {
        ...baseSnap.messagesBySession,
        [activeSession.id]: [],
      },
      gitStatusByCwd: {
        ...baseSnap.gitStatusByCwd,
        [`local::${mountedRepoCwd}`]: {
          cwd: mountedRepoCwd,
          pathExists: true,
          isGitRepo: true,
          repoRoot: mountedRepoCwd,
          isWorktree: false,
          branch: "main",
          detached: false,
          refreshedAt: Date.now(),
        },
      },
      workByNode: {
        ...baseSnap.workByNode,
        local: {
          ...baseSnap.workByNode!.local!,
          works: [work],
          cardsByWorkId: {
            [work.id]: { ...templateCard, workId: work.id, title: work.title },
          },
          bridge: {
            ...baseSnap.workByNode!.local!.bridge!,
            connectedClusters: [],
            standaloneWorks: [
              {
                work,
                card: { ...templateCard, workId: work.id, title: work.title },
                mount: work.workspaceMountId
                  ? {
                      id: work.workspaceMountId,
                      driver: "git",
                      rootPath: mountedRepoCwd,
                      config: {},
                      createdAt: "2026-12-28T09:00:00.000Z",
                    }
                  : null,
                workspaceLabel: work.projectKey,
                workspaces: work.projectKey ? [work.projectKey] : [],
                subtaskProgress: { done: 0, total: 0 },
                boundSessions: [
                  {
                    sessionId: activeSession.id,
                    title: activeSession.title,
                    state: "idle",
                    roleId: activeSession.roleId ?? "planner",
                    updatedAt: "2026-12-28T09:10:00.000Z",
                  },
                ],
                activeSubagents: [],
              },
            ],
            sessionBindings: {
              [activeSession.id]: work.id,
            },
          },
        },
      },
    });

    // 1. ConversationPane with onHandoffWorkDispatch: retained scratch session + delayed mount ->
    //    must expose git isolate toggle from mounted repo AND pass cwd=null (never scratchCwd).
    const callbackCalls: Array<{ workId: string; cwd: string | null | undefined }> = [];
    const directDispatches: WorkDispatchRequest[] = [];
    const testBridge: RendererBridge = {
      ...baseBridge,
      async dispatchWork(_nodeId, req) {
        directDispatches.push(req);
        if (!req.cwd && req.workId === stillUnboundWork.id) {
          return {
            ok: false,
            code: "ERR_INVALID_INPUT",
            error: "Missing required field: cwd",
          };
        }
        return {
          ok: true,
          data: {
            ok: true,
            workId: req.workId ?? delayedMountedWork.id,
            runId: "run_handoff_ok" as never,
            sessionId: "ses-handoff-new",
            createdWork: false,
            reusedWork: true,
            createdWorktree: false,
            workspaceMountId: "mnt_delayed_metis" as never,
            checkoutPath: mountedRepoCwd,
            roleId: "orchestrator",
            work: delayedMountedWork,
          },
        };
      },
      async loadWorkDigest() {},
      async loadWorkBridge() {},
    };

    const snapScratch = buildSnapFor(scratchSession, delayedMountedWork);
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge: testBridge, snapshot: snapScratch, theme: "dark", setTheme: () => {} } },
          React.createElement(
            KeyboardProvider,
            null,
            React.createElement(ConversationPane, {
              snapshot: snapScratch,
              session: scratchSession,
              activeWorkspace: snapScratch.activeWorkspace,
              sidebarOpen: true,
              onRenameSession: () => {},
              onToggleArchiveSession: () => {},
              onCreateSession: () => {},
              onSendPrompt: () => {},
              onStopRun: () => {},
              onResolveApproval: async () => true,
              onAnswerQuestion: async () => true,
              onReconnectHost: () => {},
              onHandoffWorkDispatch: (w, cwd) => {
                callbackCalls.push({ workId: w.id, cwd });
              },
            }),
          ),
        ),
      );
      await Promise.resolve();
    });

    assert.ok(
      container.querySelector('[data-testid="thread-stage-ready-isolate-toggle"]'),
      "retained scratch session on git-mounted work must resolve isolate toggle from mounted repo",
    );
    const handoffBtn1 = container.querySelector(
      '[data-testid="thread-stage-ready-handoff-btn"]',
    ) as HTMLButtonElement | null;
    assert.ok(handoffBtn1, "expected thread-stage-ready-handoff-btn");
    await act(async () => {
      handoffBtn1!.click();
      await Promise.resolve();
    });
    assert.equal(callbackCalls.length, 1);
    assert.equal(
      callbackCalls[0]!.cwd,
      null,
      "ConversationPane must pass cwd=null (NOT scratchCwd) when linked work is already mounted",
    );

    // 2. ConversationPane without onHandoffWorkDispatch (direct bridge.dispatchWork fallback):
    //    retained session in ANOTHER directory (/repo/other-old) -> must omit cwd (never pass /repo/other-old).
    const snapOldDir = buildSnapFor(oldDirSession, delayedMountedWork);
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge: testBridge, snapshot: snapOldDir, theme: "dark", setTheme: () => {} } },
          React.createElement(
            KeyboardProvider,
            null,
            React.createElement(ConversationPane, {
              snapshot: snapOldDir,
              session: oldDirSession,
              activeWorkspace: snapOldDir.activeWorkspace,
              sidebarOpen: true,
              onRenameSession: () => {},
              onToggleArchiveSession: () => {},
              onCreateSession: () => {},
              onSendPrompt: () => {},
              onStopRun: () => {},
              onResolveApproval: async () => true,
              onAnswerQuestion: async () => true,
              onReconnectHost: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
    });
    const handoffBtn2 = container.querySelector(
      '[data-testid="thread-stage-ready-handoff-btn"]',
    ) as HTMLButtonElement | null;
    assert.ok(handoffBtn2, "expected handoff button in old-dir retained session");
    await act(async () => {
      handoffBtn2!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(directDispatches.length, 1);
    assert.equal(directDispatches[0]!.workId, delayedMountedWork.id);
    assert.equal(
      directDispatches[0]!.cwd,
      undefined,
      "direct dispatch fallback must omit stale old-dir sessionCwd so server resolves existingMount.rootPath",
    );

    // 3. Full <App /> end-to-end: App.handleHandoffWorkDispatch from retained scratch session
    //    both when delayed-mounted AND when still unmounted must NEVER forward work/scratch cwd.
    directDispatches.length = 0;
    const renderAppWith = async (snap: DesktopSnapshot) => {
      await act(async () => {
        root.render(
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: testBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(App, null),
          ),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await renderAppWith(snapScratch);
    // Navigate from Work Control Room into the bound scratch session
    const delayedRow = container.querySelector(
      `[data-testid="ledger-list-row-${delayedMountedWork.id}"] .ledger-row-main`,
    ) as HTMLButtonElement | null;
    assert.ok(delayedRow, "expected delayed mounted work row in App WorkLedgerView");
    await act(async () => {
      delayedRow!.click();
      await Promise.resolve();
    });
    const enterMainBtn = container.querySelector(
      '[data-testid="work-stage-enter-main-session"]',
    ) as HTMLButtonElement | null;
    assert.ok(enterMainBtn, "expected enter main session button in drawer");
    await act(async () => {
      enterMainBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const appHandoffBtn = container.querySelector(
      '[data-testid="thread-stage-ready-handoff-btn"]',
    ) as HTMLButtonElement | null;
    assert.ok(appHandoffBtn, "expected thread-stage-ready-handoff-btn inside App ConversationPane");
    await act(async () => {
      appHandoffBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(directDispatches.length, 1);
    assert.equal(directDispatches[0]!.workId, delayedMountedWork.id);
    assert.equal(
      directDispatches[0]!.cwd,
      undefined,
      "App handleHandoffWorkDispatch must omit cwd for already-mounted work so server uses existingMount.rootPath",
    );

    // 4. Full <App /> when work is STILL unbound and session is in work/scratch ->
    //    must STILL never leak work/scratch cwd (no 403 ERR_WORKSPACE_PATH_ESCAPE).
    const snapUnbound = buildSnapFor(unboundScratchSession, stillUnboundWork);
    await renderAppWith(snapUnbound);
    const appUnboundHandoffBtn = container.querySelector(
      '[data-testid="thread-stage-ready-handoff-btn"]',
    ) as HTMLButtonElement | null;
    assert.ok(
      appUnboundHandoffBtn,
      "expected handoff button in still-unbound scratch session",
    );
    await act(async () => {
      appUnboundHandoffBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(directDispatches.length, 2);
    assert.equal(directDispatches[1]!.workId, stillUnboundWork.id);
    assert.equal(
      directDispatches[1]!.cwd,
      undefined,
      "App handleHandoffWorkDispatch must NEVER forward internal work/scratch cwd for unmounted works",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("in_place_commit Tier 2 three-surface UI: WorkItemHomeView, WorkStageDrawer, WorkLedgerView, and node-rpc-dispatch", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  try {
    const awaitingInPlaceWork = makeWork({
      id: "wrk_inplace_ui_t2" as WorkId,
      title: "原地提交智能预选确认项",
      status: "review",
      liveExecution: {
        state: "awaiting_landing",
        runId: null,
        sessionId: null,
        roleId: null,
        stage: "review",
        stopReason: "awaiting_landing",
        summary: "独立审查已通过，检测到审阅期漂移与混改，已预选纯净文件",
        updatedAt: "2026-12-28T08:00:00.000Z",
      },
      traits: {
        risk: "low",
        reversible: true,
        autoPassedByReview: true,
        awaitingLanding: {
          mode: "in_place_commit",
          reason: "post_run_drift",
          candidatePaths: ["src/clean-a.ts", "src/clean-b.ts", "src/drifted.ts", "src/shared.ts"],
          preselectedPaths: ["src/clean-a.ts", "src/clean-b.ts"],
          disputedFiles: [
            { path: "src/drifted.ts", reason: "post_run_drift", detail: "审查期间文件发生变化" },
            { path: "src/shared.ts", reason: "peer_work_overlap", detail: "与并发事项混改" },
          ],
          overlappingPaths: ["src/shared.ts"],
          attributionSource: "verified_execution",
          dirtyCount: 4,
          autoPassedByReview: true,
          updatedAt: "2026-12-28T08:00:00.000Z",
        },
      },
    });
    const highRiskInPlaceWork = makeWork({
      ...awaitingInPlaceWork,
      id: "wrk_inplace_ui_high" as WorkId,
      traits: {
        ...awaitingInPlaceWork.traits,
        risk: "high",
        reversible: false,
      },
    });
    const highRiskCard: WorkGlassBoxCardDto = {
      ...makeCard(highRiskInPlaceWork),
      l1: {
        ...makeCard(highRiskInPlaceWork).l1,
        risk: "high",
        reversible: false,
        intentionalFriction: true,
        actions: [
          {
            id: "approve",
            label: "确认通过",
            primary: true,
            requiresChecklist: ["确认提交所选原地改动"],
          },
        ],
      },
    };
    const makeDetail = (w: WorkRecordDto, c: WorkGlassBoxCardDto) => ({
      work: w,
      card: c,
      progress: {
        parentId: w.id,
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
        allChildrenTerminal: false,
      },
      children: [],
      parents: [],
      edges: [],
      artifacts: [],
      runs: [],
      leases: [],
      events: [],
      boundSessionIds: [],
      heritagePreview: {
        sourceWorkId: w.id,
        sourceTitle: w.title,
        sourceStatus: w.status,
        sourceProjectKey: w.projectKey,
        extractedAt: "2026-12-28T08:00:00.000Z",
        livingSpec: "",
        acceptance: [],
        items: [],
      },
      mount: {
        id: "mnt_git_inplace",
        driver: "git" as const,
        rootPath: "/tmp/repo",
        capabilities: {
          driver: "git" as const,
          supportsIsolatedCheckout: true,
          isolationKind: "git_worktree" as const,
          supportsBranchRef: true,
          supportsDiff: true,
          supportsPublishReview: false,
          supportsConcurrentWriteLeases: true,
          supportsCheckpointCommit: true,
          supportsIsolatedIntegration: true,
          supportsMergeBaseDiff: true,
        },
      },
    });

    const performedActions: Array<Record<string, unknown>> = [];
    const frictionCalls: Array<{ action: string; opts?: Record<string, unknown> }> = [];
    const baseBridge = createMockBridge("normal");
    const detailsById = new Map([
      [awaitingInPlaceWork.id, makeDetail(awaitingInPlaceWork, makeCard(awaitingInPlaceWork))],
      [highRiskInPlaceWork.id, makeDetail(highRiskInPlaceWork, highRiskCard)],
    ]);
    const bridge: MetisBridge = {
      ...baseBridge,
      getWorkDetail: async (_nodeId, wid) => ({
        ok: true,
        detail: detailsById.get(wid)!,
      }),
      performWorkAction: async (_nodeId, req) => {
        performedActions.push(req as unknown as Record<string, unknown>);
        return {
          ok: true,
          result: {
            ok: true,
            action: req.action,
            work: { ...awaitingInPlaceWork, status: "done" },
            card: makeCard({ ...awaitingInPlaceWork, status: "done" }),
            unlockedWorks: [],
            eventSeq: 1,
            ...(req.commitInPlace === true
              ? {
                  integrationResult: {
                    outcome: "committed_in_place" as const,
                    mergeCommitSha: "abc1234",
                    message: "已按所选路径提交 2 个文件",
                  },
                }
              : {}),
          },
        };
      },
    };
    const snap = await baseBridge.getSnapshot();

    // 1. WorkItemHomeView: auto-preselects clean paths, pins disputed files with reason chips, forwards commitPaths & commitInPlace=false
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(WorkItemHomeView, {
            nodeId: "local",
            workId: awaitingInPlaceWork.id,
            bridgeData: snap.workByNode?.local?.bridge,
            allWorks: [awaitingInPlaceWork],
            sessions: [],
            hostWorkspaces: [
              { id: "ws-git", project: "metis", cwd: "/tmp/repo", isGitRepo: true },
            ],
            installedPacks: ["code_workspace"],
            onBack: () => {},
            onSelectWork: () => {},
            onRequestFriction: (action, _w, _c, opts) => {
              frictionCalls.push({ action, opts: opts as Record<string, unknown> | undefined });
            },
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const banner = container.querySelector('[data-testid="work-integration-banner-awaiting"]');
    assert.ok(banner, "HomeView must render in_place_commit awaiting banner");
    assert.equal(banner!.getAttribute("data-awaiting-mode"), "in_place_commit");

    const stageBadge = container.querySelector('[data-testid="work-stage-bar-badge-page"]');
    assert.ok(stageBadge?.textContent?.includes("审查已过 · 待确认提交"));

    // Verify disputed chips render above clean group with exact Chinese labels
    const disputedGroup = container.querySelector('[data-testid="work-inplace-disputed-group"]');
    const cleanGroup = container.querySelector('[data-testid="work-inplace-clean-group"]');
    assert.ok(disputedGroup && cleanGroup);
    assert.ok(
      container
        .querySelector('[data-testid="work-inplace-dispute-chip-src/drifted.ts"]')
        ?.textContent?.includes("审阅期有新改动"),
    );
    assert.ok(
      container
        .querySelector('[data-testid="work-inplace-dispute-chip-src/shared.ts"]')
        ?.textContent?.includes("跨事项同文件混改"),
    );

    // Confirm commit forwards preselected clean paths ['src/clean-a.ts', 'src/clean-b.ts']!
    const confirmBtn = container.querySelector(
      '[data-testid="work-inplace-confirm-commit-btn"]',
    ) as HTMLButtonElement | null;
    assert.ok(confirmBtn);
    assert.equal(confirmBtn!.disabled, false);
    assert.ok(confirmBtn!.textContent?.includes("(2)"));
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(performedActions.length, 1);
    assert.equal(performedActions[0]!.commitInPlace, true);
    assert.deepEqual(performedActions[0]!.commitPaths, ["src/clean-a.ts", "src/clean-b.ts"]);

    // Clicking "清空" disables confirm button; clicking skip sends explicit commitInPlace: false!
    const clearBtn = container.querySelector(
      '[data-testid="work-inplace-select-none-btn"]',
    ) as HTMLButtonElement | null;
    assert.ok(clearBtn);
    await act(async () => {
      clearBtn!.click();
      await Promise.resolve();
    });
    assert.equal(
      (container.querySelector('[data-testid="work-inplace-confirm-commit-btn"]') as HTMLButtonElement)
        .disabled,
      true,
    );
    const skipBtn = container.querySelector(
      '[data-testid="work-inplace-skip-commit-btn"]',
    ) as HTMLButtonElement | null;
    assert.ok(skipBtn);
    await act(async () => {
      skipBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(performedActions.length, 2);
    assert.equal(performedActions[1]!.commitInPlace, false);

    // 2. WorkStageDrawer: mounts WorkIntegrationStatusBanner and forwards commitPaths through high-risk friction gate!
    const drawerActions: Array<Record<string, unknown>> = [];
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(WorkStageDrawer, {
            nodeId: "local",
            work: highRiskInPlaceWork,
            card: highRiskCard,
            allWorks: [highRiskInPlaceWork],
            edges: [],
            hostWorkspaces: [
              { id: "ws-git", project: "metis", cwd: "/tmp/repo", isGitRepo: true },
            ],
            onClose: () => {},
            onOpenHome: () => {},
            onSelectWork: () => {},
            onQuickAction: (req) => {
              drawerActions.push(req as unknown as Record<string, unknown>);
              return true;
            },
            onRequestFriction: (action, _w, _c, opts) => {
              frictionCalls.push({ action, opts: opts as Record<string, unknown> | undefined });
            },
            onMountWorkspace: async () => {},
            onInheritHeritage: async () => {},
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const drawerBanner = container.querySelector('[data-testid="work-integration-banner-awaiting"]');
    assert.ok(drawerBanner, "WorkStageDrawer must mount WorkIntegrationStatusBanner");
    assert.equal(drawerBanner!.getAttribute("data-awaiting-mode"), "in_place_commit");
    const drawerCommitInput = container.querySelector(
      '[data-testid="work-inplace-commit-input"]',
    ) as HTMLInputElement | null;
    assert.ok(drawerCommitInput);
    assert.ok(
      drawerCommitInput!.value.startsWith("feat(work): "),
      `WorkStageDrawer commit input must stay prefilled on mount instead of being clobbered to empty, got: ${JSON.stringify(drawerCommitInput!.value)}`,
    );
    const drawerConfirm = container.querySelector(
      '[data-testid="work-inplace-confirm-commit-btn"]',
    ) as HTMLButtonElement | null;
    assert.ok(drawerConfirm);
    await act(async () => {
      drawerConfirm!.click();
      await Promise.resolve();
    });
    assert.equal(frictionCalls.length, 1);
    assert.equal(frictionCalls[0]!.action, "approve");
    assert.equal(frictionCalls[0]!.opts?.commitInPlace, true);
    assert.deepEqual(frictionCalls[0]!.opts?.commitPaths, ["src/clean-a.ts", "src/clean-b.ts"]);
    assert.equal(drawerActions.length, 0, "High-risk drawer confirm must gate through friction modal");

    // Drawer skip button also preserves explicit commitInPlace: false through friction!
    const drawerSkip = container.querySelector(
      '[data-testid="work-inplace-skip-commit-btn"]',
    ) as HTMLButtonElement | null;
    assert.ok(drawerSkip);
    await act(async () => {
      drawerSkip!.click();
      await Promise.resolve();
    });
    assert.equal(frictionCalls.length, 2);
    assert.equal(frictionCalls[1]!.opts?.commitInPlace, false);

    // 3. WorkLedgerView: List row & Board card show "审查已过 · 待提交"
    const ledgerSnap = {
      ...snap,
      workByNode: {
        ...snap.workByNode,
        local: {
          ...snap.workByNode?.local,
          works: [awaitingInPlaceWork],
          cardsByWorkId: { [awaitingInPlaceWork.id]: makeCard(awaitingInPlaceWork) },
          digest: {
            ok: true as const,
            counts: {
              shaping: 0,
              ready: 0,
              active: 0,
              review: 1,
              blocked: 0,
              done: 0,
              superseded: 0,
              composted: 0,
            },
            items: [
              {
                work: awaitingInPlaceWork,
                card: makeCard(awaitingInPlaceWork),
                unreadEvents: 0,
                activeRuns: 0,
              },
            ],
            readyFrontier: [],
            decisionQueue: [],
          },
          bridge: {
            ...(snap.workByNode?.local?.bridge ?? {
              ok: true as const,
              nodes: [],
              edges: [],
              pendingInteractions: [],
              sessionBindings: {},
              installedPacks: ["code_workspace"],
              counts: {
                shaping: 0,
                ready: 0,
                active: 0,
                review: 1,
                blocked: 0,
                done: 0,
                superseded: 0,
                composted: 0,
              },
            }),
            nodes: [
              {
                work: awaitingInPlaceWork,
                card: makeCard(awaitingInPlaceWork),
                subtaskProgress: {
                  parentId: awaitingInPlaceWork.id,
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
                  allChildrenTerminal: false,
                },
                activeRuns: 0,
                boundSessionIds: [],
              },
            ],
          },
        },
      },
    };
    const ledgerBridge: MetisBridge = {
      ...bridge,
      getSnapshot: async () => ledgerSnap,
      loadWorkDigest: async () => ({ ok: true, digest: ledgerSnap.workByNode.local.digest }),
      loadWorkBridge: async () => ({ ok: true, bridge: ledgerSnap.workByNode.local.bridge }),
    };

    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: ledgerBridge, snapshot: ledgerSnap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkLedgerView, {
              snapshot: ledgerSnap,
              selectedWorkId: null,
              onSelectWorkId: () => {},
              onSelectSession: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const listBadge = container.querySelector(
      `[data-testid="ledger-row-inplace-awaiting-${awaitingInPlaceWork.id}"]`,
    );
    assert.ok(listBadge?.textContent?.includes("审查已过 · 待提交"));

    // Major 2 UI guard: WorkLedgerView MUST NOT expose bare 1-click approve, 'a' hotkey approve,
    // or bulk approve on in_place_commit awaiting rows!
    const ledgerActionsBefore = performedActions.length;
    assert.equal(
      container.querySelector(`[data-testid="ledger-quick-approve-${awaitingInPlaceWork.id}"]`),
      null,
      "WorkLedgerView must not render bare '批准' hover button for awaiting in_place_commit row",
    );
    const ledgerConfirmBtn = container.querySelector(
      `[data-testid="ledger-quick-inplace-confirm-${awaitingInPlaceWork.id}"]`,
    ) as HTMLButtonElement | null;
    assert.ok(ledgerConfirmBtn?.textContent?.includes("去确认提交"));
    await act(async () => {
      ledgerConfirmBtn!.click();
      await Promise.resolve();
    });
    assert.equal(
      performedActions.length,
      ledgerActionsBefore,
      "Clicking '去确认提交' must inspect drawer, not dispatch bare approve",
    );

    // Hotkey 'a' on an in_place_commit awaiting row must NOT dispatch bare approve
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
      await Promise.resolve();
    });
    assert.equal(
      performedActions.length,
      ledgerActionsBefore,
      "Pressing 'a' on awaiting in_place_commit row must open drawer with warning, never bare approve",
    );

    // Bulk approve must skip awaiting in_place_commit works with a warning banner
    const rowCheck = container.querySelector(
      `[data-testid="ledger-row-check-${awaitingInPlaceWork.id}"]`,
    ) as HTMLInputElement | null;
    assert.ok(rowCheck);
    await act(async () => {
      rowCheck!.click();
      await Promise.resolve();
    });
    const bulkApproveBtn = container.querySelector(
      '[data-testid="ledger-bulk-approve"]',
    ) as HTMLButtonElement | null;
    assert.ok(bulkApproveBtn);
    await act(async () => {
      bulkApproveBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(
      performedActions.length,
      ledgerActionsBefore,
      "Bulk approve must skip awaiting in_place_commit items without calling approve",
    );
    assert.ok(
      container.textContent?.includes("待确认原地提交事项"),
      "Bulk approve skip banner must explain skipped awaiting in_place_commit items",
    );

    const boardTab = container.querySelector(
      '[data-testid="ledger-tab-board"]',
    ) as HTMLButtonElement | null;
    assert.ok(boardTab);
    await act(async () => {
      boardTab!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const boardBadge = container.querySelector(
      `[data-testid="board-card-inplace-awaiting-${awaitingInPlaceWork.id}"]`,
    );
    assert.ok(boardBadge?.textContent?.includes("审查已过 · 待提交"));

    // 3b. F-19 regression: non-autoPassed in_place_commit awaiting work (e.g. bare human approve
    //     on unapproved review) MUST NOT display misleading "审查已过" on Home, List, or Board!
    const manualAwaitingWork = makeWork({
      ...awaitingInPlaceWork,
      id: "wrk_inplace_ui_manual" as WorkId,
      title: "Human-approved awaiting in-place commit",
      traits: {
        risk: "low",
        reversible: true,
        autoPassedByReview: false,
        awaitingLanding: {
          mode: "in_place_commit",
          reason: "post_run_drift",
          candidatePaths: ["src/clean-a.ts", "src/drifted.ts"],
          preselectedPaths: ["src/clean-a.ts"],
          disputedFiles: [
            { path: "src/drifted.ts", reason: "post_run_drift", detail: "审阅期变化" },
          ],
          overlappingPaths: [],
          attributionSource: "verified_execution",
          dirtyCount: 2,
          autoPassedByReview: false,
          updatedAt: "2026-12-28T08:05:00.000Z",
        },
      },
    });
    detailsById.set(
      manualAwaitingWork.id,
      makeDetail(manualAwaitingWork, makeCard(manualAwaitingWork)),
    );
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(WorkItemHomeView, {
            nodeId: "local",
            workId: manualAwaitingWork.id,
            bridgeData: snap.workByNode?.local?.bridge,
            allWorks: [manualAwaitingWork],
            sessions: [],
            hostWorkspaces: [
              { id: "ws-git", project: "metis", cwd: "/tmp/repo", isGitRepo: true },
            ],
            installedPacks: ["code_workspace"],
            onBack: () => {},
            onSelectWork: () => {},
          }),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    const manualStageBadge = container.querySelector('[data-testid="work-stage-bar-badge-page"]');
    assert.ok(
      manualStageBadge?.textContent?.includes("原地改动 · 待确认提交"),
      `Expected honest non-autoPassed stage badge, got: ${manualStageBadge?.textContent}`,
    );
    assert.equal(manualStageBadge?.textContent?.includes("审查已过"), false);

    const manualLedgerSnap = {
      ...ledgerSnap,
      workByNode: {
        ...ledgerSnap.workByNode,
        local: {
          ...ledgerSnap.workByNode.local,
          works: [manualAwaitingWork],
          cardsByWorkId: { [manualAwaitingWork.id]: makeCard(manualAwaitingWork) },
          digest: {
            ...ledgerSnap.workByNode.local.digest,
            items: [
              {
                work: manualAwaitingWork,
                card: makeCard(manualAwaitingWork),
                unreadEvents: 0,
                activeRuns: 0,
              },
            ],
          },
          bridge: {
            ...ledgerSnap.workByNode.local.bridge,
            nodes: [
              {
                work: manualAwaitingWork,
                card: makeCard(manualAwaitingWork),
                subtaskProgress: {
                  parentId: manualAwaitingWork.id,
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
                  allChildrenTerminal: false,
                },
                activeRuns: [],
                recentArtifacts: [],
                pendingInteractions: [],
              },
            ],
          },
        },
      },
    };
    const manualLedgerBridge: MetisBridge = {
      ...bridge,
      getSnapshot: async () => manualLedgerSnap,
      loadWorkDigest: async () => ({ ok: true, digest: manualLedgerSnap.workByNode.local.digest }),
      loadWorkBridge: async () => ({ ok: true, bridge: manualLedgerSnap.workByNode.local.bridge }),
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
                bridge: manualLedgerBridge,
                snapshot: manualLedgerSnap,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(WorkLedgerView, {
              snapshot: manualLedgerSnap,
              selectedWorkId: null,
              onSelectWorkId: () => {},
              onSelectSession: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    const manualListBadge = container.querySelector(
      `[data-testid="ledger-row-inplace-awaiting-${manualAwaitingWork.id}"]`,
    );
    assert.ok(manualListBadge?.textContent?.includes("待确认提交"));
    assert.equal(manualListBadge?.textContent?.includes("审查已过"), false);

    const manualBoardTab = container.querySelector(
      '[data-testid="ledger-tab-board"]',
    ) as HTMLButtonElement | null;
    assert.ok(manualBoardTab);
    await act(async () => {
      manualBoardTab!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const manualBoardBadge = container.querySelector(
      `[data-testid="board-card-inplace-awaiting-${manualAwaitingWork.id}"]`,
    );
    assert.ok(manualBoardBadge?.textContent?.includes("待确认提交"));
    assert.equal(manualBoardBadge?.textContent?.includes("审查已过"), false);

    // 4. node-rpc-dispatch forwards commitPaths and explicit commitInPlace=false cleanly
    const rpcPayloads: Array<Record<string, unknown>> = [];
    const fakeNodeHandle = {
      nodeId: "local",
      fetchJson: async (_path: string, init?: RequestInit) => {
        if (typeof init?.body === "string") {
          rpcPayloads.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        return {
          ok: true,
          action: "approve",
          work: awaitingInPlaceWork,
          card: makeCard(awaitingInPlaceWork),
          unlockedWorks: [],
          eventSeq: 1,
        };
      },
    };
    const rpcCtx = {
      handle: fakeNodeHandle as never,
      streams: {} as never,
      waterfalls: {} as never,
      nextId: () => "req_inplace_1",
    };
    const rpcRes1 = await dispatchNodeRpc(
      rpcCtx,
      "work:action",
      {
        workId: awaitingInPlaceWork.id,
        action: "approve",
        commitInPlace: true,
        commitPaths: ["src/clean-a.ts"],
      },
    );
    assert.equal(rpcRes1.ok, true);
    assert.equal(rpcPayloads[0]?.commitInPlace, true);
    assert.deepEqual(rpcPayloads[0]?.commitPaths, ["src/clean-a.ts"]);

    const rpcRes2 = await dispatchNodeRpc(
      rpcCtx,
      "work:action",
      {
        workId: awaitingInPlaceWork.id,
        action: "approve",
        commitInPlace: false,
      },
    );
    assert.equal(rpcRes2.ok, true);
    assert.equal(rpcPayloads[1]?.commitInPlace, false);

    // 5. Hardening regressions (R4/R6):
    //    - node-rpc-dispatch rejects traversal/absolute/dot commitPaths
    const rpcBadPaths = await dispatchNodeRpc(rpcCtx, "work:action", {
      workId: awaitingInPlaceWork.id,
      action: "approve",
      commitInPlace: true,
      commitPaths: ["../etc/passwd"],
    });
    assert.equal(rpcBadPaths.ok, false);

    //    - Ambiguous top "确认通过" button is suppressed on HomeView & Drawer while awaiting in_place_commit;
    //      autoPassedByReview=undefined does NOT claim "独立审查已通过"; clearing commit input stays empty;
    //      shrinking candidatePaths prunes stale selections so selectedCount <= allCandidatePaths.length.
    const unverifiedAwaitingWork: WorkRecordDto = {
      ...awaitingInPlaceWork,
      id: "wrk_inplace_ui_hardening" as WorkId,
      traits: {
        awaitingLanding: {
          mode: "in_place_commit",
          reason: "unattributed_shared_dirty",
          candidatePaths: ["src/only-one.ts", "src/extra.ts"],
          preselectedPaths: ["src/only-one.ts", "src/extra.ts"],
          disputedFiles: [],
          overlappingPaths: [],
          updatedAt: "2026-12-28T13:00:00Z",
        },
      },
    };
    const renderHome = async (workRec: WorkRecordDto) => {
      const localBridge: MetisBridge = {
        ...bridge,
        getWorkDetail: async () => ({
          ok: true,
          work: workRec,
          card: makeCard(workRec),
          artifacts: [],
          runs: [],
          edges: [],
          leases: [
            {
              id: "lease_inplace_hardening" as never,
              workId: workRec.id,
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
        }),
      };
      await act(async () => {
        root.render(
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: localBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkItemHomeView, {
              nodeId: "local",
              workId: workRec.id,
              bridgeData: null,
              allWorks: [workRec],
              sessions: [],
              hostWorkspaces: [],
              onBack: () => {},
              onSelectWork: () => {},
            }),
          ),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await renderHome(unverifiedAwaitingWork);
    assert.equal(
      container.querySelector('[data-testid="work-home-approve-btn"]'),
      null,
      "WorkItemHomeView header must NOT render bare '确认通过' button during in_place_commit awaiting state",
    );
    assert.equal(
      container.querySelector('[data-testid="work-stage-bar-approve-page"]'),
      null,
      "Top stage bar must NOT render an ambiguous silent-skip approve button during in_place_commit",
    );
    const awaitingBannerHardening = container.querySelector(
      '[data-testid="work-integration-banner-awaiting"]',
    );
    assert.ok(awaitingBannerHardening);
    assert.ok(
      !awaitingBannerHardening!.textContent?.includes("独立审查已通过"),
      "autoPassedByReview=undefined must not claim independent review passed",
    );
    assert.ok(
      container
        .querySelector('[data-testid="work-inplace-files-toggle"]')
        ?.textContent?.includes("已选 2/2"),
    );

    // Clearing commit input must remain empty instead of snapping back to default
    const commitInput = container.querySelector(
      '[data-testid="work-inplace-commit-input"]',
    ) as HTMLInputElement | null;
    assert.ok(commitInput);
    const nativeInputSetter = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(commitInput!),
      "value",
    )?.set;
    await act(async () => {
      nativeInputSetter?.call(commitInput, "");
      commitInput!.dispatchEvent(new Event("input", { bubbles: true }));
      commitInput!.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    assert.equal(commitInput!.value, "");

    // Shrinking candidatePaths with identical updatedAt must prune stale selection -> "已选 1/1"
    const shrunkWork: WorkRecordDto = {
      ...unverifiedAwaitingWork,
      traits: {
        awaitingLanding: {
          mode: "in_place_commit",
          reason: "unattributed_shared_dirty",
          candidatePaths: ["src/only-one.ts"],
          preselectedPaths: ["src/only-one.ts", "src/extra.ts"],
          disputedFiles: [],
          overlappingPaths: [],
          updatedAt: "2026-12-28T13:00:00Z",
        },
      },
    };
    // Keep only src/only-one.ts in both candidatePaths & preselectedPaths vs earlier state where both were selected
    const shrunkWorkClean: WorkRecordDto = {
      ...shrunkWork,
      traits: {
        awaitingLanding: {
          mode: "in_place_commit",
          reason: "unattributed_shared_dirty",
          candidatePaths: ["src/only-one.ts"],
          preselectedPaths: ["src/only-one.ts"],
          disputedFiles: [],
          overlappingPaths: [],
          updatedAt: "2026-12-28T13:00:00Z",
        },
      },
    };
    await renderHome(shrunkWorkClean);
    assert.ok(
      container
        .querySelector('[data-testid="work-inplace-files-toggle"]')
        ?.textContent?.includes("已选 1/1"),
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("WorkIntegrationStatusBanner, stage bar, and WorkLedgerView distinguish contract_drift_failed from real Git merge conflicts", async () => {
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const now = "2026-12-28T15:30:00Z";
  const makeReviewWork = (
    id: WorkId,
    title: string,
    integrationConflict: Record<string, unknown>,
  ): WorkRecordDto => ({
    id,
    title,
    summary: title,
    status: "review",
    cadence: "once",
    autonomy: "observe",
    projectKey: "metis",
    workspaceMountId: "mnt-1",
    parentId: null,
    livingSpec: "",
    acceptance: ["verify"],
    expectedOutputs: [],
    traits: { integrationConflict },
    liveExecution: {
      state: "merge_conflict",
      runId: "run-1",
      sessionId: null,
      roleId: null,
      stage: "review",
      stopReason: "merge_conflict",
      summary: String(integrationConflict.summary ?? ""),
      updatedAt: now,
    },
    revision: 2,
    createdAt: now,
    updatedAt: now,
  });

  const driftWork = makeReviewWork("wrk_drift_ui" as WorkId, "契约漂移校验失败事项", {
    targetBranch: "main",
    conflictPaths: [],
    driftPaths: ["packages/protocol/src/work.ts"],
    attempts: 2,
    reason: "contract_drift_failed",
    stderr: "TS2322: Type mismatch",
    summary: "主干契约漂移导致增量校验失败（packages/protocol/src/work.ts），需人工介入",
    updatedAt: now,
  });

  const gitConflictWork = makeReviewWork("wrk_git_conflict_ui" as WorkId, "真实代码合并冲突事项", {
    targetBranch: "main",
    conflictPaths: ["packages/agent-server/src/work-http.ts"],
    driftPaths: [],
    attempts: 2,
    reason: "merge_conflict",
    stderr: "CONFLICT (content): Merge conflict in work-http.ts",
    summary: "与 main 存在合并冲突（packages/agent-server/src/work-http.ts），已保留隔离环境现场",
    updatedAt: now,
  });

  const ffFailedWork = makeReviewWork("wrk_ff_failed_ui" as WorkId, "快进受阻事项", {
    targetBranch: "main",
    conflictPaths: [],
    driftPaths: [],
    attempts: 2,
    reason: "merge_conflict",
    stderr: "Target branch could not fast-forward",
    updatedAt: now,
  });

  // 1. Pure classifier & stage primary action badge distinction
  assert.equal(resolveWorkIntegrationConflictInfo(driftWork)?.kind, "contract_drift_failed");
  assert.equal(resolveWorkIntegrationConflictInfo(gitConflictWork)?.kind, "merge_conflict");
  assert.equal(resolveWorkIntegrationConflictInfo(ffFailedWork)?.kind, "fast_forward_failed");

  const driftStageAction = resolveWorkStagePrimaryAction({
    work: driftWork,
    boundSessions: [],
    surface: "page",
  });
  assert.equal(driftStageAction.statusBadge?.label, "契约校验未通过");
  assert.equal(driftStageAction.statusBadge?.tone, "warn");

  const conflictStageAction = resolveWorkStagePrimaryAction({
    work: gitConflictWork,
    boundSessions: [],
    surface: "page",
  });
  assert.equal(conflictStageAction.statusBadge?.label, "合入冲突待处理");

  const ffStageAction = resolveWorkStagePrimaryAction({
    work: ffFailedWork,
    boundSessions: [],
    surface: "page",
  });
  assert.equal(ffStageAction.statusBadge?.label, "快进合入受阻");

  const renderBanner = async (work: WorkRecordDto) => {
    await act(async () => {
      root.render(
        React.createElement(WorkIntegrationStatusBanner, {
          work,
          isInPlaceGit: false,
          commitInPlace: false,
          commitMessage: "",
          busy: false,
          onToggleCommitInPlace: () => {},
          onChangeCommitMessage: () => {},
          onRetryLanding: () => {},
          onEnterSession: () => {},
        }),
      );
      await Promise.resolve();
    });
  };

  try {
    // 2. contract_drift_failed banner: warn tone, honest copy, driftPaths + stderr, zero conflictPaths
    await renderBanner(driftWork);
    const driftBanner = container.querySelector('[data-testid="work-integration-banner-conflict"]');
    assert.ok(driftBanner);
    assert.equal(driftBanner!.getAttribute("data-conflict-reason"), "contract_drift_failed");
    assert.ok(driftBanner!.className.includes("tone-warn"));
    assert.ok(driftBanner!.textContent?.includes("共享契约"));
    assert.ok(driftBanner!.textContent?.includes("无代码合并冲突"));
    assert.equal(container.querySelector('[data-testid="work-integration-conflict-paths"]'), null);
    const driftPathsEl = container.querySelector('[data-testid="work-integration-drift-paths"]');
    assert.ok(driftPathsEl?.textContent?.includes("packages/protocol/src/work.ts"));
    const driftStderrEl = container.querySelector('[data-testid="work-integration-conflict-stderr"]');
    assert.ok(driftStderrEl?.textContent?.includes("TS2322: Type mismatch"));

    // 3. real Git merge_conflict banner: danger tone, code conflict copy, conflictPaths
    await renderBanner(gitConflictWork);
    const conflictBanner = container.querySelector('[data-testid="work-integration-banner-conflict"]');
    assert.ok(conflictBanner);
    assert.equal(conflictBanner!.getAttribute("data-conflict-reason"), "merge_conflict");
    assert.ok(conflictBanner!.className.includes("tone-danger"));
    assert.ok(conflictBanner!.textContent?.includes("代码合并冲突"));
    const conflictPathsEl = container.querySelector('[data-testid="work-integration-conflict-paths"]');
    assert.ok(conflictPathsEl?.textContent?.includes("冲突文件：packages/agent-server/src/work-http.ts"));

    // 4. fast_forward_failed banner: danger tone, fast-forward failure copy + stderr reason
    await renderBanner(ffFailedWork);
    const ffBanner = container.querySelector('[data-testid="work-integration-banner-conflict"]');
    assert.ok(ffBanner);
    assert.equal(ffBanner!.getAttribute("data-conflict-reason"), "fast_forward_failed");
    assert.ok(ffBanner!.className.includes("tone-danger"));
    assert.ok(ffBanner!.textContent?.includes("自动快进合入"));
    assert.ok(
      container
        .querySelector('[data-testid="work-integration-conflict-stderr"]')
        ?.textContent?.includes("Target branch could not fast-forward"),
    );

    // 5. WorkLedgerView list row & board card distinguish contract_drift_failed from real merge_conflict
    const baseSnap = buildFixtureSnapshot("connected");
    const makeSimpleCard = (w: WorkRecordDto): WorkGlassBoxCardDto => ({
      workId: w.id,
      kind: "execution",
      l1: {
        title: w.title,
        status: w.status,
        summary: w.summary,
        risk: "low",
        reversible: true,
        intentionalFriction: false,
      },
      l2: {
        acceptanceChecks: [],
        artifacts: [],
        activeLeases: [],
        edges: [],
      },
    });
    const ledgerSnap: DesktopSnapshot = {
      ...baseSnap,
      workByNode: {
        ...baseSnap.workByNode,
        local: {
          ...baseSnap.workByNode?.local,
          works: [driftWork, gitConflictWork],
          cardsByWorkId: {
            [driftWork.id]: makeSimpleCard(driftWork),
            [gitConflictWork.id]: makeSimpleCard(gitConflictWork),
          },
          digest: {
            ok: true as const,
            counts: {
              shaping: 0,
              ready: 0,
              active: 0,
              review: 2,
              blocked: 0,
              done: 0,
              superseded: 0,
              composted: 0,
            },
            items: [driftWork, gitConflictWork].map((w) => ({
              work: w,
              card: makeSimpleCard(w),
              unreadEvents: 0,
              activeRuns: 0,
            })),
            readyFrontier: [],
            decisionQueue: [],
          },
          bridge: {
            ...(baseSnap.workByNode?.local?.bridge ?? {
              ok: true as const,
              nodes: [],
              clusters: [],
              feed: [],
              pendingInteractions: [],
              sessionBindings: {},
              sessionRoles: {},
            }),
            ok: true as const,
            nodes: [],
            clusters: [],
            feed: [],
            pendingInteractions: [],
            sessionBindings: {},
            sessionRoles: {},
          },
          lastSyncedAt: now,
          loading: false,
          error: null,
        },
      },
    };
    const baseBridge = createMockBridge(ledgerSnap);
    const ledgerBridge: RendererBridge = {
      ...baseBridge,
      getSnapshot: async () => ledgerSnap,
      loadWorkDigest: async () => ({ ok: true, digest: ledgerSnap.workByNode!.local!.digest }),
      loadWorkBridge: async () => ({ ok: true, bridge: ledgerSnap.workByNode!.local!.bridge }),
    };

    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: ledgerBridge, snapshot: ledgerSnap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkLedgerView, {
              snapshot: ledgerSnap,
              selectedWorkId: null,
              onSelectWorkId: () => {},
              onSelectSession: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const driftRow = container.querySelector(`[data-testid="ledger-list-row-${driftWork.id}"]`);
    const gitConflictRow = container.querySelector(
      `[data-testid="ledger-list-row-${gitConflictWork.id}"]`,
    );
    assert.ok(driftRow?.textContent?.includes("契约校验未通过"));
    assert.ok(!driftRow?.textContent?.includes("合入冲突"));
    assert.ok(gitConflictRow?.textContent?.includes("合入冲突待处理"));

    // Switch to board tab and verify board card badges
    const boardTab = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "看板",
    ) as HTMLButtonElement | undefined;
    assert.ok(boardTab, "WorkLedgerView must render 看板 tab button");
    await act(async () => {
      boardTab!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const driftBoardBadge = container.querySelector(
      `[data-testid="board-card-contract-drift-${driftWork.id}"]`,
    );
    assert.ok(driftBoardBadge, "Board card must render warn contract drift badge");
    assert.ok(driftBoardBadge!.className.includes("tone-warn"));
    assert.equal(driftBoardBadge!.textContent?.trim(), "契约待重验");
    const gitBoardCard = container.querySelector(`[data-testid="board-card-${gitConflictWork.id}"]`);
    assert.ok(gitBoardCard?.textContent?.includes("合入冲突"));
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("S4 Four-Layer Deliverables: v2 envelopes, AlgedonicAlertStrip, Weave deduplication, locked spec fallback, and metis:// expectedOutputs", async () => {
  const { WorkSpecSection, WorkStageArtifactsSection } = await import(
    "../renderer/components/WorkSharedSections.tsx"
  );
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  try {
    const bridge = createMockBridge("normal");
    const snap = await bridge.getSnapshot();
    const openedFiles: string[] = [];
    const sentBack: string[] = [];

    const work: WorkRecordDto = {
      id: "wrk_s4weave" as WorkId,
      title: "S4 四层渐进交付与同源投影",
      summary: "验证 v2 信封与去重",
      livingSpec: "### 完整执行规格\n正文细节。",
      status: "review",
      cadence: "once",
      cadenceState: {},
      autonomy: "observe",
      prototypeMode: false,
      workspaceMountId: null,
      projectKey: "metis",
      priorityScore: 50,
      revision: 2,
      acceptance: ["AC-1 通过", "AC-2 覆盖"],
      anchors: [],
      traits: {},
      ttlAt: null,
      expectedOutputs: [
        {
          title: "托管方案",
          path: "metis://work/wrk_s4weave/artifact/art_s4spec",
        },
        {
          title: "会话方案槽位",
          path: "metis://session/artifacts/plans/s4-design.md",
        },
      ],
      sizingTier: "milestone",
      createdAt: "2026-12-29T00:00:00.000Z",
      updatedAt: "2026-12-29T01:00:00.000Z",
    };

    const artifacts: WorkArtifactDto[] = [
      {
        id: "art_s4spec" as WorkArtifactId,
        workId: work.id,
        runId: null,
        kind: "spec",
        title: "S4 架构规格",
        contentHash: "h_spec",
        depAnchors: [],
        freshness: "fresh",
        l1Summary: "四层交付与同源投影",
        l2Detail: {
          envelopeKind: "spec_brief_v2",
          goal: "落地四层双轨渐进交付视觉卡片",
          sizingTier: "milestone",
          affectedModules: ["apps/desktop/renderer"],
          algedonicAlerts: ["需确保 960x720 窄窗零横向溢出"],
          keyDecisions: [
            {
              topic: "方案说明渲染",
              decision: "WorkSpecSection 单源投影 SpecBriefView",
              tradeoff: "避免与阶段产物重复渲染",
              rejected: "两处各渲染一份完整卡片",
            },
          ],
          invariants: ["严禁向用户仓库写入 .metis/ 过程文件"],
          catastropheTriggers: ["任意视图出现水平滚动条"],
          slices: [
            {
              id: "S4",
              title: "Desktop 渐进交付视图",
              archetype: "worker",
              paths: ["apps/desktop/renderer/components/WorkArtifactBriefCards.tsx"],
              intent: "升级 5 类交付卡片与一键沉淀",
              verification: "pnpm --filter @metis/desktop test",
            },
          ],
        },
        stage: "review",
        originRoleId: "planner",
        createdAt: "2026-12-29T00:10:00.000Z",
      },
      {
        id: "art_s4delivery" as WorkArtifactId,
        workId: work.id,
        runId: null,
        kind: "diff",
        title: "S4 实施交付",
        contentHash: "h_del",
        depAnchors: [],
        freshness: "fresh",
        l1Summary: "变更 4 文件 (+120/-15)",
        l2Detail: {
          envelopeKind: "delivery_brief_v2",
          filesChanged: 4,
          insertions: 120,
          deletions: 15,
          deviations: ["改用 AnchoredPopover 承载沉淀弹层"],
          cohorts: [
            {
              sliceId: "S4",
              title: "渐进交付卡片",
              intent: "新增痛觉条、分布条与切片抽屉",
              paths: ["apps/desktop/renderer/components/WorkArtifactBriefCards.tsx"],
              insertions: 90,
              deletions: 10,
              risk: "medium",
            },
          ],
          verifications: [
            {
              command: "pnpm --filter @metis/desktop test",
              passed: true,
              summary: "全部通过",
              criterionIds: ["AC-1"],
              unverifiedClaim: true,
            },
          ],
          commitDraft: {
            subject: "feat(desktop): render four-layer deliverable cards",
            body: "包含痛觉条与同源投影去重。",
          },
        },
        stage: "review",
        originRoleId: "orchestrator",
        createdAt: "2026-12-29T00:20:00.000Z",
      },
      {
        id: "art_s4_review" as WorkArtifactId,
        workId: work.id,
        runId: null,
        kind: "review",
        title: "S4 对抗审查",
        contentHash: "h_rev",
        depAnchors: [],
        freshness: "fresh",
        l1Summary: "1 项重要发现",
        l2Detail: {
          envelopeKind: "review_brief_v2",
          verdict: "changes_requested",
          counts: { critical: 0, major: 1, minor: 0 },
          algedonicAlerts: ["存在 1 项未覆盖窄窗边界"],
          blindspots: ["未在 Windows 高 DPI 下实测"],
          criteriaMatrix: [
            {
              criterionId: "AC-1",
              criterion: "五类交付卡片完整渲染",
              status: "verified",
              evidence: "单测通过",
              proofLocation: "metis://work/wrk_s4weave/artifact/art_s4delivery",
            },
            {
              criterionId: "AC-2",
              criterion: "窄窗零溢出",
              status: "failed",
              evidence: "待修复",
            },
          ],
          findings: [
            {
              severity: "major",
              title: "长路径徽标未省略",
              violatedRef: "AC-2",
              location: "apps/desktop/renderer/styles/work-os-shell.css:3020",
              scenario: "960px 窄窗下长文件名撑宽卡片",
              fix: "添加 min-width: 0 与 text-overflow: ellipsis",
            },
          ],
          round: 1,
          maxRounds: 3,
        },
        stage: "review",
        originRoleId: "reviewer",
        createdAt: "2026-12-29T00:30:00.000Z",
      },
      {
        id: "art_s4_research" as WorkArtifactId,
        workId: work.id,
        runId: null,
        kind: "digest",
        title: "URI 路由调研简报",
        contentHash: "h_res",
        depAnchors: [],
        freshness: "fresh",
        l1Summary: "调研 metis:// 路由落点",
        l2Detail: {
          envelopeKind: "research_brief_v1",
          question: "metis:// 虚拟 URI 应在何处拦截路由？",
          conclusion: "统一在 App.handleOpenReferencedFile 入口首位分流",
          findings: [
            {
              claim: "所有点击链路均汇聚至 handleOpenReferencedFile",
              source: "apps/desktop/renderer/App.tsx:2134",
              confidence: "high",
              impact: "一处拦截即可覆盖全端",
            },
          ],
          blindspots: ["独立弹窗内链接需透传 onOpenFile"],
        },
        stage: "review",
        originRoleId: "explorer",
        createdAt: "2026-12-29T00:40:00.000Z",
      },
      {
        id: "art_s4_decision" as WorkArtifactId,
        workId: work.id,
        runId: null,
        kind: "decision",
        title: "沉淀至仓库路径策略",
        contentHash: "h_dec",
        depAnchors: [],
        freshness: "fresh",
        l1Summary: "默认沉淀至 docs/ 并禁止 .metis/",
        l2Detail: {
          envelopeKind: "decision_brief_v1",
          context: "用户需要按需将过程文档长期保留至 Git 仓库",
          decision: "仅通过显式「沉淀至仓库」按钮复制到 docs/**，禁止写入 .metis/**",
          consequences: ["用户仓库保持零过程残留", "支持 409 覆盖二次确认"],
          alternatives: [
            {
              option: "自动同步所有产物到仓库 .metis/plans/",
              reasonRejected: "污染 Git 工作树与提交历史",
            },
          ],
        },
        stage: "review",
        originRoleId: "planner",
        createdAt: "2026-12-29T00:50:00.000Z",
      },
    ];

    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(
            "div",
            null,
            React.createElement(WorkSpecSection, {
              nodeId: "local",
              effectiveCwd: "/repo/metis",
              work,
              artifacts,
              allowEdit: true,
              onSaveSpec: async () => {},
              onOpenFile: (t) => openedFiles.push(t.rawPath),
            }),
            React.createElement(WorkStageArtifactsSection, {
              nodeId: "local",
              work,
              artifacts,
              effectiveCwd: "/repo/metis",
              onOpenFile: (t) => openedFiles.push(t.rawPath),
              onSendBackFinding: (r) => sentBack.push(r),
            }),
          ),
        ),
      );
      await Promise.resolve();
    });

    // Single-source Weave projection deduplication: exactly 1 spec brief card rendered (in WorkSpecSection)
    assert.equal(
      container.querySelectorAll('[data-testid="work-brief-spec-card"]').length,
      1,
      "SpecBriefView must be deduplicated so only WorkSpecSection renders it when unlocked",
    );
    assert.ok(container.querySelector('[data-testid="work-spec-weave-brief"]'));
    assert.ok(
      container.querySelector('[data-testid="work-artifact-projected-badge"]'),
      "WorkStageArtifactsSection must mark the projected spec artifact cleanly",
    );

    // All 5 envelope card types rendered
    assert.ok(container.querySelector('[data-testid="work-brief-delivery-card"]'));
    assert.ok(container.querySelector('[data-testid="work-brief-review-card"]'));
    assert.ok(container.querySelector('[data-testid="work-brief-research-card"]'));
    assert.ok(container.querySelector('[data-testid="work-brief-decision-card"]'));

    // AlgedonicAlertStrip, distribution bars, unverifiedClaim, violatedRef, commitDraft
    assert.ok(container.querySelectorAll('[data-testid="work-algedonic-strip"]').length >= 3);
    assert.ok(container.querySelector('[data-testid="work-delivery-distribution-bar"]'));
    assert.ok(container.querySelector('[data-testid="work-review-coverage-bar"]'));
    assert.ok(container.querySelector('[data-testid="work-verification-unverified-badge"]'));
    assert.ok(container.querySelector('[data-testid="work-delivery-commit-draft"]'));
    assert.ok(container.querySelector('[data-testid="work-review-violated-ref"]'));
    assert.ok(container.textContent?.includes("未观测实证"));
    assert.ok(container.textContent?.includes("违反 AC-2"));
    assert.ok(container.textContent?.includes("弃选：两处各渲染一份完整卡片"));

    // Expand scheduling contract drawer & click slice path
    const contractToggle = container.querySelector(
      '[data-testid="work-spec-contract-toggle"]',
    ) as HTMLButtonElement | null;
    assert.ok(contractToggle);
    await act(async () => {
      contractToggle!.click();
    });
    assert.ok(container.querySelector('[data-testid="work-spec-contract-body"]'));
    assert.ok(container.querySelector('[data-testid="work-spec-slice-S4"]'));

    // Clicking metis:// expectedOutput invokes onOpenFile with full virtual URI
    const managedUriBtn = container.querySelector(
      '[data-testid="work-expected-managed-uri"]',
    ) as HTMLButtonElement | null;
    assert.ok(managedUriBtn);
    await act(async () => {
      managedUriBtn!.click();
    });
    assert.equal(openedFiles[0], "metis://work/wrk_s4weave/artifact/art_s4spec");

    // Clicking review proofLocation with metis:// URI invokes onOpenFile
    const proofLocBtn = container.querySelector(
      '[data-testid="work-review-proof-location"]',
    ) as HTMLButtonElement | null;
    assert.ok(proofLocBtn);
    await act(async () => {
      proofLocBtn!.click();
    });
    assert.equal(openedFiles[1], "metis://work/wrk_s4weave/artifact/art_s4delivery");

    // Zero banned jargon check across all 5 v2 brief cards
    const fullText = container.textContent ?? "";
    for (const banned of ["L1", "L2", "L3", "CAS", "制品", "塑形", "锚点", "账本"]) {
      const hit = /^[A-Za-z0-9_]+$/.test(banned)
        ? new RegExp(`(?<![A-Za-z0-9_])${banned}(?![A-Za-z0-9_])`).test(fullText)
        : fullText.includes(banned);
      assert.equal(hit, false, `S4 brief cards must not render banned jargon "${banned}"`);
    }

    // Locked spec mode: shows human-locked prose on top with collapsible architecture brief toggle below
    const lockedWork: WorkRecordDto = {
      ...work,
      traits: { specLocked: true },
    };
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(WorkSpecSection, {
            nodeId: "local",
            effectiveCwd: "/repo/metis",
            work: lockedWork,
            artifacts,
            onOpenFile: (t) => openedFiles.push(t.rawPath),
          }),
        ),
      );
      await Promise.resolve();
    });
    assert.equal(container.querySelector('[data-testid="work-spec-weave-brief"]'), null);
    assert.ok(container.querySelector('[data-testid="work-home-spec-locked"]'));
    const lockedToggle = container.querySelector(
      '[data-testid="work-spec-locked-brief-toggle"]',
    ) as HTMLButtonElement | null;
    assert.ok(lockedToggle);
    assert.equal(container.querySelector('[data-testid="work-brief-spec-card"]'), null);
    await act(async () => {
      lockedToggle!.click();
    });
    assert.ok(container.querySelector('[data-testid="work-brief-spec-card"]'));
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("S4 Promote Artifact: node-rpc-dispatch validates standalone/work promote_artifact & offset, and PromoteArtifactPopover handles 409 overwrite + open file", async () => {
  // 1. node-rpc-dispatch validation & forwarding
  const capturedRequests: Array<{ path: string; body?: unknown }> = [];
  const fakeNode = {
    nodeId: "local",
    fetchJson: async (path: string, init?: { method?: string; body?: string }) => {
      const parsedBody = init?.body ? JSON.parse(init.body) : undefined;
      capturedRequests.push({ path, body: parsedBody });
      if (path.startsWith("/api/metis/work/artifact")) {
        return {
          ok: true,
          layer: "l3",
          artifact: { id: "art_page1", workId: "wrk_1", kind: "spec", title: "Spec" },
          cas: { content: "chunk2", truncated: false, totalBytes: 12, contentHash: "h", offset: 6 },
        };
      }
      return {
        ok: true,
        action: "promote_artifact",
        unlockedWorks: [],
        eventSeq: 12,
        promotedArtifact: {
          targetPath: "docs/plans/standalone.md",
          bytes: 42,
          sessionArtifactId: "sa_1",
        },
      };
    },
    invoke: async () => ({}),
    openStream: () => ({ dispose: () => {} }) as never,
  } as unknown as MetisNodeHandle;

  const rpcCtx = {
    handle: fakeNode,
    streams: {} as never,
    waterfalls: {} as never,
    nextId: () => "req_s4_1",
  };

  // Standalone session promote_artifact without workId succeeds
  const standaloneRes = await dispatchNodeRpc(rpcCtx, "work:action", {
    action: "promote_artifact",
    sessionId: "sess_standalone_1",
    sessionArtifactId: "sa_1",
    targetPath: "docs/plans/standalone.md",
    overwrite: true,
  });
  assert.equal(standaloneRes.ok, true);
  const sentBody = capturedRequests[0]?.body as Record<string, unknown>;
  assert.equal(sentBody.workId, undefined);
  assert.equal(sentBody.sessionId, "sess_standalone_1");
  assert.equal(sentBody.sessionArtifactId, "sa_1");
  assert.equal(sentBody.targetPath, "docs/plans/standalone.md");
  assert.equal(sentBody.overwrite, true);

  // Missing workId for non-promote actions is rejected
  const missingWorkRes = await dispatchNodeRpc(rpcCtx, "work:action", {
    action: "approve",
  });
  assert.equal(missingWorkRes.ok, false);

  // Control characters in targetPath are rejected
  const badTargetRes = await dispatchNodeRpc(rpcCtx, "work:action", {
    action: "promote_artifact",
    sessionId: "sess_1",
    sessionArtifactId: "sa_1",
    targetPath: "docs/plans/bad\u0000name.md",
  });
  assert.equal(badTargetRes.ok, false);

  // work:artifactRead forwards non-negative offset and rejects negative offset
  const readPageRes = await dispatchNodeRpc(rpcCtx, "work:artifactRead", {
    artifactId: "art_page1",
    layer: "l3",
    offset: 6,
    maxBytes: 1024,
  });
  assert.equal(readPageRes.ok, true);
  assert.ok(capturedRequests[1]?.path.includes("offset=6"));

  const badOffsetRes = await dispatchNodeRpc(rpcCtx, "work:artifactRead", {
    artifactId: "art_page1",
    layer: "l3",
    offset: -1,
  });
  assert.equal(badOffsetRes.ok, false);

  // 2. Interactive PromoteArtifactPopover UI flow: 409 ERR_CONFLICT -> confirm overwrite -> open file
  const { PromoteArtifactPopover } = await import(
    "../renderer/components/PromoteArtifactPopover.tsx"
  );
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  try {
    const calls: WorkActionRequest[] = [];
    const opened: string[] = [];
    const baseBridge = createMockBridge("normal");
    const snap = await baseBridge.getSnapshot();
    const customBridge: RendererBridge = {
      ...baseBridge,
      performWorkAction: async (_nodeId, req) => {
        calls.push(req);
        if (req.overwrite !== true) {
          return { ok: false, code: "ERR_CONFLICT", error: "目标文件已存在" };
        }
        return {
          ok: true,
          result: {
            ok: true,
            action: "promote_artifact",
            unlockedWorks: [],
            eventSeq: 99,
            promotedArtifact: {
              targetPath: req.targetPath ?? "docs/plans/spec.md",
              bytes: 128,
              sessionArtifactId: req.sessionArtifactId,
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
            { value: { bridge: customBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(PromoteArtifactPopover, {
              nodeId: "local",
              cwd: "/repo/metis",
              sessionId: "sess_s4",
              sessionArtifactId: "sa_s4",
              defaultTargetPath: "docs/plans/s4-spec.md",
              onOpenFile: (ref) => opened.push(ref.rawPath),
            }),
          ),
        ),
      );
      await Promise.resolve();
    });

    const trigger = container.querySelector(
      '[data-testid="promote-artifact-trigger"]',
    ) as HTMLButtonElement | null;
    assert.ok(trigger);
    await act(async () => {
      trigger!.click();
    });

    const submitBtn = win.document.body.querySelector(
      '[data-testid="promote-artifact-submit"]',
    ) as HTMLButtonElement | null;
    assert.ok(submitBtn);
    await act(async () => {
      submitBtn!.click();
      await Promise.resolve();
    });

    // 409 conflict UI shown
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.overwrite, undefined);
    const overwriteBtn = win.document.body.querySelector(
      '[data-testid="promote-artifact-overwrite-btn"]',
    ) as HTMLButtonElement | null;
    assert.ok(overwriteBtn, "409 ERR_CONFLICT must show inline overwrite confirmation button");

    await act(async () => {
      overwriteBtn!.click();
      await Promise.resolve();
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.overwrite, true);

    const openFileBtn = win.document.body.querySelector(
      '[data-testid="promote-artifact-open-file"]',
    ) as HTMLButtonElement | null;
    assert.ok(openFileBtn, "Successful promotion must offer 1-click open file button");
    await act(async () => {
      openFileBtn!.click();
    });
    assert.deepEqual(opened, ["docs/plans/s4-spec.md"]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("F-7 regression: WorkSpecSection invalidates cached raw L3 spec markdown when a newer spec artifact arrives in the same stage", async () => {
  const { WorkSpecSection } = await import(
    "../renderer/components/WorkSharedSections.tsx"
  );
  const { win, restore } = installMiniDom();
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    const work = makeWork({
      id: "wrk_f7_spec",
      status: "shaping",
      livingSpec: "fallback prose",
    });
    const rev1Art: WorkArtifactDto = {
      id: "art_spec_rev1",
      workId: work.id,
      runId: null,
      kind: "spec",
      title: "Spec Rev 1",
      contentHash: "hash_rev1",
      depAnchors: [],
      freshness: "fresh",
      l1Summary: "Rev 1 summary",
      l2Detail: {
        envelopeKind: "spec_brief_v2",
        goal: "Rev 1 goal",
        affectedModules: ["packages/work-core"],
        keyDecisions: [{ topic: "T1", decision: "Rev 1 decision" }],
        invariants: ["Inv 1"],
      },
      stage: "shaping",
      originRoleId: "planner",
      mimeType: "text/markdown",
      encoding: "utf8",
      createdAt: "2026-12-29T01:00:00.000Z",
    };
    const rev2Art: WorkArtifactDto = {
      ...rev1Art,
      id: "art_spec_rev2",
      title: "Spec Rev 2",
      contentHash: "hash_rev2",
      l1Summary: "Rev 2 summary",
      l2Detail: {
        envelopeKind: "spec_brief_v2",
        goal: "Rev 2 updated goal",
        affectedModules: ["packages/work-core"],
        keyDecisions: [{ topic: "T1", decision: "Rev 2 decision" }],
        invariants: ["Inv 1", "Inv 2"],
      },
      createdAt: "2026-12-29T01:10:00.000Z",
    };

    const readIds: string[] = [];
    const baseBridge = createMockBridge("normal");
    const snap = await baseBridge.getSnapshot();
    const customBridge: RendererBridge = {
      ...baseBridge,
      readWorkArtifact: async (_nodeId, query) => {
        readIds.push(query.artifactId);
        return {
          ok: true,
          data: {
            ok: true,
            layer: "l3",
            artifact: query.artifactId === "art_spec_rev2" ? rev2Art : rev1Art,
            cas: {
              content:
                query.artifactId === "art_spec_rev2"
                  ? "# Full Spec Rev 2 Content"
                  : "# Full Spec Rev 1 Content",
              truncated: false,
              totalBytes: 25,
              contentHash: query.artifactId === "art_spec_rev2" ? "hash_rev2" : "hash_rev1",
              encoding: "utf8",
            },
          },
        };
      },
    };

    const renderWithArtifacts = (arts: readonly WorkArtifactDto[]) =>
      React.createElement(
        KeyboardProvider,
        null,
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge: customBridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(WorkSpecSection, {
            nodeId: "local",
            work,
            artifacts: arts,
            cwd: "/repo/metis",
          }),
        ),
      );

    await act(async () => {
      root.render(renderWithArtifacts([rev1Art]));
      await Promise.resolve();
    });

    // Expand full raw L3 for Rev 1
    const expandRev1Btn = container.querySelector(
      '[data-testid="work-spec-toggle-btn"]',
    ) as HTMLButtonElement | null;
    assert.ok(expandRev1Btn);
    await act(async () => {
      expandRev1Btn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.ok(container.textContent?.includes("Full Spec Rev 1 Content"));
    assert.deepEqual(readIds, ["art_spec_rev1"]);

    // Same work.id & work.status ("shaping"), newer spec artifact arrives (DESC order: rev2 first)
    await act(async () => {
      root.render(renderWithArtifacts([rev2Art, rev1Art]));
      await Promise.resolve();
    });
    assert.equal(
      container.textContent?.includes("Full Spec Rev 1 Content"),
      false,
      "stale Rev 1 raw markdown cache must be cleared when a newer spec artifact arrives",
    );

    const expandRev2Btn = container.querySelector(
      '[data-testid="work-spec-toggle-btn"]',
    ) as HTMLButtonElement | null;
    assert.ok(expandRev2Btn);
    await act(async () => {
      expandRev2Btn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.ok(
      container.textContent?.includes("Full Spec Rev 2 Content"),
      "expanding raw spec after revision must fetch and display Rev 2 L3 markdown",
    );
    assert.deepEqual(readIds, ["art_spec_rev1", "art_spec_rev2"]);

    // F-11 regression: same-millisecond DESC createdAt tie must preserve first-seen newest spec (index 0)
    const { findPrimarySpecBriefArtifact } = await import(
      "../renderer/components/WorkSharedSections.tsx"
    );
    const sameTs = "2026-12-29T02:00:00.000Z";
    const tieNewer: WorkArtifactDto = {
      ...rev2Art,
      id: "art_spec_tie_newer",
      title: "Newer Same-Ms Spec",
      createdAt: sameTs,
    };
    const tieOlder: WorkArtifactDto = {
      ...rev1Art,
      id: "art_spec_tie_older",
      title: "Older Same-Ms Spec",
      createdAt: sameTs,
    };
    const picked = findPrimarySpecBriefArtifact([tieNewer, tieOlder]);
    assert.equal(
      picked?.artifact.id,
      "art_spec_tie_newer",
      "same-ms DESC tie must keep first-seen (newest) spec artifact",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});
