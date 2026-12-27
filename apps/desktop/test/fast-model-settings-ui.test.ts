import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  createDefaultFastModelConfig,
  type FastModelConfigDto,
  type FastModelConfigUpdateRequest,
} from "@metis/protocol";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";
import type {
  DesktopSnapshot,
  RendererBridge,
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

const BANNED_JARGON: readonly string[] = [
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
];

function findBannedJargon(text: string): string[] {
  return BANNED_JARGON.filter((term) => {
    if (/^[A-Za-z0-9_]+$/.test(term)) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(
        text,
      );
    }
    return text.includes(term);
  });
}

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
  eventPhase = 0;
  timeStamp = Date.now();
  isTrusted = true;

  constructor(
    type: string,
    init: { bubbles?: boolean; cancelable?: boolean } = {},
  ) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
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
    while (this.childNodes.length > 0) {
      this.removeChild(this.childNodes[0]!);
    }
    if (v) {
      this.appendChild(this.ownerDocument!.createTextNode(v));
    }
  }

  appendChild<T extends MiniNode>(child: T): T {
    if (child.nodeType === 11) {
      for (const sub of [...child.childNodes]) {
        this.appendChild(sub);
      }
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.ownerDocument =
      this.nodeType === 9
        ? (this as unknown as MiniDocument)
        : this.ownerDocument;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.nodeType === 11) {
      for (const sub of [...child.childNodes]) {
        this.insertBefore(sub, ref);
      }
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    child.ownerDocument =
      this.nodeType === 9
        ? (this as unknown as MiniDocument)
        : this.ownerDocument;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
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

class MiniElement extends MiniNode {
  readonly tagName: string;
  readonly namespaceURI: string;
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  private _value = "";
  private _checked = false;
  disabled = false;
  defaultValue = "";
  defaultChecked = false;
  selected = false;
  oninput: unknown = null;
  onchange: unknown = null;

  constructor(tag: string, ownerDocument: MiniDocument, ns?: string) {
    const upper = ns ? tag : tag.toUpperCase();
    super(1, upper, ownerDocument);
    this.tagName = upper;
    this.namespaceURI = ns ?? "http://www.w3.org/1999/xhtml";
  }

  get value(): string {
    if (this.tagName === "OPTION") {
      return this.attributes.get("value") ?? this.textContent;
    }
    if (this.tagName === "SELECT") {
      const selected = this.options.find((o) => o.selected);
      if (selected) return selected.value;
      if (this._value) return this._value;
      return this.options[0]?.value ?? "";
    }
    return this._value;
  }

  set value(v: string) {
    this._value = v == null ? "" : String(v);
    if (this.tagName === "SELECT") {
      for (const opt of this.options) {
        opt.selected = opt.value === this._value;
      }
    }
  }

  get checked(): boolean {
    return this._checked;
  }

  set checked(v: boolean) {
    this._checked = Boolean(v);
  }

  get type(): string {
    return (this.attributes.get("type") ?? "").toLowerCase();
  }

  set type(v: string) {
    this.setAttribute("type", v);
  }

  get options(): MiniElement[] {
    return this.querySelectorAll("option");
  }

  get selectedIndex(): number {
    const opts = this.options;
    const idx = opts.findIndex((o) => o.selected || o.value === this._value);
    return idx >= 0 ? idx : opts.length > 0 ? 0 : -1;
  }

  set selectedIndex(idx: number) {
    const opts = this.options;
    opts.forEach((o, i) => {
      o.selected = i === idx;
    });
    if (opts[idx]) this._value = opts[idx]!.value;
  }

  get id(): string {
    return this.attributes.get("id") ?? "";
  }

  set id(v: string) {
    this.setAttribute("id", v);
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }

  set className(v: string) {
    this.setAttribute("class", v);
  }

  get children(): MiniElement[] {
    return this.childNodes.filter(
      (n): n is MiniElement => n instanceof MiniElement,
    );
  }

  setAttribute(name: string, value: string): void {
    const key = name.toLowerCase();
    this.attributes.set(key, String(value));
    if (key === "disabled") this.disabled = true;
    if (key === "value") this._value = String(value);
    if (key === "checked") this._checked = true;
  }

  setAttributeNS(_ns: string | null, name: string, value: string): void {
    this.setAttribute(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  removeAttribute(name: string): void {
    const key = name.toLowerCase();
    this.attributes.delete(key);
    if (key === "disabled") this.disabled = false;
    if (key === "checked") this._checked = false;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase());
  }

  matches(selector: string): boolean {
    const parts = selector.split(",").map((s) => s.trim());
    return parts.some((sel) => this.matchesSingle(sel));
  }

  private matchesSingle(sel: string): boolean {
    let rest = sel;
    const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
    if (tagMatch) {
      if (this.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) {
        return false;
      }
      rest = rest.slice(tagMatch[0].length);
    }
    const attrRe = /\[([^\]=]+)(?:="([^"]*)")?\]/g;
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(rest)) !== null) {
      const attrName = m[1]!;
      const expected = m[2];
      const actual = this.getAttribute(attrName);
      if (expected === undefined) {
        if (actual === null) return false;
      } else if (actual !== expected) {
        return false;
      }
    }
    const stripped = rest.replace(attrRe, "");
    const classMatches = stripped.match(/\.[a-zA-Z0-9_-]+/g) ?? [];
    const classes = new Set(this.className.split(/\s+/).filter(Boolean));
    for (const cls of classMatches) {
      if (!classes.has(cls.slice(1))) return false;
    }
    return true;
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

  click(): void {
    if (this.disabled) return;
    this.dispatchEvent(
      new MiniEvent("click", { bubbles: true, cancelable: true }),
    );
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

class MiniWindow extends MiniEventTarget {
  readonly document: MiniDocument;
  readonly location = { search: "" };
  readonly navigator = { platform: "Linux x86_64", userAgent: "NodeTest" };
  innerWidth = 1440;
  innerHeight = 900;
  readonly Node = MiniNode;
  readonly Element = MiniElement;
  readonly HTMLElement = MiniElement;
  readonly HTMLInputElement = MiniElement;
  readonly HTMLSelectElement = MiniElement;
  readonly Event = MiniEvent;
  readonly HTMLIFrameElement = class HTMLIFrameElement {};

  constructor() {
    super();
    this.document = new MiniDocument(this);
  }

  setTimeout(fn: () => void, ms?: number) {
    return globalThis.setTimeout(fn, ms);
  }

  clearTimeout(id: ReturnType<typeof globalThis.setTimeout>) {
    globalThis.clearTimeout(id);
  }

  getComputedStyle() {
    return { getPropertyValue: () => "" };
  }

  getSelection() {
    return {
      anchorNode: null,
      anchorOffset: 0,
      focusNode: null,
      focusOffset: 0,
      rangeCount: 0,
      isCollapsed: true,
      toString: () => "",
    };
  }
}

function installMiniDom(): {
  win: MiniWindow;
  doc: MiniDocument;
  cleanup: () => void;
} {
  const win = new MiniWindow();
  const doc = win.document;
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLSelectElement",
    "Event",
    "HTMLIFrameElement",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const prev = new Map<string, unknown>();
  for (const k of keys) {
    if (k in g) prev.set(k, g[k]);
  }
  g.window = win;
  g.document = doc;
  g.Node = MiniNode;
  g.Element = MiniElement;
  g.HTMLElement = MiniElement;
  g.HTMLInputElement = MiniElement;
  g.HTMLSelectElement = MiniElement;
  g.Event = MiniEvent;
  g.HTMLIFrameElement = win.HTMLIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  return {
    win,
    doc,
    cleanup() {
      for (const k of keys) {
        if (prev.has(k)) g[k] = prev.get(k);
        else delete g[k];
      }
    },
  };
}

const VALUE_SETTER = Object.getOwnPropertyDescriptor(
  MiniElement.prototype,
  "value",
)!.set!;
const CHECKED_SETTER = Object.getOwnPropertyDescriptor(
  MiniElement.prototype,
  "checked",
)!.set!;

function setInputValue(el: MiniElement, value: string): void {
  el.focus();
  VALUE_SETTER.call(el, value);
  el.dispatchEvent(new MiniEvent("input", { bubbles: true, cancelable: true }));
  el.dispatchEvent(new MiniEvent("change", { bubbles: true, cancelable: true }));
  el.dispatchEvent(new MiniEvent("keyup", { bubbles: true, cancelable: true }));
}

async function selectMetisOption(
  el: MiniElement,
  value: string,
): Promise<void> {
  await act(async () => {
    el.click();
  });
  const doc = el.ownerDocument!;
  const option = doc.body.querySelector(
    `[role="option"][data-value="${value}"]`,
  );
  assert.ok(
    option,
    `MetisSelect option "${value}" should render in portal menu`,
  );
  await act(async () => {
    option!.click();
  });
}

function toggleCheckbox(el: MiniElement, nextChecked: boolean): void {
  CHECKED_SETTER.call(el, nextChecked);
  el.dispatchEvent(new MiniEvent("click", { bubbles: true, cancelable: true }));
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
}

const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");
const { createElectronBridge } = await import(
  "../renderer/bridge/electron-bridge.ts"
);
const { createElectronProviderActions } = await import(
  "../renderer/bridge/electron-provider-actions.ts"
);
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const {
  FastModelSettingsCard,
  configToDraft,
  draftToUpdateRequest,
  profileToDraft,
} = await import("../renderer/components/FastModelSettingsCard.tsx");
const { ModelSettingsTab } = await import(
  "../renderer/components/ModelSettingsTab.tsx"
);

// ---------------------------------------------------------------------------
// 1. Mock Bridge Round-Trip & Plaintext Secret Rejection
// ---------------------------------------------------------------------------

test("mock bridge round-trips fast model defaults, shared/override saves, plaintext rejection, and fast-slots", async () => {
  const bridge = createMockBridge("normal");
  assert.equal(typeof bridge.getFastModelConfig, "function");
  assert.equal(typeof bridge.saveFastModelConfig, "function");
  assert.equal(typeof bridge.suggestFastSlots, "function");

  const initial = await bridge.getFastModelConfig!("local");
  assert.equal(initial.ok, true);
  assert.equal(initial.supported, true);
  assert.equal(initial.config?.decision.tier, "off");
  assert.equal(initial.config?.ask.tier, "engine_reuse");
  assert.ok(
    Array.isArray(initial.availableCredentialRefs) &&
      initial.availableCredentialRefs.length > 0,
    "mock bridge should expose configured provider credential refs",
  );

  // When decision.tier is off, suggestFastSlots reports disabled cleanly.
  const disabledSlots = await bridge.suggestFastSlots!("local", {
    text: "帮我整理 metis 项目文档",
    workspaces: [{ projectKey: "metis", cwd: "/home/dev/metis" }],
  });
  assert.equal(disabledSlots.ok, true);
  assert.equal(disabledSlots.data?.enabled, false);
  assert.equal(disabledSlots.data?.suggestion, null);

  // Reject plaintext secret cleanly with ERR_PLAINTEXT_SECRET_FORBIDDEN.
  const rejected = await bridge.saveFastModelConfig!("local", {
    sharedProfile: {
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      apiKeyEnvVar: "sk-proj-abc1234567890xyz",
    },
    decision: { tier: "fast_cloud" },
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "ERR_PLAINTEXT_SECRET_FORBIDDEN");
  assert.ok(
    rejected.error?.includes("环境变量名") &&
      rejected.error?.includes("凭证引用"),
    `expected friendly plaintext rejection message, got: ${rejected.error}`,
  );

  // Valid save with sharedProfile + per-slot override + allowPrivateHttp.
  const saved = await bridge.saveFastModelConfig!("local", {
    schemaVersion: 1,
    sharedProfile: {
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:7b",
      allowPrivateHttp: true,
      label: "本机 Ollama",
    },
    decision: { tier: "local" },
    ask: {
      tier: "fast_cloud",
      profileOverride: {
        baseUrl: "https://api.example.com/v1",
        model: "gpt-4o-mini",
        credentialRef: initial.availableCredentialRefs![0],
        allowPrivateHttp: false,
      },
    },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.config?.decision.tier, "local");
  assert.equal(saved.config?.sharedProfile?.allowPrivateHttp, true);
  assert.equal(saved.config?.ask.tier, "fast_cloud");
  assert.equal(
    saved.config?.ask.profileOverride?.credentialRef,
    initial.availableCredentialRefs![0],
  );

  // Re-reading returns persisted state.
  const reloaded = await bridge.getFastModelConfig!("local");
  assert.equal(reloaded.ok, true);
  assert.equal(reloaded.config?.decision.tier, "local");
  assert.equal(reloaded.config?.sharedProfile?.model, "qwen2.5:7b");
  assert.equal(reloaded.config?.ask.profileOverride?.model, "gpt-4o-mini");

  // With decision.tier enabled, suggestFastSlots matches workspace cleanly.
  const enabledSlots = await bridge.suggestFastSlots!("local", {
    text: "修复 metis 的快捷模型表单",
    currentIntent: "dispatch",
    workspaces: [
      { projectKey: "notes", cwd: "/home/dev/notes" },
      { projectKey: "metis", cwd: "/home/dev/metis" },
    ],
    availableRoles: ["orchestrator", "planner", "explorer"],
  });
  assert.equal(enabledSlots.ok, true);
  assert.equal(enabledSlots.data?.enabled, true);
  assert.equal(enabledSlots.data?.suggestion?.projectKey, "metis");
  assert.equal(enabledSlots.data?.suggestion?.suggestedRoleId, "orchestrator");

  // Offline fixture reports NODE_OFFLINE cleanly.
  const offlineBridge = createMockBridge("offline");
  const offlineSnap = await offlineBridge.getSnapshot();
  const offlineHost = offlineSnap.hosts.find((h) => h.status === "offline");
  if (offlineHost) {
    const offRes = await offlineBridge.getFastModelConfig!(offlineHost.id);
    assert.equal(offRes.ok, false);
    assert.equal(offRes.code, "NODE_OFFLINE");
  }
});

// ---------------------------------------------------------------------------
// 2. Electron Provider Actions & Electron Bridge IPC Wiring
// ---------------------------------------------------------------------------

test("electron provider actions and electron bridge wire runtime fast-model IPC channels cleanly", async () => {
  const calls: Array<{ method: string; req: unknown }> = [];
  const defaultCfg = createDefaultFastModelConfig();
  const api: ElectronDesktopApi = {
    workbench: {
      async snapshot() {
        return {
          ok: true,
          data: {
            deviceId: "dev-1",
            publicKeyPem: "pk",
            hubConnected: false,
            nodes: [],
          },
        };
      },
    },
    runtime: {
      async engines() {
        return { ok: true, data: { engines: [] } };
      },
      async sessionEvents() {
        return {
          ok: true,
          data: { sessionId: "", events: [], nextSeq: 0, hasMore: false },
        };
      },
      async getFastModel(req) {
        calls.push({ method: "getFastModel", req });
        return {
          ok: true,
          data: {
            ok: true,
            config: defaultCfg,
            availableCredentialRefs: ["OPENAI_API_KEY"],
            supported: true,
          },
        };
      },
      async saveFastModel(req) {
        calls.push({ method: "saveFastModel", req });
        if (req.sharedProfile?.apiKeyEnvVar?.startsWith("sk-")) {
          return {
            ok: false,
            code: "ERR_PLAINTEXT_SECRET_FORBIDDEN",
            error:
              "Invalid fastModelUpdate.sharedProfile.apiKeyEnvVar: plaintext secret detected",
          };
        }
        return {
          ok: true,
          data: {
            ok: true,
            config: {
              ...defaultCfg,
              decision: req.decision ?? defaultCfg.decision,
              ask: req.ask ?? defaultCfg.ask,
              sharedProfile: req.sharedProfile ?? undefined,
            },
          },
        };
      },
      async suggestFastSlots(req) {
        calls.push({ method: "suggestFastSlots", req });
        return {
          ok: true,
          data: {
            ok: true,
            enabled: true,
            latencyMs: 18,
            suggestion: {
              projectKey: "metis",
              confidence: 0.91,
            },
          },
        };
      },
    },
  };

  const state = buildInitialLiveSnapshot();
  const providerActions = createElectronProviderActions({
    api,
    state,
    emit() {},
    recordError() {},
  });
  const electronBridge = createElectronBridge(api);

  const got = await electronBridge.getFastModelConfig!("node-1");
  assert.equal(got.ok, true);
  assert.equal(got.supported, true);
  assert.equal(got.config?.decision.tier, "off");
  assert.deepEqual(got.availableCredentialRefs, ["OPENAI_API_KEY"]);

  // Server plaintext rejection is NOT mangled by generic API key error rule.
  const rejected = await electronBridge.saveFastModelConfig!("node-1", {
    sharedProfile: {
      baseUrl: "https://api.example.com/v1",
      model: "fast-1",
      apiKeyEnvVar: "sk-live-secret1234567890",
    },
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "ERR_PLAINTEXT_SECRET_FORBIDDEN");
  assert.ok(rejected.error?.includes("不允许提交明文"));

  // Valid save forwards config payload cleanly.
  const saved = await providerActions.saveFastModelConfig!("node-1", {
    decision: { tier: "local" },
    sharedProfile: {
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:7b",
      allowPrivateHttp: true,
    },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.config?.decision.tier, "local");

  const slots = await electronBridge.suggestFastSlots!("node-1", {
    text: "测试快捷槽位",
  });
  assert.equal(slots.ok, true);
  assert.equal(slots.data?.suggestion?.projectKey, "metis");
  assert.equal(calls.length, 4);

  // 503 / unsupported response marks supported: false cleanly.
  const unsupportedBridge = createElectronBridge({
    ...api,
    runtime: {
      ...api.runtime!,
      async getFastModel() {
        return {
          ok: false,
          code: "HTTP_503",
          error: "HTTP 503 Service Unavailable",
        };
      },
    },
  });
  const unsupportedRes = await unsupportedBridge.getFastModelConfig!("node-1");
  assert.equal(unsupportedRes.ok, false);
  assert.equal(unsupportedRes.supported, false);
});

// ---------------------------------------------------------------------------
// 3. Interactive UI Tests for FastModelSettingsCard & ModelSettingsTab
// ---------------------------------------------------------------------------

test("FastModelSettingsCard interactive flows: defaults, tiers, shared vs override, allowPrivateHttp, credential refs, plaintext error & zero BANNED_JARGON", async () => {
  const dom = installMiniDom();
  const { createRoot } = await import("react-dom/client");
  const container = dom.doc.createElement("div");
  dom.doc.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  try {
    const mockBridge = createMockBridge("normal");
    const snap = await mockBridge.getSnapshot();
    const saveCalls: FastModelConfigUpdateRequest[] = [];
    const wrappedBridge: RendererBridge = {
      ...mockBridge,
      async saveFastModelConfig(nodeId, patch) {
        saveCalls.push(structuredClone(patch));
        return mockBridge.saveFastModelConfig!(nodeId, patch);
      },
    };

    const renderCard = async (
      props: {
        nodeId?: string;
        hostStatus?: DesktopSnapshot["hosts"][number]["status"];
        bridgeOverride?: RendererBridge;
      } = {},
    ) => {
      const activeBridge = props.bridgeOverride ?? wrappedBridge;
      await act(async () => {
        root.render(
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: activeBridge, snapshot: snap } },
            React.createElement(FastModelSettingsCard, {
              nodeId: props.nodeId ?? "local",
              hostStatus: props.hostStatus ?? "online",
              hostName: "local-host",
            }),
          ),
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });
    };

    // (a) Initial load displays defaults (decision: off, ask: engine_reuse) & zero banned jargon
    await renderCard();
    const card = container.querySelector(
      '[data-testid="fast-model-settings-card"]',
    );
    assert.ok(card, "FastModelSettingsCard should render");
    assert.ok(
      card.textContent.includes("即时语义辅助（快捷模型）"),
      "card title must match specification",
    );
    assert.deepEqual(
      findBannedJargon(card.textContent),
      [],
      "default card must contain ZERO BANNED_JARGON",
    );
    assert.equal(
      card.querySelectorAll('input[type="password"]').length,
      0,
      "must NEVER render plaintext password input",
    );

    const decisionSelect = card.querySelector(
      '[data-testid="fast-model-decision-tier"]',
    )!;
    const askSelect = card.querySelector(
      '[data-testid="fast-model-ask-tier"]',
    )!;
    assert.equal(decisionSelect.value, "off");
    assert.equal(askSelect.value, "engine_reuse");
    assert.equal(
      card.querySelector('[data-testid="fast-model-shared-profile"]'),
      null,
      "shared profile stays collapsed in default zero-config Calm UI state",
    );

    // (b) Switch decision.tier -> local: auto-expands sharedProfile, toggle allowPrivateHttp + apiKeyEnvVar + save
    await selectMetisOption(decisionSelect, "local");
    const sharedBox = card.querySelector(
      '[data-testid="fast-model-shared-profile"]',
    );
    assert.ok(sharedBox, "sharedProfile should auto-expand for local tier");

    await act(async () => {
      setInputValue(
        card.querySelector('[data-testid="fast-model-shared-base-url"]')!,
        "http://127.0.0.1:11434/v1",
      );
      setInputValue(
        card.querySelector('[data-testid="fast-model-shared-model"]')!,
        "qwen2.5:7b",
      );
      toggleCheckbox(
        card.querySelector(
          '[data-testid="fast-model-shared-allow-private-http"]',
        )!,
        true,
      );
      card
        .querySelector('[data-testid="fast-model-shared-cred-mode-env"]')!
        .click();
    });
    await act(async () => {
      setInputValue(
        card.querySelector('[data-testid="fast-model-shared-env-var"]')!,
        "OLLAMA_FAST_KEY",
      );
    });

    assert.equal(
      card.querySelectorAll('input[type="password"]').length,
      0,
      "expanded shared profile must NEVER render password input",
    );
    assert.deepEqual(
      findBannedJargon(card.textContent),
      [],
      "expanded shared profile must contain ZERO BANNED_JARGON",
    );

    await act(async () => {
      card.querySelector('[data-testid="fast-model-save-btn"]')!.click();
      await flushMicrotasks();
    });

    assert.equal(saveCalls.length, 1);
    assert.equal(saveCalls[0]?.decision?.tier, "local");
    assert.equal(saveCalls[0]?.sharedProfile?.baseUrl, "http://127.0.0.1:11434/v1");
    assert.equal(saveCalls[0]?.sharedProfile?.model, "qwen2.5:7b");
    assert.equal(saveCalls[0]?.sharedProfile?.allowPrivateHttp, true);
    assert.equal(saveCalls[0]?.sharedProfile?.apiKeyEnvVar, "OLLAMA_FAST_KEY");
    assert.equal(saveCalls[0]?.sharedProfile?.credentialRef, undefined);
    assert.ok(
      card.querySelector('[data-testid="fast-model-saved"]'),
      "saved badge should appear after successful save",
    );

    // (c) Enable per-slot profileOverride on ask slot with credentialRef
    await selectMetisOption(
      card.querySelector('[data-testid="fast-model-ask-tier"]')!,
      "fast_cloud",
    );
    await act(async () => {
      toggleCheckbox(
        card.querySelector('[data-testid="fast-model-ask-override-toggle"]')!,
        true,
      );
    });
    const askOverrideBox = card.querySelector(
      '[data-testid="fast-model-ask-profile"]',
    );
    assert.ok(askOverrideBox, "ask per-slot override profile should render");

    await act(async () => {
      setInputValue(
        card.querySelector('[data-testid="fast-model-ask-base-url"]')!,
        "https://api.example.com/v1",
      );
      setInputValue(
        card.querySelector('[data-testid="fast-model-ask-model"]')!,
        "gpt-4o-mini",
      );
      card
        .querySelector('[data-testid="fast-model-ask-cred-mode-ref"]')!
        .click();
    });
    await act(async () => {
      setInputValue(
        card.querySelector('[data-testid="fast-model-ask-cred-ref"]')!,
        "OPENAI_API_KEY",
      );
    });

    assert.equal(
      card.querySelectorAll('input[type="password"]').length,
      0,
      "per-slot override must NEVER render password input",
    );
    assert.deepEqual(
      findBannedJargon(card.textContent),
      [],
      "per-slot override UI must contain ZERO BANNED_JARGON",
    );

    await act(async () => {
      card.querySelector('[data-testid="fast-model-save-btn"]')!.click();
      await flushMicrotasks();
    });

    assert.equal(saveCalls.length, 2);
    assert.equal(saveCalls[1]?.ask?.tier, "fast_cloud");
    assert.equal(
      saveCalls[1]?.ask?.profileOverride?.credentialRef,
      "OPENAI_API_KEY",
    );
    assert.equal(saveCalls[1]?.ask?.profileOverride?.apiKeyEnvVar, undefined);

    // Toggling per-slot override off clears profileOverride to null on save.
    await act(async () => {
      toggleCheckbox(
        card.querySelector('[data-testid="fast-model-ask-override-toggle"]')!,
        false,
      );
    });
    await act(async () => {
      card.querySelector('[data-testid="fast-model-save-btn"]')!.click();
      await flushMicrotasks();
    });
    assert.equal(saveCalls.length, 3);
    assert.equal(saveCalls[2]?.ask?.profileOverride, null);

    // (d) Plaintext secret entered into env var field is rejected and surfaces clear alert
    await act(async () => {
      setInputValue(
        card.querySelector('[data-testid="fast-model-shared-env-var"]')!,
        "sk-proj-leakedsecret123456",
      );
    });
    await act(async () => {
      card.querySelector('[data-testid="fast-model-save-btn"]')!.click();
      await flushMicrotasks();
    });
    const errEl = card.querySelector('[data-testid="fast-model-error"]');
    assert.ok(errEl, "plaintext rejection error alert should be visible");
    assert.ok(
      errEl.textContent.includes("明文") &&
        errEl.textContent.includes("环境变量名"),
      `unexpected error copy: ${errEl.textContent}`,
    );
    assert.deepEqual(findBannedJargon(card.textContent), []);

    // (e) Offline host state
    await renderCard({ hostStatus: "offline" });
    assert.ok(
      container.querySelector('[data-testid="fast-model-offline"]'),
      "offline banner should appear when host is offline",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-save-btn"]')?.disabled,
      true,
    );
    assert.deepEqual(findBannedJargon(container.textContent), []);

    // (f) Unsupported (503 / older host) state
    const unsupportedBridge: RendererBridge = {
      ...mockBridge,
      async getFastModelConfig() {
        return {
          ok: false,
          supported: false,
          code: "HTTP_503",
          error: "当前节点暂不支持快捷模型配置",
        };
      },
    };
    await renderCard({
      nodeId: "node-old",
      hostStatus: "online",
      bridgeOverride: unsupportedBridge,
    });
    assert.ok(
      container.querySelector('[data-testid="fast-model-unsupported"]'),
      "unsupported banner should appear when host returns 503/unsupported",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-save-btn"]')?.disabled,
      true,
    );
    assert.deepEqual(findBannedJargon(container.textContent), []);
  } finally {
    await act(async () => {
      root.unmount();
    });
    dom.cleanup();
  }
});

test("ModelSettingsTab mounts FastModelSettingsCard at the top with zero BANNED_JARGON", async () => {
  const bridge = createMockBridge("normal");
  const snap = await bridge.getSnapshot();
  const html = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      { value: { bridge, snapshot: snap } },
      React.createElement(ModelSettingsTab, {
        snapshot: snap,
        nodeId: snap.hosts[0]!.id,
        onChangeNodeId: () => {},
      }),
    ),
  );

  const fastCardIdx = html.indexOf('data-testid="fast-model-settings-card"');
  const defaultModelsIdx = html.indexOf("当前默认模型与可用模型");
  assert.ok(fastCardIdx >= 0, "ModelSettingsTab must mount FastModelSettingsCard");
  assert.ok(defaultModelsIdx >= 0, "ModelSettingsTab must render default models section");
  assert.ok(
    fastCardIdx < defaultModelsIdx,
    "FastModelSettingsCard must appear above 当前默认模型与可用模型",
  );
  assert.ok(html.includes("即时语义辅助（快捷模型）"));

  // Strip HTML tags and verify ZERO BANNED_JARGON in rendered FastModelSettingsCard + ModelSettingsTab text
  const fastCardSlice = html.slice(fastCardIdx, defaultModelsIdx);
  const plainText = fastCardSlice.replace(/<[^>]+>/g, " ");
  assert.deepEqual(
    findBannedJargon(plainText),
    [],
    `FastModelSettingsCard leaked banned jargon: ${findBannedJargon(plainText).join(", ")}`,
  );
});

test("FastModelSettingsCard source contains zero BANNED_JARGON literals", () => {
  const sourcePath = fileURLToPath(
    new URL(
      "../renderer/components/FastModelSettingsCard.tsx",
      import.meta.url,
    ),
  );
  const source = readFileSync(sourcePath, "utf8");
  const hits = findBannedJargon(source);
  assert.deepEqual(
    hits,
    [],
    `FastModelSettingsCard.tsx should not even contain banned jargon in source: ${hits.join(", ")}`,
  );
});

// ---------------------------------------------------------------------------
// 4. Phase 3 Review Regression Tests (P1 #4 & P2 #1)
// ---------------------------------------------------------------------------

test("P1 #4: switching nodeId while Node A save is in-flight discards late Node A response and preserves Node B state", async () => {
  const dom = installMiniDom();
  const { createRoot } = await import("react-dom/client");
  const container = dom.doc.createElement("div");
  dom.doc.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  try {
    const mockBridge = createMockBridge("normal");
    const snap = await mockBridge.getSnapshot();

    const configA: FastModelConfigDto = {
      schemaVersion: 1,
      sharedProfile: {
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "node-a-initial",
        allowPrivateHttp: true,
      },
      decision: { tier: "local" },
      ask: { tier: "engine_reuse" },
    };
    const configB: FastModelConfigDto = {
      schemaVersion: 1,
      sharedProfile: {
        baseUrl: "https://node-b.example.com/v1",
        model: "node-b-model",
        allowPrivateHttp: false,
      },
      decision: { tier: "fast_cloud" },
      ask: { tier: "off" },
    };

    let resolveSaveA!: (
      res: Awaited<ReturnType<NonNullable<RendererBridge["saveFastModelConfig"]>>>,
    ) => void;
    const saveAPromise = new Promise<
      Awaited<ReturnType<NonNullable<RendererBridge["saveFastModelConfig"]>>>
    >((resolve) => {
      resolveSaveA = resolve;
    });

    const raceBridge: RendererBridge = {
      ...mockBridge,
      async getFastModelConfig(nodeId) {
        return {
          ok: true,
          supported: true,
          config: nodeId === "node-a" ? structuredClone(configA) : structuredClone(configB),
          availableCredentialRefs: nodeId === "node-a" ? ["NODE_A_REF"] : ["NODE_B_REF"],
        };
      },
      async saveFastModelConfig(nodeId, patch) {
        if (nodeId === "node-a") {
          return saveAPromise;
        }
        return {
          ok: true,
          supported: true,
          config: {
            schemaVersion: 1,
            decision: { tier: patch.decision?.tier ?? "fast_cloud" },
            ask: { tier: patch.ask?.tier ?? "off" },
            sharedProfile: patch.sharedProfile ?? undefined,
          },
        };
      },
    };

    const renderForNode = async (nodeId: string) => {
      await act(async () => {
        root.render(
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: raceBridge, snapshot: snap } },
            React.createElement(FastModelSettingsCard, {
              nodeId,
              hostStatus: "online",
              hostName: nodeId,
            }),
          ),
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });
    };

    // Load Node A and start an in-flight save.
    await renderForNode("node-a");
    assert.equal(
      container.querySelector('[data-testid="fast-model-shared-model"]')?.value,
      "node-a-initial",
    );

    await act(async () => {
      setInputValue(
        container.querySelector('[data-testid="fast-model-shared-model"]')!,
        "node-a-updated",
      );
    });
    await act(async () => {
      container.querySelector('[data-testid="fast-model-save-btn"]')!.click();
    });
    assert.equal(
      container.querySelector('[data-testid="fast-model-save-btn"]')?.textContent,
      "保存中…",
    );

    // Switch to Node B while Node A's save is still in-flight.
    await renderForNode("node-b");
    assert.equal(
      container.querySelector('[data-testid="fast-model-decision-tier"]')?.value,
      "fast_cloud",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-shared-base-url"]')?.value,
      "https://node-b.example.com/v1",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-shared-model"]')?.value,
      "node-b-model",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-save-btn"]')?.textContent,
      "保存快捷模型设置",
      "saving indicator must reset immediately on nodeId switch",
    );

    // Resolve Node A's stale in-flight save late.
    await act(async () => {
      resolveSaveA({
        ok: true,
        supported: true,
        config: {
          schemaVersion: 1,
          sharedProfile: {
            baseUrl: "http://127.0.0.1:11434/v1",
            model: "node-a-updated",
            allowPrivateHttp: true,
          },
          decision: { tier: "local" },
          ask: { tier: "engine_reuse" },
        },
        availableCredentialRefs: ["NODE_A_STALE_REF"],
      });
      await flushMicrotasks();
    });

    // Node B's state MUST NOT be overwritten by Node A's stale save response.
    assert.equal(
      container.querySelector('[data-testid="fast-model-decision-tier"]')?.value,
      "fast_cloud",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-shared-base-url"]')?.value,
      "https://node-b.example.com/v1",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-shared-model"]')?.value,
      "node-b-model",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-saved"]'),
      null,
      "stale Node A save must not show saved badge on Node B",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    dom.cleanup();
  }
});

test("P1 #4: switching from loaded Node A to failed-load Node B clears Node A state and locks form read-only", async () => {
  const dom = installMiniDom();
  const { createRoot } = await import("react-dom/client");
  const container = dom.doc.createElement("div");
  dom.doc.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  try {
    const mockBridge = createMockBridge("normal");
    const snap = await mockBridge.getSnapshot();
    let saveAttempts = 0;

    const bridge: RendererBridge = {
      ...mockBridge,
      async getFastModelConfig(nodeId) {
        if (nodeId === "node-a") {
          return {
            ok: true,
            supported: true,
            config: {
              schemaVersion: 1,
              sharedProfile: {
                baseUrl: "http://10.0.0.8:11434/v1",
                model: "node-a-secret-lan-model",
                allowPrivateHttp: true,
              },
              decision: { tier: "local" },
              ask: { tier: "fast_cloud" },
            },
            status: {
              decision: {
                tier: "local",
                ready: false,
                warning: "Node A specific warning",
              },
              ask: { tier: "fast_cloud", ready: true },
            },
            availableCredentialRefs: ["NODE_A_CRED"],
          };
        }
        return {
          ok: false,
          error: "节点 B 暂时不可达",
        };
      },
      async saveFastModelConfig() {
        saveAttempts += 1;
        return { ok: true };
      },
    };

    const renderForNode = async (
      nodeId: string,
      hostStatus: DesktopSnapshot["hosts"][number]["status"] = "online",
    ) => {
      await act(async () => {
        root.render(
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge, snapshot: snap } },
            React.createElement(FastModelSettingsCard, {
              nodeId,
              hostStatus,
              hostName: nodeId,
            }),
          ),
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });
    };

    // Load Node A successfully.
    await renderForNode("node-a");
    assert.equal(
      container.querySelector('[data-testid="fast-model-decision-tier"]')?.value,
      "local",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-shared-model"]')?.value,
      "node-a-secret-lan-model",
    );
    assert.ok(container.textContent.includes("Node A specific warning"));

    // Switch to Node B whose GET fails.
    await renderForNode("node-b");

    // Node A's config, draft, and slot warnings MUST be cleared.
    assert.ok(
      container
        .querySelector('[data-testid="fast-model-error"]')
        ?.textContent.includes("节点 B 暂时不可达"),
      "load error banner should display Node B's error",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-decision-tier"]')?.value,
      "off",
      "Node A decision tier must not leak into failed Node B",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-ask-tier"]')?.value,
      "engine_reuse",
      "Node A ask tier must not leak into failed Node B",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-shared-profile"]'),
      null,
      "Node A sharedProfile must not leak into failed Node B",
    );
    assert.equal(
      container.textContent.includes("Node A specific warning"),
      false,
      "Node A slotStatus warning must be cleared on node switch",
    );

    // Form must be strictly read-only and Save disabled while loadState === "error".
    assert.equal(
      container.querySelector('[data-testid="fast-model-decision-tier"]')?.disabled,
      true,
      "decision tier select must be disabled on load error",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-ask-tier"]')?.disabled,
      true,
      "ask tier select must be disabled on load error",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-shared-toggle"]')?.disabled,
      true,
      "shared profile toggle must be disabled on load error",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-save-btn"]')?.disabled,
      true,
      "save button must be disabled on load error",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-retry-btn"]')?.disabled,
      false,
      "retry button must remain enabled on load error",
    );

    await act(async () => {
      container.querySelector('[data-testid="fast-model-save-btn"]')!.click();
      await flushMicrotasks();
    });
    assert.equal(saveAttempts, 0, "clicking disabled save on load error must not call bridge");

    // Also verify switching from loaded Node A to offline Node C clears Node A's settings.
    await renderForNode("node-a", "online");
    assert.equal(
      container.querySelector('[data-testid="fast-model-shared-model"]')?.value,
      "node-a-secret-lan-model",
    );
    await renderForNode("node-c", "offline");
    assert.ok(container.querySelector('[data-testid="fast-model-offline"]'));
    assert.equal(
      container.querySelector('[data-testid="fast-model-decision-tier"]')?.value,
      "off",
    );
    assert.equal(
      container.querySelector('[data-testid="fast-model-shared-profile"]'),
      null,
    );
    assert.deepEqual(findBannedJargon(container.textContent), []);
  } finally {
    await act(async () => {
      root.unmount();
    });
    dom.cleanup();
  }
});

test("P2 #1: model-only slot override omits allowPrivateHttp to inherit shared LAN allowPrivateHttp: true", () => {
  const draft = configToDraft({
    schemaVersion: 1,
    sharedProfile: {
      baseUrl: "http://192.168.1.50:11434/v1",
      model: "qwen2.5:7b",
      allowPrivateHttp: true,
    },
    decision: {
      tier: "local",
      profileOverride: {
        model: "qwen2.5:14b",
      },
    },
    ask: {
      tier: "fast_cloud",
      profileOverride: {
        baseUrl: "https://api.example.com/v1",
        model: "gpt-4o-mini",
      },
    },
  });

  const built = draftToUpdateRequest(draft);
  assert.equal(built.error, undefined);
  assert.ok(built.patch);

  // Shared profile keeps explicit allowPrivateHttp: true.
  assert.equal(built.patch.sharedProfile?.allowPrivateHttp, true);

  // Model-only decision override omits allowPrivateHttp so backend inherits shared allowPrivateHttp: true.
  assert.equal(built.patch.decision?.profileOverride?.model, "qwen2.5:14b");
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      built.patch.decision?.profileOverride,
      "allowPrivateHttp",
    ),
    false,
    "model-only override without baseUrl/allowPrivateHttp must omit allowPrivateHttp",
  );

  // Ask override with its own baseUrl explicitly sends allowPrivateHttp: false.
  assert.equal(
    built.patch.ask?.profileOverride?.baseUrl,
    "https://api.example.com/v1",
  );
  assert.equal(built.patch.ask?.profileOverride?.allowPrivateHttp, false);
});

test("P2 #1: profileToDraft prioritizes credentialRef over apiKeyEnvVar to match backend precedence", () => {
  const bothDraft = profileToDraft({
    baseUrl: "https://api.example.com/v1",
    model: "gpt-4o-mini",
    credentialRef: "OPENAI_API_KEY",
    apiKeyEnvVar: "LEGACY_ENV_KEY",
  });
  assert.equal(bothDraft.credentialMode, "ref");
  assert.equal(bothDraft.credentialRef, "OPENAI_API_KEY");
  assert.equal(bothDraft.apiKeyEnvVar, "LEGACY_ENV_KEY");

  // Round-tripping through draftToUpdateRequest emits only credentialRef.
  const built = draftToUpdateRequest({
    decisionTier: "fast_cloud",
    decisionUseOverride: false,
    decisionOverride: profileToDraft(null),
    askTier: "engine_reuse",
    askUseOverride: false,
    askOverride: profileToDraft(null),
    sharedProfile: bothDraft,
  });
  assert.equal(built.error, undefined);
  assert.equal(built.patch?.sharedProfile?.credentialRef, "OPENAI_API_KEY");
  assert.equal(built.patch?.sharedProfile?.apiKeyEnvVar, undefined);

  // Env-only profile still selects env mode, empty profile selects none.
  assert.equal(
    profileToDraft({ apiKeyEnvVar: "ONLY_ENV_KEY" }).credentialMode,
    "env",
  );
  assert.equal(profileToDraft({}).credentialMode, "none");
});
