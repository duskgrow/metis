import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React, { act, useRef, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RENDERER_COMPONENTS_DIR = path.resolve(__dirname, "../renderer/components");
const RENDERER_STYLES_DIR = path.resolve(__dirname, "../renderer/styles");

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
// Minimal deterministic DOM harness for react-dom/client in Node.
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
  target: unknown = null;
  currentTarget: unknown = null;
  eventPhase = 0;
  key = "";
  code = "";
  keyCode = 0;
  isComposing = false;
  ctrlKey = false;
  metaKey = false;
  altKey = false;
  shiftKey = false;

  constructor(
    type: string,
    init: {
      bubbles?: boolean;
      cancelable?: boolean;
      key?: string;
      code?: string;
      keyCode?: number;
      isComposing?: boolean;
      ctrlKey?: boolean;
      metaKey?: boolean;
      altKey?: boolean;
      shiftKey?: boolean;
    } = {},
  ) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.key = init.key ?? "";
    this.code = init.code ?? "";
    this.keyCode = init.keyCode ?? 0;
    this.isComposing = Boolean(init.isComposing);
    this.ctrlKey = Boolean(init.ctrlKey);
    this.metaKey = Boolean(init.metaKey);
    this.altKey = Boolean(init.altKey);
    this.shiftKey = Boolean(init.shiftKey);
  }

  preventDefault(): void {
    if (this.cancelable) this.defaultPrevented = true;
  }

  stopPropagation(): void {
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
    if (!list.some((r) => r.fn === fn && r.capture === capture)) {
      list.push({ fn, capture });
      this.listeners.set(type, list);
    }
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

  contains(other: MiniNode | null): boolean {
    let cur: MiniNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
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
      this instanceof MiniDocument ? this : this.ownerDocument;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    child.ownerDocument =
      this instanceof MiniDocument ? this : this.ownerDocument;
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
}

class MiniText extends MiniNode {
  constructor(data: string, doc: MiniDocument) {
    super(3, "#text", doc);
    this.nodeValue = data;
  }
}

class MiniComment extends MiniNode {
  constructor(data: string, doc: MiniDocument) {
    super(8, "#comment", doc);
    this.nodeValue = data;
  }
}

interface RectMock {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
  x: number;
  y: number;
}

class MiniElement extends MiniNode {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  private _value = "";
  private _checked = false;
  defaultValue = "";
  defaultChecked = false;
  oninput: unknown = null;
  onchange: unknown = null;
  indeterminate = false;
  private _rect: RectMock = {
    left: 100,
    top: 100,
    right: 280,
    bottom: 132,
    width: 180,
    height: 32,
    x: 100,
    y: 100,
  };

  constructor(tag: string, doc: MiniDocument) {
    const upper = tag.toUpperCase();
    super(1, upper, doc);
    this.tagName = upper;
  }

  get children(): MiniElement[] {
    return this.childNodes.filter(
      (n): n is MiniElement => n instanceof MiniElement,
    );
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

  get type(): string {
    return (this.attributes.get("type") ?? "").toLowerCase();
  }
  set type(v: string) {
    this.setAttribute("type", v);
  }

  get disabled(): boolean {
    return this.attributes.has("disabled");
  }
  set disabled(v: boolean) {
    if (v) this.attributes.set("disabled", "");
    else this.attributes.delete("disabled");
  }

  get tabIndex(): number {
    const raw = this.attributes.get("tabindex");
    if (raw !== undefined) {
      const n = Number(raw);
      return Number.isFinite(n) ? n : 0;
    }
    return this.tagName === "BUTTON" || this.tagName === "INPUT" ? 0 : -1;
  }
  set tabIndex(v: number) {
    this.attributes.set("tabindex", String(v));
  }

  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v ?? "");
    this.attributes.set("value", this._value);
  }

  get checked(): boolean {
    return this._checked;
  }
  set checked(v: boolean) {
    this._checked = Boolean(v);
  }

  setMockRect(rect: Partial<RectMock>): void {
    const left = rect.left ?? this._rect.left;
    const top = rect.top ?? this._rect.top;
    const width = rect.width ?? this._rect.width;
    const height = rect.height ?? this._rect.height;
    this._rect = {
      left,
      top,
      width,
      height,
      right: rect.right ?? left + width,
      bottom: rect.bottom ?? top + height,
      x: left,
      y: top,
    };
  }

  getBoundingClientRect(): RectMock {
    return { ...this._rect };
  }

  scrollIntoView(): void {}

  setAttribute(name: string, value: string): void {
    const k = name.toLowerCase();
    const s = String(value);
    this.attributes.set(k, s);
    if (k === "value") this._value = s;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase());
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name.toLowerCase());
  }

  matches(selector: string): boolean {
    const parts = selector.split(",").map((s) => s.trim());
    return parts.some((part) => this.matchesSingle(part));
  }

  private matchesSingle(sel: string): boolean {
    let rest = sel.trim();
    if (!rest) return false;
    const tagMatch = rest.match(/^[a-zA-Z0-9-]+/);
    if (tagMatch) {
      if (this.tagName !== tagMatch[0]!.toUpperCase()) return false;
      rest = rest.slice(tagMatch[0]!.length);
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
    if (this.tagName === "INPUT" && this.type === "checkbox") {
      this._checked = !this._checked;
    }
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

  createElementNS(_ns: string, tag: string): MiniElement {
    return new MiniElement(tag, this);
  }

  createTextNode(data: string): MiniText {
    return new MiniText(data, this);
  }

  createComment(data: string): MiniComment {
    return new MiniComment(data, this);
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
  innerWidth = 1280;
  innerHeight = 720;
  readonly HTMLElement = MiniElement;
  readonly HTMLInputElement = MiniElement;
  readonly HTMLSelectElement = MiniElement;
  readonly HTMLIFrameElement = class HTMLIFrameElement {};
  readonly Element = MiniElement;
  readonly Node = MiniNode;
  readonly Event = MiniEvent;
  readonly KeyboardEvent = MiniEvent;
  readonly MouseEvent = MiniEvent;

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
    "HTMLElement",
    "HTMLInputElement",
    "HTMLSelectElement",
    "HTMLIFrameElement",
    "Element",
    "Node",
    "Event",
    "KeyboardEvent",
    "MouseEvent",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const prev = new Map<string, unknown>();
  for (const k of keys) {
    if (k in g) prev.set(k, g[k]);
  }
  g.window = win;
  g.document = doc;
  g.HTMLElement = MiniElement;
  g.HTMLInputElement = MiniElement;
  g.HTMLSelectElement = MiniElement;
  g.HTMLIFrameElement = win.HTMLIFrameElement;
  g.Element = MiniElement;
  g.Node = MiniNode;
  g.Event = MiniEvent;
  g.KeyboardEvent = MiniEvent;
  g.MouseEvent = MiniEvent;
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

function setInputValue(el: MiniElement, value: string): void {
  el.focus();
  VALUE_SETTER.call(el, value);
  el.dispatchEvent(new MiniEvent("input", { bubbles: true, cancelable: true }));
  el.dispatchEvent(new MiniEvent("change", { bubbles: true, cancelable: true }));
  el.dispatchEvent(new MiniEvent("keyup", { bubbles: true, cancelable: true }));
}

function dispatchKey(
  target: MiniEventTarget,
  init: {
    key: string;
    keyCode?: number;
    isComposing?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
  },
): MiniEvent {
  const ev = new MiniEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(ev);
  return ev;
}

const {
  AnchoredPopover,
  MetisCheckbox,
  MetisSelect,
  MetisSwitch,
  SearchablePickerPopover,
  SegmentedControl,
} = await import("../renderer/components/primitives/index.ts");

// ---------------------------------------------------------------------------
// 1. MetisSelect tests
// ---------------------------------------------------------------------------

test("MetisSelect renders trigger a11y, grouped portal options, keyboard nav, disabled skip, and IME-safe Escape", async () => {
  const dom = installMiniDom();
  const { createRoot } = await import("react-dom/client");
  const container = dom.doc.createElement("div");
  dom.doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const changes: string[] = [];

  function Harness() {
    const [val, setVal] = useState("claude");
    return React.createElement(MetisSelect, {
      id: "test-model-select",
      "aria-label": "选择模型",
      "data-testid": "demo-select",
      value: val,
      options: [
        { value: "claude", label: "Claude Sonnet", group: "Anthropic" },
        {
          value: "claude-disabled",
          label: "Claude Legacy",
          group: "Anthropic",
          disabled: true,
        },
        {
          value: "gpt-5",
          label: "GPT-5",
          group: "OpenAI",
          description: "最新通用推理模型",
          badge: "推荐",
        },
        { value: "gemini", label: "Gemini Pro", group: "Google" },
      ],
      onChange: (next) => {
        changes.push(next);
        setVal(next);
      },
    });
  }

  try {
    await act(async () => {
      root.render(React.createElement(Harness));
    });

    const trigger = container.querySelector('[data-testid="demo-select"]')!;
    assert.ok(trigger);
    assert.equal(trigger.getAttribute("role"), "combobox");
    assert.equal(trigger.getAttribute("aria-haspopup"), "listbox");
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(trigger.getAttribute("aria-label"), "选择模型");
    assert.equal(trigger.getAttribute("data-value"), "claude");
    assert.equal(trigger.value, "claude");
    assert.ok(trigger.textContent.includes("Claude Sonnet"));

    // Open via ArrowDown on trigger
    await act(async () => {
      dispatchKey(trigger, { key: "ArrowDown" });
    });

    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    const menu = dom.doc.body.querySelector('[data-testid="demo-select-menu"]');
    assert.ok(menu, "portal menu must mount in document.body");

    // <= 6 options => NO search input by default
    assert.equal(
      menu!.querySelector('[data-testid="demo-select-menu-search"]'),
      null,
      "options.length <= 6 must omit search input by default",
    );

    // Groups rendered
    const groupLabels = menu!
      .querySelectorAll(".metis-picker-group-label")
      .map((el) => el.textContent);
    assert.deepEqual(groupLabels, ["Anthropic", "OpenAI", "Google"]);

    const listbox = menu!.querySelector('[role="listbox"]')!;
    assert.equal(
      trigger.getAttribute("aria-controls"),
      listbox.getAttribute("id"),
      "aria-controls must point to listbox id",
    );

    // IME composing Escape MUST NOT close menu
    await act(async () => {
      dispatchKey(listbox, { key: "Escape", isComposing: true, keyCode: 229 });
    });
    assert.ok(
      dom.doc.body.querySelector('[data-testid="demo-select-menu"]'),
      "IME Escape must NOT close popover",
    );

    // ArrowDown from "claude" (idx 0) skips disabled "claude-disabled" (idx 1) -> lands on "gpt-5" (idx 2)
    await act(async () => {
      dispatchKey(listbox, { key: "ArrowDown" });
    });
    await act(async () => {
      dispatchKey(listbox, { key: "Enter" });
    });

    assert.deepEqual(changes, ["gpt-5"]);
    assert.equal(trigger.getAttribute("data-value"), "gpt-5");
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(
      dom.doc.body.querySelector('[data-testid="demo-select-menu"]'),
      null,
      "menu closes after Enter selection",
    );
    assert.ok(
      dom.doc.activeElement === trigger,
      "focus returns to trigger after selection",
    );

    // Reopen, test End/Home + non-IME Escape
    await act(async () => {
      trigger.click();
    });
    const listbox2 = dom.doc.body.querySelector('[role="listbox"]')!;
    await act(async () => {
      dispatchKey(listbox2, { key: "End" });
    });
    await act(async () => {
      dispatchKey(listbox2, { key: "Escape" });
    });
    assert.equal(
      dom.doc.body.querySelector('[data-testid="demo-select-menu"]'),
      null,
      "Escape closes menu without changing value",
    );
    assert.equal(trigger.getAttribute("data-value"), "gpt-5");
    assert.ok(
      dom.doc.activeElement === trigger,
      "focus returns to trigger after Escape",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    dom.cleanup();
  }
});

test("MetisSelect auto-enables search when options.length > 6, filters options, and blocks opening when disabled", async () => {
  const dom = installMiniDom();
  const { createRoot } = await import("react-dom/client");
  const container = dom.doc.createElement("div");
  dom.doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const options = Array.from({ length: 8 }, (_, i) => ({
    value: `opt-${i}`,
    label: `选项 ${i}`,
    description: i === 6 ? "目标匹配项" : undefined,
  }));
  let selected = "opt-0";

  try {
    await act(async () => {
      root.render(
        React.createElement(MetisSelect, {
          "data-testid": "long-select",
          "aria-label": "长列表",
          value: selected,
          options,
          onChange: (v) => {
            selected = v;
          },
        }),
      );
    });

    const trigger = container.querySelector('[data-testid="long-select"]')!;
    await act(async () => {
      trigger.click();
    });

    const searchInput = dom.doc.body.querySelector(
      '[data-testid="long-select-menu-search"]',
    );
    assert.ok(searchInput, "options.length > 6 must auto-render search bar");

    // Filter by description text
    await act(async () => {
      setInputValue(searchInput!, "目标匹配");
    });
    const visibleOptions = dom.doc.body.querySelectorAll('[role="option"]');
    assert.equal(visibleOptions.length, 1);
    assert.equal(visibleOptions[0]!.getAttribute("data-value"), "opt-6");

    // Empty state on non-matching query
    await act(async () => {
      setInputValue(searchInput!, "不存在的词");
    });
    assert.equal(dom.doc.body.querySelectorAll('[role="option"]').length, 0);
    assert.ok(dom.doc.body.querySelector(".metis-picker-empty"));

    // Clear search and select opt-6 via Enter
    await act(async () => {
      setInputValue(searchInput!, "目标匹配");
    });
    await act(async () => {
      dispatchKey(searchInput!, { key: "Enter" });
    });
    assert.equal(selected, "opt-6");

    // Disabled select cannot open
    await act(async () => {
      root.render(
        React.createElement(MetisSelect, {
          "data-testid": "long-select",
          "aria-label": "长列表",
          value: selected,
          disabled: true,
          options,
          onChange: () => {},
        }),
      );
    });
    const disabledTrigger = container.querySelector(
      '[data-testid="long-select"]',
    )!;
    assert.equal(disabledTrigger.disabled, true);
    await act(async () => {
      disabledTrigger.click();
    });
    assert.equal(
      dom.doc.body.querySelector('[data-testid="long-select-menu"]'),
      null,
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    dom.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. SearchablePickerPopover & AnchoredPopover tests
// ---------------------------------------------------------------------------

test("SearchablePickerPopover renders header, footer slot, tones, and AnchoredPopover flips when viewport space is tight", async () => {
  const dom = installMiniDom();
  const { createRoot } = await import("react-dom/client");
  const container = dom.doc.createElement("div");
  dom.doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  let pickedId = "";
  let footerClicked = false;
  let closedCount = 0;

  function Harness() {
    const anchorRef = useRef<HTMLButtonElement | null>(null);
    const [open, setOpen] = useState(false);

    return React.createElement(
      "div",
      null,
      React.createElement(
        "button",
        {
          ref: (el: HTMLButtonElement | null) => {
            anchorRef.current = el;
            if (el) {
              // Place anchor near bottom edge so placement="down" must auto-flip to "up"
              (el as unknown as MiniElement).setMockRect({
                left: 1180,
                top: 660,
                width: 80,
                height: 28,
              });
            }
          },
          type: "button",
          "data-testid": "picker-anchor",
          onClick: () => setOpen((v) => !v),
        },
        "›",
      ),
      React.createElement(SearchablePickerPopover, {
        open,
        onClose: () => {
          closedCount += 1;
          setOpen(false);
        },
        anchorRef,
        placement: "down",
        align: "end",
        searchable: true,
        ariaLabel: "切换项目",
        testId: "breadcrumb-picker",
        items: [
          {
            id: "ws-1",
            label: "metis",
            subtitle: "/home/user/metis",
            selected: true,
            badge: "3",
          },
          {
            id: "ws-2",
            label: "danger-zone",
            tone: "danger",
            subtitle: "清理工作区",
          },
        ],
        onSelect: (item) => {
          pickedId = item.id;
        },
        header: React.createElement("span", null, "已注册工作区"),
        footer: React.createElement(
          "button",
          {
            type: "button",
            "data-testid": "picker-footer-action",
            onClick: () => {
              footerClicked = true;
            },
          },
          "+ 添加工作区…",
        ),
      }),
    );
  }

  try {
    await act(async () => {
      root.render(React.createElement(Harness));
    });

    const anchor = container.querySelector('[data-testid="picker-anchor"]')!;
    await act(async () => {
      anchor.click();
    });

    const pop = dom.doc.body.querySelector('[data-testid="breadcrumb-picker"]')!;
    assert.ok(pop);
    assert.equal(
      pop.getAttribute("data-placement"),
      "up",
      "AnchoredPopover must auto-flip from down to up when bottom space < 180px and top space is larger",
    );
    assert.ok(pop.textContent.includes("已注册工作区"));
    assert.ok(pop.querySelector(".is-tone-danger"));

    // Footer action slot works
    const footerBtn = pop.querySelector('[data-testid="picker-footer-action"]')!;
    await act(async () => {
      footerBtn.click();
    });
    assert.equal(footerClicked, true);

    // Outside mousedown dismisses popover
    const outsideEl = dom.doc.createElement("div");
    dom.doc.body.appendChild(outsideEl);
    await act(async () => {
      outsideEl.dispatchEvent(
        new MiniEvent("mousedown", { bubbles: true, cancelable: true }),
      );
    });
    assert.equal(closedCount, 1);
    assert.equal(
      dom.doc.body.querySelector('[data-testid="breadcrumb-picker"]'),
      null,
    );

    // Reopen and pick item
    await act(async () => {
      anchor.click();
    });
    const opt2 = dom.doc.body.querySelector('[role="option"][data-value="ws-2"]')!;
    await act(async () => {
      opt2.click();
    });
    assert.equal(pickedId, "ws-2");
  } finally {
    await act(async () => {
      root.unmount();
    });
    dom.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. MetisCheckbox & MetisSwitch tests
// ---------------------------------------------------------------------------

test("MetisCheckbox supports checked, indeterminate, danger tone, disabled, and bare vs labeled root", async () => {
  const dom = installMiniDom();
  const { createRoot } = await import("react-dom/client");
  const container = dom.doc.createElement("div");
  dom.doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const events: boolean[] = [];

  try {
    await act(async () => {
      root.render(
        React.createElement(
          "div",
          null,
          React.createElement(MetisCheckbox, {
            checked: false,
            indeterminate: true,
            tone: "danger",
            label: "强制删除未提交改动",
            description: "此操作不可撤销",
            "data-testid": "cb-indet",
            onChange: (v) => events.push(v),
          }),
          React.createElement(MetisCheckbox, {
            checked: true,
            disabled: true,
            "aria-label": "禁用复选框",
            "data-testid": "cb-bare-disabled",
            onChange: (v) => events.push(v),
          }),
        ),
      );
    });

    const cbIndet = container.querySelector('[data-testid="cb-indet"]')!;
    assert.equal(cbIndet.getAttribute("aria-checked"), "mixed");
    assert.equal(cbIndet.indeterminate, true);
    const indetRoot = container.querySelector(".metis-checkbox-tone-danger")!;
    assert.equal(indetRoot.tagName, "LABEL");
    assert.equal(
      indetRoot.querySelector(".metis-checkbox-box")!.getAttribute("data-state"),
      "indeterminate",
    );

    await act(async () => {
      cbIndet.click();
    });
    assert.deepEqual(events, [true]);

    // Bare checkbox renders SPAN root (never nested <label>)
    const bareRoot = container.querySelector(".metis-checkbox.is-bare")!;
    assert.equal(bareRoot.tagName, "SPAN");
    const cbDisabled = container.querySelector(
      '[data-testid="cb-bare-disabled"]',
    )!;
    assert.equal(cbDisabled.disabled, true);
    await act(async () => {
      cbDisabled.click();
    });
    assert.deepEqual(events, [true], "disabled checkbox must not emit onChange");
  } finally {
    await act(async () => {
      root.unmount();
    });
    dom.cleanup();
  }
});

test("MetisSwitch exposes role=switch, aria-checked, toggles on click, and respects disabled", async () => {
  const dom = installMiniDom();
  const { createRoot } = await import("react-dom/client");
  const container = dom.doc.createElement("div");
  dom.doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const states: boolean[] = [];

  function Harness() {
    const [on, setOn] = useState(false);
    return React.createElement(
      "div",
      null,
      React.createElement(MetisSwitch, {
        checked: on,
        label: "自动同步",
        description: "后台静默刷新",
        "data-testid": "sw-sync",
        onChange: (next) => {
          states.push(next);
          setOn(next);
        },
      }),
      React.createElement(MetisSwitch, {
        checked: true,
        disabled: true,
        "aria-label": "锁定开关",
        "data-testid": "sw-disabled",
        onChange: () => states.push(false),
      }),
    );
  }

  try {
    await act(async () => {
      root.render(React.createElement(Harness));
    });

    const sw = container.querySelector('[data-testid="sw-sync"]')!;
    assert.equal(sw.getAttribute("role"), "switch");
    assert.equal(sw.getAttribute("aria-checked"), "false");

    await act(async () => {
      sw.click();
    });
    assert.equal(sw.getAttribute("aria-checked"), "true");
    assert.deepEqual(states, [true]);

    const swDis = container.querySelector('[data-testid="sw-disabled"]')!;
    assert.equal(swDis.disabled, true);
    await act(async () => {
      swDis.click();
    });
    assert.deepEqual(states, [true]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    dom.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. SegmentedControl tests
// ---------------------------------------------------------------------------

test("SegmentedControl supports tablist/radiogroup roles, roving tabIndex, badges/dots, and arrow-key navigation skipping disabled items", async () => {
  const dom = installMiniDom();
  const { createRoot } = await import("react-dom/client");
  const container = dom.doc.createElement("div");
  dom.doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const changes: string[] = [];

  function Harness() {
    const [tab, setTab] = useState<"diff" | "files" | "docs">("diff");
    return React.createElement(SegmentedControl<"diff" | "files" | "docs">, {
      value: tab,
      size: "sm",
      role: "tablist",
      "aria-label": "审阅面板",
      "data-testid": "seg-review",
      options: [
        { value: "diff", label: "变更", badge: 4, testId: "seg-diff" },
        { value: "files", label: "文件", disabled: true, testId: "seg-files" },
        { value: "docs", label: "文档", dot: "unread", testId: "seg-docs" },
      ],
      onChange: (next) => {
        changes.push(next);
        setTab(next);
      },
    });
  }

  try {
    await act(async () => {
      root.render(React.createElement(Harness));
    });

    const seg = container.querySelector('[data-testid="seg-review"]')!;
    assert.equal(seg.getAttribute("role"), "tablist");
    const diffBtn = container.querySelector('[data-testid="seg-diff"]')!;
    const filesBtn = container.querySelector('[data-testid="seg-files"]')!;
    const docsBtn = container.querySelector('[data-testid="seg-docs"]')!;

    assert.equal(diffBtn.getAttribute("role"), "tab");
    assert.equal(diffBtn.getAttribute("aria-selected"), "true");
    assert.equal(diffBtn.tabIndex, 0);
    assert.equal(filesBtn.disabled, true);
    assert.equal(docsBtn.getAttribute("aria-selected"), "false");
    assert.equal(docsBtn.tabIndex, -1);
    assert.ok(diffBtn.querySelector(".metis-segmented-badge"));
    assert.ok(docsBtn.querySelector(".metis-segmented-dot.is-dot-unread"));

    // ArrowRight skips disabled "files" and selects + focuses "docs"
    await act(async () => {
      dispatchKey(diffBtn, { key: "ArrowRight" });
    });
    assert.deepEqual(changes, ["docs"]);
    assert.equal(docsBtn.getAttribute("aria-selected"), "true");
    assert.ok(dom.doc.activeElement === docsBtn, "ArrowRight moves focus to docs");

    // Home returns to first enabled item ("diff")
    await act(async () => {
      dispatchKey(docsBtn, { key: "Home" });
    });
    assert.deepEqual(changes, ["docs", "diff"]);
    assert.ok(dom.doc.activeElement === diffBtn, "Home moves focus to diff");
  } finally {
    await act(async () => {
      root.unmount();
    });
    dom.cleanup();
  }
});

test("SegmentedControl SSR renders radiogroup semantics cleanly", () => {
  const html = renderToStaticMarkup(
    React.createElement(SegmentedControl<"a" | "b">, {
      value: "b",
      role: "radiogroup",
      size: "xs",
      "aria-label": "模式",
      options: [
        { value: "a", label: "模式 A" },
        { value: "b", label: "模式 B" },
      ],
      onChange: () => {},
    }),
  );
  assert.match(html, /role="radiogroup"/);
  assert.match(html, /role="radio"/);
  assert.match(html, /aria-checked="true"/);
  assert.match(html, /metis-segmented-xs/);
});

// ---------------------------------------------------------------------------
// 5. Stream B Zero-Native-Control & Anti-Vertical-Stacking CSS Regression Guard
// ---------------------------------------------------------------------------

test("All 14 Stream B migrated components contain ZERO raw <select> and ZERO raw type=\"checkbox\"", () => {
  const migratedFiles = [
    "SettingsModal.tsx",
    "SettingsRolesTab.tsx",
    "SettingsEnvironmentTab.tsx",
    "ModelSettingsTab.tsx",
    "FastModelSettingsCard.tsx",
    "CustomProviderForm.tsx",
    "PermissionRuleList.tsx",
    "SchemaForm.tsx",
    "ExternalEnginesSection.tsx",
    "WorktreeCreateModal.tsx",
    "WorktreeRemoveConfirmModal.tsx",
    "WorkFrictionConfirm.tsx",
    "QuickSummonBar.tsx",
    "SessionOptionsPopover.tsx",
  ];

  for (const file of migratedFiles) {
    const src = readFileSync(path.join(RENDERER_COMPONENTS_DIR, file), "utf8");
    assert.equal(
      /<select\b/.test(src),
      false,
      `${file} must not contain raw <select>`,
    );
    assert.equal(
      /type\s*=\s*["']checkbox["']/.test(src),
      false,
      `${file} must not contain raw type="checkbox"`,
    );
  }
});

test("controls.css establishes OKLCH primitive styles and anti-vertical-stacking baseline", () => {
  const css = readFileSync(path.join(RENDERER_STYLES_DIR, "controls.css"), "utf8");
  assert.match(css, /\.is-truncate\s*\{[\s\S]*?text-overflow:\s*ellipsis/);
  assert.match(css, /\.btn-primary,[\s\S]*?white-space:\s*nowrap;[\s\S]*?flex-shrink:\s*0;/);
  assert.match(css, /\.metis-anchored-popover\s*\{/);
  assert.match(css, /\.metis-select-trigger\s*\{[\s\S]*?white-space:\s*nowrap;[\s\S]*?flex-shrink:\s*0;/);
  assert.match(css, /\.metis-checkbox-box\s*\{[\s\S]*?width:\s*15px;[\s\S]*?height:\s*15px;/);
  assert.match(css, /\.metis-checkbox\s+\.metis-checkbox-input\s*\{[\s\S]*?appearance:\s*none;/);
  assert.match(css, /\.metis-switch\s*\{/);
  assert.match(css, /\.metis-segmented-btn\s*\{[\s\S]*?white-space:\s*nowrap;[\s\S]*?flex-shrink:\s*0;/);
});
