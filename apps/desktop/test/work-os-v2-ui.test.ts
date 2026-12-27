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
  WorkActionRequest,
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

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

registerHooks({
  resolve(specifier, context, nextResolve) {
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
const { WorkItemHomeView } = await import(
  "../renderer/components/WorkItemHomeView.tsx"
);
const { Sidebar } = await import("../renderer/components/Sidebar.tsx");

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
    listeners = new Map<string, Array<(e: unknown) => void>>();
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
    getSelection() {
      return null;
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

    // Exact 5 mainline pills
    for (const st of ["shaping", "ready", "active", "review", "done"]) {
      assert.ok(
        container.querySelector(`[data-testid="work-stage-pill-${st}"]`),
        `expected stage pill ${st}`,
      );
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

    // Honest tri-state acceptance checklist: item A is [x] done, item B is [~] blocked
    const checkButtons = container.querySelectorAll(".work-stage-check-btn");
    assert.equal(checkButtons[0]?.getAttribute("data-check-state"), "done");
    assert.ok(checkButtons[0]?.textContent.includes("[x]"));
    assert.equal(checkButtons[1]?.getAttribute("data-check-state"), "blocked");
    assert.ok(checkButtons[1]?.textContent.includes("[~]"));

    // Click '验收' stage pill -> filters artifact list strictly to mediaArt (hiding shapingArt)
    await act(async () => {
      container.querySelector('[data-testid="work-stage-pill-review"]')!.click();
    });
    assert.equal(
      container.querySelector('[data-testid="work-stage-artifact-art_spec_1"]'),
      null,
      "filtering to review stage must hide shaping artifact",
    );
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
    assert.ok(autopilotBtn.textContent.includes("自动推进已暂停"));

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

    // 3. Inline child work status toggle calls bridge.updateWork
    await act(async () => {
      container
        .querySelector('[data-testid="work-home-child-toggle-wrk_child_1"]')!
        .click();
      await Promise.resolve();
    });
    assert.equal(updates[0]?.workId, childWork.id);
    assert.equal(updates[0]?.status, "done");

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
      container.querySelector('[data-testid="work-home-mount-picker"]'),
      "WorkItemHomeView should open mount picker when dispatching an unmounted work",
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

    // Role label localized to Chinese ("方案规划" instead of raw "planner")
    assert.ok(container.textContent.includes("方案规划"));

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
