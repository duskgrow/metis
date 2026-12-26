import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { PeleError } from "pele/lazy";
import type {
  MetisSessionArtifact,
  MetisSessionArtifactContent,
} from "@metis/protocol/runtime";
import type { RendererBridge } from "../renderer/bridge/types.ts";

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

const {
  MERMAID_RENDER_OPTIONS,
  MermaidDiagram,
  formatMermaidError,
  renderMermaidSvg,
  sanitizeSvgMarkup,
} = await import("../renderer/components/MermaidDiagram.tsx");
const { MarkdownBody } = await import(
  "../renderer/components/MarkdownBody.tsx"
);
const { ArtifactsPane } = await import(
  "../renderer/components/ArtifactsPane.tsx"
);
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);

test("renderMermaidSvg renders valid themeable SVG for flowchart, sequence, and pie diagrams", async () => {
  assert.equal(MERMAID_RENDER_OPTIONS.links, false);
  assert.equal(MERMAID_RENDER_OPTIONS.images, false);
  assert.equal(MERMAID_RENDER_OPTIONS.responsive, true);

  const flow = await renderMermaidSvg(
    `flowchart LR
  A[用户请求] --> B[Metis 服务端]
  B --> C{审核通过?}`,
    { idPrefix: "metis-test-flow" },
  );
  assert.equal(flow.type, "flowchart");
  assert.ok(flow.width > 0 && flow.height > 0);
  assert.ok(flow.svg.startsWith("<svg"));
  assert.ok(flow.svg.endsWith("</svg>"));
  assert.match(flow.svg, /--pele-bg/);
  assert.match(flow.svg, /--pele-surface/);
  assert.match(flow.svg, /max-width:100%;height:auto/);
  assert.match(flow.svg, /用户请求/);
  assert.match(flow.svg, /Metis 服务端/);

  const seq = await renderMermaidSvg(
    `sequenceDiagram
  participant U as 用户
  participant M as Metis
  U->>M: 发送任务
  M-->>U: 返回结果`,
    { idPrefix: "metis-test-seq" },
  );
  assert.equal(seq.type, "sequence");
  assert.ok(seq.svg.startsWith("<svg") && seq.svg.endsWith("</svg>"));
  assert.match(seq.svg, /发送任务/);

  const pie = await renderMermaidSvg(
    `pie title 资源分布
  "计算" : 60
  "存储" : 40`,
    { idPrefix: "metis-test-pie" },
  );
  assert.equal(pie.type, "pie");
  assert.match(pie.svg, /--pele-series-1/);
});

test("renderMermaidSvg blocks unsafe links, scripts, and event handlers from LLM diagrams", async () => {
  const maliciousDiagram = `flowchart LR
  A["<script>alert(1)</script><img src=x onerror=alert(1)>Safe"] --> B[Target]
  click A "javascript:alert(1)" "danger"
  click B "https://evil.example/phish" "external"`;

  const rendered = await renderMermaidSvg(maliciousDiagram, {
    idPrefix: "metis-sec",
  });

  assert.ok(rendered.svg.startsWith("<svg"));
  assert.equal(/<script\b/i.test(rendered.svg), false);
  assert.equal(/<img\b/i.test(rendered.svg), false);
  assert.equal(/<a\b/i.test(rendered.svg), false);
  assert.equal(/\bon[a-z]+\s*=/i.test(rendered.svg), false);
  assert.equal(/javascript:/i.test(rendered.svg), false);
  assert.equal(/https:\/\/evil\.example/i.test(rendered.svg), false);
});

test("sanitizeSvgMarkup strips dangerous SVG tags, attributes, and schemes while preserving safe refs", () => {
  const dirty = `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)" style="--_bg:var(--pele-bg);background:url(https://evil.test/x.png);color:var(--_fg)">
    <script>alert(2)</script>
    <foreignObject><div onclick="alert(3)">x</div></foreignObject>
    <a href="javascript:alert(4)"><rect x="0" y="0" width="10" height="10" onclick="boom()" /></a>
    <use href="#safe-marker" />
    <image xlink:href="data:image/svg+xml,<svg/>" />
  </svg>`;

  const clean = sanitizeSvgMarkup(dirty);
  assert.equal(/<script/i.test(clean), false);
  assert.equal(/<foreignObject/i.test(clean), false);
  assert.equal(/<a\b/i.test(clean), false);
  assert.equal(/\bon(?:load|click)\s*=/i.test(clean), false);
  assert.equal(/javascript:/i.test(clean), false);
  assert.equal(/data:image/i.test(clean), false);
  assert.equal(/https:\/\/evil\.test/i.test(clean), false);
  assert.match(clean, /href="#safe-marker"/);
  assert.match(clean, /--_bg:var\(--pele-bg\)/);
  assert.match(clean, /color:var\(--_fg\)/);
});

test("sanitizeSvgMarkup defeats nested tag smuggling, custom namespace hrefs, CSS comment obfuscation, <style> exfiltration, and external presentation url()", () => {
  const adversarial = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink">
    <style>
      @import url("https://evil.test/exfil.css");
      .node { fill: var(--pele-surface); background: u/**/rl(https://evil.test/leak.png); stroke: var(--pele-border); }
    </style>
    <scr<script></script>ipt>alert('nested')</script>
    <use x:href="javascript:alert(1)" />
    <use x:href="https://evil.test/sprite.svg#a" />
    <use href="#safe-id" />
    <path d="M0 0 L10 10" filter="url(https://evil.test/f.svg#x)" marker-end="url(#arrow-1)" style="background: u/**/rl(https://evil.test/bg.png); --_bg:var(--pele-bg); color: \\75rl(https://evil.test/esc)" />
  </svg>`;

  const clean = sanitizeSvgMarkup(adversarial);
  assert.equal(/<script/i.test(clean), false);
  assert.equal(/alert\(/i.test(clean), false);
  assert.equal(/javascript:/i.test(clean), false);
  assert.equal(/https:\/\/evil\.test/i.test(clean), false);
  assert.equal(/@import/i.test(clean), false);
  assert.equal(/x:href/i.test(clean), false);
  assert.equal(/filter=/i.test(clean), false);
  assert.match(clean, /href="#safe-id"/);
  assert.match(clean, /marker-end="url\(#arrow-1\)"/);
  assert.match(clean, /fill:\s*var\(--pele-surface\)/);
  assert.match(clean, /stroke:\s*var\(--pele-border\)/);
  assert.match(clean, /--_bg:var\(--pele-bg\)/);
});

test("renderMermaidSvg rejects invalid syntax cleanly and formatMermaidError produces quiet copy", async () => {
  await assert.rejects(
    async () => {
      await renderMermaidSvg("flowchart LR\n  A --> ");
    },
    (err: unknown) => {
      assert.ok(err instanceof PeleError);
      const formatted = formatMermaidError(err);
      assert.ok(formatted.length > 0 && formatted.length <= 120);
      assert.equal(formatted.includes("\n"), false);
      assert.match(formatted, /第 \d+ 行存在语法问题|语法/);
      return true;
    },
  );

  await assert.rejects(
    async () => {
      await renderMermaidSvg("notADiagramType\n  foo -> bar");
    },
    (err: unknown) => {
      assert.ok(err instanceof PeleError);
      assert.equal(formatMermaidError(err), "未识别的 Mermaid 图表类型");
      return true;
    },
  );

  assert.equal(
    formatMermaidError(new PeleError("too big", "limit")),
    "图表内容超出安全渲染限制",
  );
  assert.equal(formatMermaidError(new Error("boom")), "语法未能解析");
});

test("MarkdownBody routes mermaid fences to MermaidDiagram while preserving CodeBlock for other languages", () => {
  const md = [
    "下面是架构图：",
    "",
    "```mermaid",
    "flowchart LR",
    "  A[客户端] --> B[服务端]",
    "```",
    "",
    "以及示例 TypeScript 代码：",
    "",
    "```typescript",
    "export const answer = 42;",
    "```",
  ].join("\n");

  const html = renderToStaticMarkup(
    React.createElement(MarkdownBody, { content: md, streaming: true }),
  );

  assert.match(html, /data-testid="mermaid-diagram"/);
  assert.match(html, /data-diagram-type="flowchart"/);
  assert.match(html, /data-testid="mermaid-copy-btn"/);
  // While streaming / initial SSR mount, never flash an error banner
  assert.equal(html.includes('data-testid="mermaid-error-notice"'), false);
  // Standard code block remains untouched for non-mermaid languages
  assert.match(html, /class="md-code-block"/);
  assert.match(html, /class="md-code-lang">typescript</);
  assert.match(html, /export/);

  // Standalone MermaidDiagram component handles uppercase fence / empty code safely
  const standaloneHtml = renderToStaticMarkup(
    React.createElement(MermaidDiagram, {
      code: "sequenceDiagram\n  A->>B: Hi",
      streaming: false,
    }),
  );
  assert.match(standaloneHtml, /data-testid="mermaid-diagram"/);
  assert.match(standaloneHtml, /data-diagram-type="sequence"/);
});

test("Desktop typography tokens, pele theme parity, and composer dimming removal are intact", () => {
  const tokensCss = readFileSync(
    fileURLToPath(
      new URL("../renderer/styles/tokens.css", import.meta.url),
    ),
    "utf8",
  );
  const composerCss = readFileSync(
    fileURLToPath(
      new URL("../renderer/styles/composer.css", import.meta.url),
    ),
    "utf8",
  );
  const streamCss = readFileSync(
    fileURLToPath(
      new URL("../renderer/styles/stream.css", import.meta.url),
    ),
    "utf8",
  );

  // CJK + Latin unicode-range optical font pairing & CJK monospace fallback
  assert.match(tokensCss, /@font-face/);
  assert.match(tokensCss, /size-adjust:\s*98%/);
  assert.match(
    tokensCss,
    /unicode-range:\s*U\+4E00-9FFF,\s*U\+3400-4DBF,\s*U\+3000-303F,\s*U\+FF00-FFEF/,
  );
  assert.match(tokensCss, /Sarasa Mono SC/);

  // Required --pele-* mappings in both dark and light theme blocks
  const lightSplit = tokensCss.split('[data-theme="light"]');
  assert.equal(lightSplit.length, 2);
  const darkBlock = lightSplit[0]!;
  const lightBlock = lightSplit[1]!;
  for (const token of [
    "--pele-bg",
    "--pele-fg",
    "--pele-muted",
    "--pele-line",
    "--pele-surface",
    "--pele-surface-alt",
    "--pele-border",
    "--pele-accent",
    "--pele-critical",
    "--pele-error",
    "--pele-fg-on-dark",
    "--pele-fg-on-light",
    "--pele-font",
    "--pele-font-mono",
    "--pele-radius",
    "--pele-series-1",
    "--pele-series-8",
  ]) {
    assert.ok(darkBlock.includes(`${token}:`), `dark theme missing ${token}`);
    assert.ok(lightBlock.includes(`${token}:`), `light theme missing ${token}`);
  }

  // Composer dimming gradient removed & hairline scroll-below rule present
  assert.equal(composerCss.includes(".composer-dock-wrap::before"), false);
  assert.match(composerCss, /\.composer-dock-wrap\.has-scroll-below/);
  assert.match(composerCss, /padding:\s*24px 32px 32px 24px/);

  // Bilingual CSS properties on prose & explicit reset on code, no negative letter-spacing
  assert.match(streamCss, /text-autospace:\s*normal/);
  assert.match(streamCss, /text-spacing-trim:\s*trim-start/);
  assert.match(streamCss, /line-break:\s*strict/);
  assert.match(streamCss, /text-autospace:\s*no-autospace/);
  assert.match(streamCss, /max-width:\s*min\(100%,\s*44ic\)/);
  assert.equal(/letter-spacing:\s*-/.test(streamCss), false);
  assert.equal(/letter-spacing:\s*-/.test(composerCss), false);
});

function installMermaidMiniDom() {
  class MiniEvent {
    readonly type: string;
    readonly bubbles: boolean;
    readonly cancelable: boolean;
    readonly key: string;
    readonly isComposing: boolean;
    readonly keyCode: number;
    readonly button: number;
    readonly pointerId: number;
    readonly clientX: number;
    readonly clientY: number;
    defaultPrevented = false;
    propagationStopped = false;
    target: MiniTarget | null = null;
    currentTarget: MiniTarget | null = null;
    constructor(
      type: string,
      init?: {
        bubbles?: boolean;
        cancelable?: boolean;
        key?: string;
        button?: number;
        pointerId?: number;
        clientX?: number;
        clientY?: number;
      },
    ) {
      this.type = type;
      this.bubbles = Boolean(init?.bubbles);
      this.cancelable = Boolean(init?.cancelable);
      this.key = init?.key ?? "";
      this.isComposing = false;
      this.keyCode = 0;
      this.button = init?.button ?? 0;
      this.pointerId = init?.pointerId ?? 1;
      this.clientX = init?.clientX ?? 0;
      this.clientY = init?.clientY ?? 0;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {
      this.propagationStopped = true;
    }
  }

  class MiniTarget {
    private readonly listeners = new Map<
      string,
      Set<(e: MiniEvent) => void>
    >();
    addEventListener(type: string, fn: (e: MiniEvent) => void) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: (e: MiniEvent) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    protected getParentTarget(): MiniTarget | null {
      return null;
    }
    dispatchEvent(event: MiniEvent): boolean {
      if (!event.target) event.target = this;
      let cur: MiniTarget | null = this;
      while (cur) {
        event.currentTarget = cur;
        for (const fn of [...(cur.listeners.get(event.type) ?? [])]) {
          fn(event);
        }
        if (!event.bubbles || event.propagationStopped) break;
        cur = cur.getParentTarget();
      }
      return !event.defaultPrevented;
    }
  }

  class MiniNode extends MiniTarget {
    readonly nodeType: number;
    readonly nodeName: string;
    readonly ownerDocument: MiniDocument | null;
    parentNode: MiniNode | null = null;
    childNodes: MiniNode[] = [];
    nodeValue: string | null = null;
    constructor(nodeType: number, nodeName: string, doc: MiniDocument | null) {
      super();
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.ownerDocument = doc;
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
    get textContent(): string {
      if (this.nodeType === 3) return this.nodeValue ?? "";
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(val: string) {
      this.childNodes = [];
      if (val && this.ownerDocument) {
        this.appendChild(this.ownerDocument.createTextNode(val));
      }
    }
    protected override getParentTarget(): MiniTarget | null {
      return this.parentNode;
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
      if (idx < 0) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild<T extends MiniNode>(child: T): T {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    replaceChildren(...nodes: MiniNode[]) {
      for (const child of [...this.childNodes]) {
        child.parentNode = null;
      }
      this.childNodes = [];
      for (const node of nodes) {
        this.appendChild(node);
      }
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.removeChild(this);
      }
    }
    contains(other: MiniNode | null): boolean {
      let cur = other;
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
    readonly attrs = new Map<string, string>();
    readonly style: Record<string, string> = {};
    readonly dataset: Record<string, string> = {};
    tabIndex = 0;
    scrollTop = 0;
    clientWidth = 800;
    clientHeight = 600;
    constructor(
      tag: string,
      doc: MiniDocument,
      ns = "http://www.w3.org/1999/xhtml",
    ) {
      super(1, tag.toUpperCase(), doc);
      this.tagName = tag.toUpperCase();
      this.namespaceURI = ns;
    }
    get localName(): string {
      return this.tagName.toLowerCase();
    }
    get attributes(): Array<{ name: string; localName: string; value: string }> {
      return Array.from(this.attrs.entries()).map(([name, value]) => ({
        name,
        localName: name.includes(":") ? name.slice(name.indexOf(":") + 1) : name,
        value,
      }));
    }
    get className(): string {
      return this.attrs.get("class") ?? "";
    }
    set className(v: string) {
      this.attrs.set("class", v);
    }
    setAttribute(name: string, value: string) {
      const strVal = String(value);
      this.attrs.set(name, strVal);
      if (name.startsWith("data-")) {
        const camel = name
          .slice(5)
          .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        this.dataset[camel] = strVal;
      }
    }
    getAttribute(name: string): string | null {
      return this.attrs.get(name) ?? null;
    }
    removeAttribute(name: string) {
      this.attrs.delete(name);
    }
    hasAttribute(name: string): boolean {
      return this.attrs.has(name);
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
    click() {
      this.dispatchEvent(new MiniEvent("click", { bubbles: true }));
    }
    scrollIntoView() {}
    setPointerCapture() {}
    hasPointerCapture() {
      return false;
    }
    releasePointerCapture() {}
    getClientRects() {
      return [{ width: 100, height: 30 }];
    }
    getBoundingClientRect() {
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
      };
    }
    private matchesSimple(selector: string): boolean {
      const trimmed = selector.trim();
      if (trimmed === "*") return true;
      const attrMatch = /^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/.exec(trimmed);
      if (attrMatch) {
        return this.getAttribute(attrMatch[1]!) === attrMatch[2]!;
      }
      if (trimmed.startsWith(".")) {
        const cls = trimmed.slice(1);
        return this.className.split(/\s+/).includes(cls);
      }
      return this.tagName.toLowerCase() === trimmed.toLowerCase();
    }
    querySelectorAll(selector: string): MiniElement[] {
      const out: MiniElement[] = [];
      const walk = (node: MiniNode) => {
        for (const child of node.childNodes) {
          if (child instanceof MiniElement) {
            if (child.matchesSimple(selector)) out.push(child);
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
    closest(selector: string): MiniElement | null {
      let cur: MiniNode | null = this;
      while (cur) {
        if (cur instanceof MiniElement && cur.matchesSimple(selector)) {
          return cur;
        }
        cur = cur.parentNode;
      }
      return null;
    }
  }

  class MiniDocument extends MiniNode {
    readonly defaultView: MiniWindow;
    readonly documentElement: MiniElement;
    readonly head: MiniElement;
    readonly body: MiniElement;
    activeElement: MiniElement | null = null;
    visibilityState: "visible" | "hidden" = "visible";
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
    hasFocus(): boolean {
      return true;
    }
    protected override getParentTarget(): MiniTarget | null {
      return this.defaultView;
    }
    createElement(tag: string) {
      return new MiniElement(tag, this);
    }
    createElementNS(ns: string, tag: string) {
      return new MiniElement(tag, this, ns);
    }
    createTextNode(text: string) {
      const n = new MiniNode(3, "#text", this);
      n.nodeValue = String(text);
      return n;
    }
    createComment(text: string) {
      const n = new MiniNode(8, "#comment", this);
      n.nodeValue = String(text);
      return n;
    }
    createDocumentFragment() {
      return new MiniNode(11, "#document-fragment", this);
    }
    importNode<T extends MiniNode>(node: T, deep = true): T {
      const cloneNode = (src: MiniNode): MiniNode => {
        if (src instanceof MiniElement) {
          const copy = new MiniElement(src.localName, this, src.namespaceURI);
          for (const [k, v] of src.attrs.entries()) {
            copy.setAttribute(k, v);
          }
          Object.assign(copy.style, src.style);
          if (deep) {
            for (const child of src.childNodes) {
              copy.appendChild(cloneNode(child));
            }
          }
          return copy;
        }
        const copy = new MiniNode(src.nodeType, src.nodeName, this);
        copy.nodeValue = src.nodeValue;
        return copy;
      };
      return cloneNode(node) as T;
    }
    querySelector(selector: string): MiniElement | null {
      return this.documentElement.querySelector(selector);
    }
    querySelectorAll(selector: string): MiniElement[] {
      return this.documentElement.querySelectorAll(selector);
    }
  }

  class MiniWindow extends MiniTarget {
    readonly document: MiniDocument;
    readonly navigator = {
      platform: "Linux x86_64",
      userAgent: "NodeTest",
      clipboard: { writeText: async () => {} },
    };
    innerWidth = 1280;
    innerHeight = 800;
    readonly HTMLIFrameElement = class HTMLIFrameElement {};
    constructor() {
      super();
      this.document = new MiniDocument(this);
    }
    setTimeout = (fn: () => void, ms?: number) =>
      globalThis.setTimeout(fn, ms) as unknown as number;
    clearTimeout = (id: number) => globalThis.clearTimeout(id);
    setInterval = (fn: () => void, ms?: number) =>
      globalThis.setInterval(fn, ms) as unknown as number;
    clearInterval = (id: number) => globalThis.clearInterval(id);
    requestAnimationFrame = (cb: (t: number) => void) =>
      this.setTimeout(() => cb(Date.now()), 0);
    cancelAnimationFrame = (id: number) => this.clearTimeout(id);
    getSelection = () => ({
      isCollapsed: true,
      rangeCount: 0,
      toString: () => "",
    });
  }

  class MiniDOMParser {
    parseFromString(markup: string, _mimeType: string) {
      const doc = new MiniDocument(win);
      const trimmed = markup.trim();
      if (!trimmed.startsWith("<svg") || !trimmed.endsWith("</svg>")) {
        const err = new MiniElement("parsererror", doc);
        return {
          documentElement: err,
          querySelector: (sel: string) =>
            sel === "parsererror" ? err : err.querySelector(sel),
        };
      }
      const svgEl = new MiniElement("svg", doc, "http://www.w3.org/2000/svg");
      const openTagEnd = trimmed.indexOf(">");
      const openTag = openTagEnd > 0 ? trimmed.slice(4, openTagEnd) : "";
      const attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*"([^"]*)"/g;
      let match: RegExpExecArray | null;
      while ((match = attrRe.exec(openTag)) !== null) {
        svgEl.setAttribute(match[1]!, match[2]!);
      }
      svgEl.appendChild(doc.createTextNode(trimmed));
      return {
        documentElement: svgEl,
        querySelector: (sel: string) =>
          sel === "parsererror" ? null : svgEl.querySelector(sel),
      };
    }
  }

  const win = new MiniWindow();
  const keys = [
    "window",
    "document",
    "navigator",
    "Node",
    "Element",
    "HTMLElement",
    "Event",
    "DOMParser",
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
  define("Node", MiniNode);
  define("Element", MiniElement);
  define("HTMLElement", MiniElement);
  define("Event", MiniEvent);
  define("DOMParser", MiniDOMParser);
  define("HTMLIFrameElement", win.HTMLIFrameElement);
  define("requestAnimationFrame", win.requestAnimationFrame);
  define("cancelAnimationFrame", win.cancelAnimationFrame);
  define("IS_REACT_ACT_ENVIRONMENT", true);

  return {
    win,
    MiniEvent,
    restore() {
      for (const [k, desc] of saved.entries()) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
}

async function flushUi(ms = 30): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

test("MarkdownBody keeps MermaidDiagram mounted and Lightbox open when callback props change identity under StrictMode", async () => {
  const { win, restore } = installMermaidMiniDom();
  const { createRoot } = await import("react-dom/client");
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  // Ensure the flowchart renderer is already registered so we also verify
  // tryRenderMermaidSvgSync renders synchronously on Frame 0.
  await renderMermaidSvg("flowchart LR\n  X --> Y");

  const md = [
    "查看 `src/app.ts` 与 [架构说明](docs/guide.md) 中的流程：",
    "",
    "```mermaid",
    "flowchart LR",
    "  A[输入] --> B[渲染]",
    "```",
  ].join("\n");

  const openedByVersion: string[] = [];

  const renderUnderStrictMode = (props: React.ComponentProps<typeof MarkdownBody>) =>
    React.createElement(
      React.StrictMode,
      null,
      React.createElement(MarkdownBody, props),
    );

  try {
    await act(async () => {
      root.render(
        renderUnderStrictMode({
          content: md,
          onOpenFile: (ref) => openedByVersion.push(`v1:${ref.rawPath}`),
          resolveImageSrc: async () => null,
        }),
      );
    });

    // Synchronous Frame-0 verification (no flushUi wait): already-registered
    // diagram type must be ready immediately with an adopted <svg> element.
    const initialDiagram = container.querySelector('[data-testid="mermaid-diagram"]');
    assert.ok(initialDiagram, "expected mermaid-diagram root to mount");
    assert.equal(
      initialDiagram.getAttribute("data-state"),
      "ready",
      "registered diagram type should prime synchronously without pending raw-code flash",
    );
    const initialSvgHost = initialDiagram.querySelector(".md-mermaid-svg");
    const initialInlineSvg = initialSvgHost?.querySelector("svg") ?? null;
    assert.ok(initialInlineSvg, "SafeSvgHost must adopt sanitized <svg> into inline stage");

    const expandBtn = container.querySelector('[data-testid="mermaid-expand-btn"]');
    assert.ok(expandBtn, "expected expand button once diagram is ready");

    await act(async () => {
      expandBtn.click();
    });
    await flushUi(20);
    const lightbox = win.document.body.querySelector('[data-testid="mermaid-lightbox"]');
    assert.ok(lightbox, "expected mermaid lightbox to open");
    const lightboxSvg =
      lightbox.querySelector(".md-mermaid-svg")?.querySelector("svg") ?? null;
    assert.ok(lightboxSvg, "SafeSvgHost must adopt sanitized <svg> into lightbox canvas");
    assert.equal(lightboxSvg.style.width, "100%");
    assert.equal(lightboxSvg.style.height, "100%");
    assert.equal(lightboxSvg.style.maxWidth, "none");

    // Simulate rapid parent re-renders passing brand-new callback identities each time.
    for (let i = 2; i <= 5; i += 1) {
      await act(async () => {
        root.render(
          renderUnderStrictMode({
            content: md,
            onOpenFile: (ref) => openedByVersion.push(`v${i}:${ref.rawPath}`),
            resolveImageSrc: async () => null,
          }),
        );
      });
      const currentDiagram = container.querySelector('[data-testid="mermaid-diagram"]');
      assert.strictEqual(
        currentDiagram,
        initialDiagram,
        `MermaidDiagram must not remount on callback identity churn (pass ${i})`,
      );
      assert.strictEqual(
        currentDiagram?.querySelector(".md-mermaid-svg")?.querySelector("svg") ?? null,
        initialInlineSvg,
        `SafeSvgHost <svg> DOM node must stay stable across callback churn (pass ${i})`,
      );
      assert.equal(
        currentDiagram?.getAttribute("data-state"),
        "ready",
        `MermaidDiagram must never flash back to raw code/pending (pass ${i})`,
      );
      assert.ok(
        win.document.body.querySelector('[data-testid="mermaid-lightbox"]'),
        `MermaidLightbox must remain open across callback identity churn (pass ${i})`,
      );
    }

    // Also verify toggling callback presence (undefined -> function) does not unmount MermaidDiagram.
    await act(async () => {
      root.render(
        renderUnderStrictMode({
          content: md,
          onOpenFile: undefined,
          resolveImageSrc: undefined,
        }),
      );
    });
    assert.strictEqual(
      container.querySelector('[data-testid="mermaid-diagram"]'),
      initialDiagram,
    );
    assert.ok(win.document.body.querySelector('[data-testid="mermaid-lightbox"]'));

    await act(async () => {
      root.render(
        renderUnderStrictMode({
          content: md,
          onOpenFile: (ref) => openedByVersion.push(`latest:${ref.rawPath}`),
          resolveImageSrc: async () => null,
        }),
      );
    });
    assert.strictEqual(
      container.querySelector('[data-testid="mermaid-diagram"]'),
      initialDiagram,
    );

    // Clicking BOTH the inline code file ref (MarkdownCode) and the file link (MarkdownAnchor)
    // must invoke the latest callback propagated via MarkdownCallbacksContext.
    const fileRefBtn = container.querySelector('[data-file-ref="src/app.ts"]');
    assert.ok(fileRefBtn, "expected inline file reference button");
    const fileLink = container.querySelector('[data-file-ref="docs/guide.md"]');
    assert.ok(fileLink, "expected markdown anchor file reference link");
    await act(async () => {
      fileRefBtn.click();
      fileLink.click();
    });
    assert.deepEqual(openedByVersion, ["latest:src/app.ts", "latest:docs/guide.md"]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("ArtifactsPane preserves MermaidDiagram, Lightbox, and resolved images across shallow-cloned artifact snapshots", async () => {
  const { win, restore } = installMermaidMiniDom();
  const { createRoot } = await import("react-dom/client");
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const mdArtifact: MetisSessionArtifact = {
    id: "art-plan",
    sessionId: "sess-1",
    name: "plan.md",
    title: "架构方案",
    relativePath: "plan.md",
    kind: "markdown",
    mimeType: "text/markdown",
    bytes: 256,
    revision: "rev-1",
    updatedAtMs: 2_000,
    source: "metis-file",
  };
  const imgArtifact: MetisSessionArtifact = {
    id: "art-img",
    sessionId: "sess-1",
    name: "arch.png",
    title: "架构图",
    relativePath: "arch.png",
    kind: "image",
    mimeType: "image/png",
    bytes: 68,
    revision: "rev-img-1",
    updatedAtMs: 1_000,
    source: "metis-file",
  };

  const mdContent: MetisSessionArtifactContent = {
    artifact: mdArtifact,
    encoding: "utf8",
    content: [
      "# 架构总览",
      "",
      "```mermaid",
      "flowchart TD",
      "  Client --> Host",
      "```",
      "",
      "![架构截图](arch.png)",
    ].join("\n"),
  };

  const tinyPngBase64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN2EAAAAASUVORK5CYII=";
  let imageReadCalls = 0;

  const baseSnapshot = buildInitialLiveSnapshot();
  const mockBridge = {
    async readWorkspaceFile() {
      return { ok: false, error: "not found" };
    },
    async readSessionArtifact(
      _sessionId: string,
      query: { artifactId?: string; relativePath?: string },
    ): Promise<MetisSessionArtifactContent> {
      if (query.artifactId === "art-img" || query.relativePath === "arch.png") {
        imageReadCalls += 1;
        return {
          artifact: imgArtifact,
          encoding: "base64",
          content: tinyPngBase64,
        };
      }
      return mdContent;
    },
  } as unknown as RendererBridge;

  const renderArtifacts = (artifactsList: readonly MetisSessionArtifact[]) =>
    React.createElement(
      MetisBridgeContext.Provider,
      {
        value: {
          bridge: mockBridge,
          snapshot: baseSnapshot,
          theme: "dark",
          setTheme: () => {},
        },
      },
      React.createElement(
        KeyboardProvider,
        null,
        React.createElement(ArtifactsPane, {
          nodeId: "local",
          cwd: "/workspace/metis",
          sessionId: "sess-1",
          artifacts: artifactsList,
          active: true,
          onOpenFile: () => {},
        }),
      ),
    );

  try {
    await act(async () => {
      root.render(renderArtifacts([mdArtifact, imgArtifact]));
    });
    await flushUi(50);

    const initialDiagram = container.querySelector('[data-testid="mermaid-diagram"]');
    assert.ok(initialDiagram, "expected MermaidDiagram inside ArtifactsPane");
    assert.equal(initialDiagram.getAttribute("data-state"), "ready");
    assert.ok(
      initialDiagram.querySelector(".md-mermaid-svg")?.querySelector("svg"),
      "expected adopted <svg> inside ArtifactsPane",
    );
    assert.equal(imageReadCalls, 1, "expected local artifact image to resolve once");
    assert.ok(
      container.querySelector(".md-image"),
      "expected local artifact image to render ready <img>",
    );

    const expandBtn = container.querySelector('[data-testid="mermaid-expand-btn"]');
    assert.ok(expandBtn, "expected expand button");
    await act(async () => {
      expandBtn.click();
    });
    await flushUi(20);
    assert.ok(
      win.document.body.querySelector('[data-testid="mermaid-lightbox"]'),
      "expected Lightbox to open inside ArtifactsPane",
    );

    // Simulate repeated bridge emit() shallow clones of session.artifacts while streaming.
    for (let tick = 0; tick < 5; tick += 1) {
      const clonedArtifacts = [mdArtifact, imgArtifact].map((a) => ({ ...a }));
      await act(async () => {
        root.render(renderArtifacts(clonedArtifacts));
      });
      assert.strictEqual(
        container.querySelector('[data-testid="mermaid-diagram"]'),
        initialDiagram,
        `ArtifactsPane MermaidDiagram remounted on cloned artifacts tick ${tick}`,
      );
      assert.equal(
        initialDiagram.getAttribute("data-state"),
        "ready",
        `ArtifactsPane MermaidDiagram flickered to pending on tick ${tick}`,
      );
      assert.ok(
        win.document.body.querySelector('[data-testid="mermaid-lightbox"]'),
        `ArtifactsPane MermaidLightbox auto-closed on tick ${tick}`,
      );
    }

    assert.equal(
      imageReadCalls,
      1,
      "unchanged cloned artifact snapshots must not re-fetch local images",
    );

    // Positive invalidation check: bumping image artifact revision must re-fetch the image
    // while keeping the MermaidDiagram mounted and its Lightbox open.
    const updatedImgArtifact: MetisSessionArtifact = {
      ...imgArtifact,
      revision: "rev-img-2",
      updatedAtMs: 1_500,
    };
    await act(async () => {
      root.render(renderArtifacts([{ ...mdArtifact }, updatedImgArtifact]));
    });
    await flushUi(40);
    assert.equal(
      imageReadCalls,
      2,
      "updated image artifact revision must invalidate markdownImageResolver and re-fetch",
    );
    assert.strictEqual(
      container.querySelector('[data-testid="mermaid-diagram"]'),
      initialDiagram,
      "image artifact revision update must not remount MermaidDiagram",
    );
    assert.ok(
      win.document.body.querySelector('[data-testid="mermaid-lightbox"]'),
      "image artifact revision update must not close MermaidLightbox",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("MermaidDiagram keeps Lightbox open and preserves zoom across streaming settle, guards drag-release, and resets state on close/clear", async () => {
  const { win, MiniEvent, restore } = installMermaidMiniDom();
  const { createRoot } = await import("react-dom/client");
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const flowCode = "flowchart LR\n  A[Start] --> B[Done]";

  try {
    await act(async () => {
      root.render(
        React.createElement(MermaidDiagram, {
          code: flowCode,
          streaming: true,
        }),
      );
    });

    const diagramEl = container.querySelector('[data-testid="mermaid-diagram"]');
    assert.ok(diagramEl);
    assert.equal(diagramEl.getAttribute("data-state"), "pending");

    // Wait for streaming debounce (160ms) + async render
    await flushUi(230);
    assert.equal(diagramEl.getAttribute("data-state"), "ready");

    const expandBtn = container.querySelector('[data-testid="mermaid-expand-btn"]');
    assert.ok(expandBtn);
    await act(async () => {
      expandBtn.click();
    });
    await flushUi(30);

    const lightbox = win.document.body.querySelector('[data-testid="mermaid-lightbox"]');
    assert.ok(lightbox, "expected lightbox open");
    const zoomInBtn = lightbox.querySelector('[aria-label="放大"]');
    const readoutEl = lightbox.querySelector(".md-mermaid-zoom-readout");
    assert.ok(zoomInBtn && readoutEl);
    const beforeZoom = readoutEl.textContent;
    await act(async () => {
      zoomInBtn.click();
    });
    const afterZoom = readoutEl.textContent;
    assert.notEqual(afterZoom, beforeZoom, "expected zoom-in to change zoom readout");

    // Transition streaming true -> false for the same already-rendered diagram.
    await act(async () => {
      root.render(
        React.createElement(MermaidDiagram, {
          code: flowCode,
          streaming: false,
        }),
      );
    });
    await flushUi(220);

    assert.equal(diagramEl.getAttribute("data-state"), "ready");
    assert.ok(
      win.document.body.querySelector('[data-testid="mermaid-lightbox"]'),
      "lightbox must remain open when streaming finishes",
    );
    assert.equal(
      readoutEl.textContent,
      afterZoom,
      "zoom level must not snap back when streaming finishes for unchanged diagram",
    );

    // Dragging inside the panel and releasing on the backdrop must NOT dismiss the lightbox.
    const panel = lightbox.querySelector(".md-mermaid-lightbox-panel");
    assert.ok(panel);
    await act(async () => {
      panel.dispatchEvent(new MiniEvent("pointerdown", { bubbles: true }));
      lightbox.dispatchEvent(new MiniEvent("click", { bubbles: true }));
    });
    assert.ok(
      win.document.body.querySelector('[data-testid="mermaid-lightbox"]'),
      "releasing drag on backdrop must not close lightbox",
    );

    // Closing mid-drag via Escape must reset dragging state before reopening.
    const stage = lightbox.querySelector(".md-mermaid-lightbox-stage");
    assert.ok(stage);
    await act(async () => {
      stage.dispatchEvent(new MiniEvent("pointerdown", { bubbles: true, button: 0 }));
    });
    assert.ok(stage.className.includes("is-dragging"), "expected dragging state active");
    await act(async () => {
      win.dispatchEvent(new MiniEvent("keydown", { key: "Escape" }));
    });
    assert.equal(
      win.document.body.querySelector('[data-testid="mermaid-lightbox"]'),
      null,
      "Escape should close lightbox mid-drag",
    );

    // Reopen and verify dragging class is cleanly reset.
    const reopenBtn = container.querySelector('[data-testid="mermaid-expand-btn"]');
    assert.ok(reopenBtn);
    await act(async () => {
      reopenBtn.click();
    });
    await flushUi(20);
    const reopenedLightbox = win.document.body.querySelector('[data-testid="mermaid-lightbox"]');
    assert.ok(reopenedLightbox);
    const reopenedStage = reopenedLightbox.querySelector(".md-mermaid-lightbox-stage");
    assert.ok(reopenedStage);
    assert.equal(
      reopenedStage.className.includes("is-dragging"),
      false,
      "reopened lightbox must not retain stale is-dragging state",
    );

    // Clearing code while lightbox is open must also clear expanded so restoring
    // valid code does not pop the lightbox back open unprompted.
    await act(async () => {
      root.render(
        React.createElement(MermaidDiagram, {
          code: "",
          streaming: false,
        }),
      );
    });
    assert.equal(
      win.document.body.querySelector('[data-testid="mermaid-lightbox"]'),
      null,
    );
    await act(async () => {
      root.render(
        React.createElement(MermaidDiagram, {
          code: flowCode,
          streaming: false,
        }),
      );
    });
    await flushUi(40);
    assert.equal(diagramEl.getAttribute("data-state"), "ready");
    assert.equal(
      win.document.body.querySelector('[data-testid="mermaid-lightbox"]'),
      null,
      "restoring valid code after clear must not reopen lightbox unprompted",
    );

    // Reopen once more and verify genuine backdrop click closes cleanly.
    const expandAgainBtn = container.querySelector('[data-testid="mermaid-expand-btn"]');
    assert.ok(expandAgainBtn);
    await act(async () => {
      expandAgainBtn.click();
    });
    await flushUi(20);
    const finalLightbox = win.document.body.querySelector('[data-testid="mermaid-lightbox"]');
    assert.ok(finalLightbox);
    await act(async () => {
      finalLightbox.dispatchEvent(new MiniEvent("pointerdown", { bubbles: true }));
      finalLightbox.dispatchEvent(new MiniEvent("click", { bubbles: true }));
    });
    assert.equal(
      win.document.body.querySelector('[data-testid="mermaid-lightbox"]'),
      null,
      "genuine backdrop click should close lightbox",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});
