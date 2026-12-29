import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import React, { act } from "react";
import type {
  HostSessionWorkContextMeta,
  WorkContextPreviewDto,
} from "@metis/protocol";
import type {
  SessionItem,
  WorkAutopilotStatusDto,
  WorkGlassBoxCardDto,
  WorkId,
  WorkRecordDto,
} from "../renderer/bridge/types.ts";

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
      !/\.[cm]?[jt]sx?$/i.test(specifier) &&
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

const { createRoot } = await import("react-dom/client");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");
const { buildFixtureSnapshot } = await import(
  "../renderer/bridge/mock-fixtures.ts"
);
const {
  WORK_AUTONOMY_LABEL,
  WORK_MAINLINE_STAGES,
  WORK_ROLE_LABEL,
  formatWorkRoleLabel,
  isReadOnlyRoleSpec,
  isReadOnlyWorkSession,
  isWriteCapableWorkSession,
  listSelectableWorkRoles,
  resolveDefaultIsolateChecked,
  resolveRecommendedRoleIdForWork,
} = await import("../renderer/components/work-view-utils.ts");
const {
  WorkStageArtifactsSection,
  WorkStageBar,
  resolvePrimaryTopLevelSession,
  resolveWorkContextCapsulePresentation,
  resolveWorkStagePrimaryAction,
} = await import("../renderer/components/WorkSharedSections.tsx");
const { WorkStageDrawer } = await import(
  "../renderer/components/WorkGlassCard.tsx"
);
const { WorkItemHomeView } = await import(
  "../renderer/components/WorkItemHomeView.tsx"
);
const { WorkLedgerView, resolveAutopilotPillState } = await import(
  "../renderer/components/WorkLedgerView.tsx"
);
const {
  MetisWorkCard,
  SubagentDelegationBlock,
  extractWorkCardHeaderSubject,
  resolveWorkArtifactFilePath,
  resolveWorkOpVerb,
} = await import("../renderer/components/ToolCallCards.tsx");
const { ConversationPane } = await import(
  "../renderer/components/ConversationPane.tsx"
);
const { projectSubagentStepsFromChildMessages } = await import(
  "../renderer/bridge/subagent-presentation.ts"
);

// ---------------------------------------------------------------------------
// Minimal DOM stub for React rendering tests (restored cleanly per test)
// ---------------------------------------------------------------------------

class MiniEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  target: MiniNode | null = null;
  currentTarget: MiniNode | null = null;
  key = "";
  keyCode = 0;
  isComposing = false;
  constructor(
    type: string,
    init?: {
      bubbles?: boolean;
      cancelable?: boolean;
      key?: string;
      keyCode?: number;
      isComposing?: boolean;
    },
  ) {
    this.type = type;
    this.bubbles = Boolean(init?.bubbles);
    this.cancelable = Boolean(init?.cancelable);
    if (init?.key) this.key = init.key;
    if (init?.keyCode) this.keyCode = init.keyCode;
    if (init?.isComposing) this.isComposing = init.isComposing;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {}
  stopImmediatePropagation() {}
}

class MiniNode {
  nodeType: number;
  nodeName: string;
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  value = "";
  defaultValue = "";
  checked = false;
  defaultChecked = false;
  disabled = false;
  private _text = "";
  ownerDocument: MiniDoc | null = null;
  listeners = new Map<string, Set<(e: unknown) => void>>();

  constructor(nodeType: number, name: string, doc: MiniDoc | null) {
    this.nodeType = nodeType;
    this.nodeName = name;
    this.tagName = name;
    this.ownerDocument = doc;
  }
  get nodeValue(): string | null {
    return this.nodeType === 3 || this.nodeType === 8 ? this._text : null;
  }
  set nodeValue(v: string | null) {
    this._text = v ?? "";
  }
  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._text;
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this._text = String(v ?? "");
    } else {
      this.childNodes = [];
      if (v) {
        const tn = new MiniNode(3, "#text", this.ownerDocument);
        tn.nodeValue = String(v);
        this.appendChild(tn);
      }
    }
  }
  get type(): string {
    return this.attributes.get("type") ?? "";
  }
  set type(v: string) {
    this.attributes.set("type", String(v ?? ""));
  }
  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  setAttributeNS(_ns: string | null, name: string, value: string): void {
    this.setAttribute(name, value);
  }
  closest(sel: string): MiniNode | null {
    let cur: MiniNode | null = this;
    while (cur) {
      if (cur.matchesSelector(sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get className(): string {
    return this.attributes.get("class") ?? "";
  }
  set className(val: string) {
    this.attributes.set("class", String(val));
  }
  get children(): MiniNode[] {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  appendChild(child: MiniNode): MiniNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: MiniNode, ref: MiniNode | null): MiniNode {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const idx = ref ? this.childNodes.indexOf(ref) : -1;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child: MiniNode): MiniNode {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
    if (name === "disabled") this.disabled = true;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  contains(other: MiniNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  addEventListener(type: string, fn: (e: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (e: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev: MiniEvent): boolean {
    ev.target = this;
    let cur: MiniNode | null = this;
    while (cur) {
      ev.currentTarget = cur;
      for (const fn of [...(cur.listeners.get(ev.type) ?? [])]) {
        fn(ev);
      }
      if (!ev.bubbles) break;
      cur = cur.parentNode;
    }
    return !ev.defaultPrevented;
  }
  click(): void {
    if (this.disabled) return;
    if (this.tagName === "INPUT" && this.getAttribute("type") === "checkbox") {
      this.checked = !this.checked;
    }
    this.dispatchEvent(new MiniEvent("click", { bubbles: true, cancelable: true }));
  }
  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  blur(): void {
    if (this.ownerDocument?.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 200, bottom: 32, width: 200, height: 32 };
  }
  getAllText(): string {
    if (this.nodeType === 3) return this.nodeValue ?? this.textContent ?? "";
    let out = "";
    for (const c of this.childNodes) out += c.getAllText();
    return out;
  }
  matchesSelector(sel: string): boolean {
    if (this.nodeType !== 1) return false;
    const trimmed = sel.trim();
    const attrMatch = trimmed.match(/^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/);
    if (attrMatch) {
      return this.getAttribute(attrMatch[1]!) === attrMatch[2];
    }
    if (trimmed.startsWith(".")) {
      const cls = trimmed.slice(1);
      return this.className.split(/\s+/).includes(cls);
    }
    return this.tagName.toLowerCase() === trimmed.toLowerCase();
  }
  querySelectorAll(sel: string): MiniNode[] {
    const out: MiniNode[] = [];
    const visit = (node: MiniNode) => {
      for (const c of node.childNodes) {
        if (c.matchesSelector(sel)) out.push(c);
        visit(c);
      }
    };
    visit(this);
    return out;
  }
  querySelector(sel: string): MiniNode | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
}

class MiniDoc extends MiniNode {
  documentElement: MiniNode;
  body: MiniNode;
  activeElement: MiniNode;
  defaultView: unknown = null;
  constructor() {
    super(9, "#document", null);
    this.documentElement = new MiniNode(1, "HTML", this);
    this.body = new MiniNode(1, "BODY", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
  }
  createElement(tag: string): MiniNode {
    return new MiniNode(1, tag.toUpperCase(), this);
  }
  createElementNS(_ns: string, tag: string): MiniNode {
    return new MiniNode(1, tag.toUpperCase(), this);
  }
  createTextNode(text: string): MiniNode {
    const n = new MiniNode(3, "#text", this);
    n.nodeValue = String(text);
    return n;
  }
  createComment(text: string): MiniNode {
    const n = new MiniNode(8, "#comment", this);
    n.nodeValue = String(text);
    return n;
  }
  createDocumentFragment(): MiniNode {
    return new MiniNode(11, "#document-fragment", this);
  }
  hasFocus(): boolean {
    return true;
  }
}

function installMiniDom() {
  const doc = new MiniDoc();
  const winListeners = new Map<string, Set<(e: unknown) => void>>();
  const lsStore = new Map<string, string>();
  class MiniIFrameElement extends MiniNode {}
  const win = {
    document: doc,
    navigator: {
      platform: "Linux",
      userAgent: "node",
      clipboard: { writeText: async () => {} },
    },
    location: { href: "http://localhost/", search: "", pathname: "/" },
    localStorage: {
      getItem: (k: string) => lsStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        lsStore.set(k, String(v));
      },
      removeItem: (k: string) => {
        lsStore.delete(k);
      },
      clear: () => lsStore.clear(),
    },
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    HTMLElement: MiniNode,
    HTMLIFrameElement: MiniIFrameElement,
    Element: MiniNode,
    Node: MiniNode,
    Event: MiniEvent,
    MouseEvent: MiniEvent,
    KeyboardEvent: MiniEvent,
    requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    addEventListener(type: string, fn: (e: unknown) => void) {
      let s = winListeners.get(type);
      if (!s) {
        s = new Set();
        winListeners.set(type, s);
      }
      s.add(fn);
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: MiniEvent) {
      for (const fn of [...(winListeners.get(ev.type) ?? [])]) fn(ev);
      return !ev.defaultPrevented;
    },
  };
  doc.defaultView = win;

  const g = globalThis as Record<string, unknown>;
  const saved = {
    window: g.window,
    document: g.document,
    HTMLElement: g.HTMLElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
    Element: g.Element,
    Node: g.Node,
    localStorage: g.localStorage,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };
  g.window = win;
  g.document = doc;
  g.HTMLElement = MiniNode;
  g.HTMLIFrameElement = MiniIFrameElement;
  g.Element = MiniNode;
  g.Node = MiniNode;
  g.localStorage = win.localStorage;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  return {
    win,
    doc,
    restore() {
      g.window = saved.window;
      g.document = saved.document;
      g.HTMLElement = saved.HTMLElement;
      g.HTMLIFrameElement = saved.HTMLIFrameElement;
      g.Element = saved.Element;
      g.Node = saved.Node;
      g.localStorage = saved.localStorage;
      g.IS_REACT_ACT_ENVIRONMENT = saved.IS_REACT_ACT_ENVIRONMENT;
    },
  };
}

function makeWork(overrides: Partial<WorkRecordDto> = {}): WorkRecordDto {
  return {
    id: "wrk_test_1" as WorkId,
    title: "统一 Work OS 阶段交接体验",
    summary: "梳理阶段交接与上下文注入",
    livingSpec: "## 目标\n实现统一阶段交接与执行上下文胶囊。",
    status: "shaping",
    cadence: "once",
    cadenceState: {},
    autonomy: "observe",
    prototypeMode: false,
    workspaceMountId: null,
    projectKey: "metis",
    acceptance: ["通过自动化测试"],
    anchors: [],
    traits: {},
    priorityScore: 50,
    ttlAt: null,
    revision: 3,
    createdAt: "2026-12-27T08:00:00.000Z",
    updatedAt: "2026-12-27T09:00:00.000Z",
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionItem> = {}): SessionItem {
  return {
    id: "ses_test_1",
    hostId: "local",
    hostName: "Local",
    isLocalHost: true,
    engineId: "dsh",
    title: "规划会话",
    project: "metis",
    cwd: "/repo/metis",
    status: "idle",
    archived: false,
    updatedLabel: "刚刚",
    roleId: "planner",
    ...overrides,
  } as SessionItem;
}

function makeCard(work: WorkRecordDto): WorkGlassBoxCardDto {
  return {
    workId: work.id,
    kind: "work",
    l1: {
      badge: "立项",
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

// ---------------------------------------------------------------------------
// 1. Extensible Chinese Role Vocabulary & Read-Only Detection
// ---------------------------------------------------------------------------

test("Role vocabulary aligns with @metis/protocol SSOT and supports arbitrary custom roles", () => {
  assert.equal(WORK_ROLE_LABEL.orchestrator, "任务编排");
  assert.equal(WORK_ROLE_LABEL.planner, "架构规划");
  assert.equal(WORK_ROLE_LABEL.worker, "执行子代理");
  assert.equal(WORK_ROLE_LABEL.explorer, "探索调研员");
  assert.equal(WORK_ROLE_LABEL.reviewer, "对抗审查顾问");
  assert.equal("image-gen" in WORK_ROLE_LABEL, false);

  assert.equal(WORK_AUTONOMY_LABEL.observe, "人工把关");
  assert.equal(WORK_AUTONOMY_LABEL.auto, "自动推进");
  assert.equal(WORK_AUTONOMY_LABEL.off, "纯手动");

  const customCatalog = [
    {
      id: "orchestrator",
      name: "任务编排",
      capabilities: ["fs.read", "fs.write", "terminal.exec"],
      permissions: { sandbox: "workspace-write" },
    },
    {
      id: "sql-auditor",
      name: "SQL 审计师",
      description: "只读数据库性能审阅",
      capabilities: ["fs.read", "search.code"],
      permissions: { sandbox: "read-only" },
    },
    {
      id: "release-pilot",
      name: "发布领航员",
      description: "可执行变更的自定义发布角色",
      capabilities: ["fs.read", "fs.write", "terminal.exec"],
      permissions: { sandbox: "workspace-write" },
    },
    {
      id: "sidecar",
      name: "内部侧车",
      capabilities: [],
      permissions: { sandbox: "read-only" },
    },
  ] as const;

  assert.equal(formatWorkRoleLabel("sql-auditor", customCatalog), "SQL 审计师");
  assert.equal(formatWorkRoleLabel("release-pilot", customCatalog), "发布领航员");
  assert.equal(formatWorkRoleLabel("planner", customCatalog), "架构规划");

  assert.equal(isReadOnlyRoleSpec("sql-auditor", customCatalog), true);
  assert.equal(isReadOnlyRoleSpec("release-pilot", customCatalog), false);
  assert.equal(
    isReadOnlyWorkSession(makeSession({ roleId: "sql-auditor" }), customCatalog),
    true,
  );
  assert.equal(
    isWriteCapableWorkSession(
      makeSession({ roleId: "release-pilot" }),
      customCatalog,
    ),
    true,
  );

  const selectable = listSelectableWorkRoles(customCatalog);
  assert.deepEqual(
    selectable.map((r) => r.id),
    ["orchestrator", "sql-auditor", "release-pilot"],
  );

  assert.equal(
    resolveRecommendedRoleIdForWork(makeWork({ status: "shaping" }), customCatalog),
    "planner",
  );
  assert.equal(
    resolveRecommendedRoleIdForWork(
      makeWork({ status: "active", traits: { researchOnly: true } }),
      customCatalog,
    ),
    "explorer",
  );
  assert.equal(
    resolveRecommendedRoleIdForWork(makeWork({ status: "ready" }), customCatalog),
    "orchestrator",
  );
});

// ---------------------------------------------------------------------------
// 2. Unified Stage Primary Action Resolver (§4.3.A)
// ---------------------------------------------------------------------------

test("resolveWorkStagePrimaryAction covers all §4.3.A stage handoff & non-masking rules", () => {
  const plannerSession = makeSession({ id: "ses_plan", roleId: "planner" });
  const orchestratorSession = makeSession({
    id: "ses_orch",
    roleId: "orchestrator",
  });
  const explorerSession = makeSession({ id: "ses_exp", roleId: "explorer" });

  // shaping with 0 sessions -> start_planning + secondary submit_review
  const shapingEmpty = resolveWorkStagePrimaryAction({
    work: makeWork({ status: "shaping" }),
    boundTopLevelSessions: [],
    surface: "surface",
  });
  assert.equal(shapingEmpty.kind, "start_planning");
  assert.equal(shapingEmpty.label, "开始立项规划");
  assert.equal(shapingEmpty.secondaryLabel, "提交方案评审");

  // shaping with planner & stageReady -> highlighted 提交方案评审 → + 查看规划对话
  const shapingReady = resolveWorkStagePrimaryAction({
    work: makeWork({
      status: "shaping",
      stageReady: {
        fromStage: "shaping",
        targetStage: "plan_review",
        summary: "方案与验收标准已定稿",
        originRoleId: "planner",
        sessionId: "ses_plan",
        emittedAt: "2026-12-27T09:10:00.000Z",
      },
    }),
    boundTopLevelSessions: [plannerSession],
    supportsIsolatedCheckout: true,
    surface: "surface",
  });
  assert.equal(shapingReady.kind, "submit_review");
  assert.equal(shapingReady.label, "提交方案评审 →");
  assert.equal(shapingReady.targetStatus, "plan_review");
  assert.equal(shapingReady.highlight, true);
  assert.equal(shapingReady.secondaryLabel, "查看规划对话");
  assert.equal(shapingReady.secondarySessionId, "ses_plan");

  // plan_review awaiting_human -> approve into ready buffer with isolation toggle
  const planReviewAwaiting = resolveWorkStagePrimaryAction({
    work: makeWork({
      status: "plan_review",
      liveExecution: {
        state: "awaiting_human",
        stage: "plan_review",
        updatedAt: "2026-12-27T09:12:00.000Z",
      },
    }),
    boundTopLevelSessions: [plannerSession],
    supportsIsolatedCheckout: true,
    surface: "surface",
  });
  assert.equal(planReviewAwaiting.kind, "approve");
  assert.equal(planReviewAwaiting.targetStatus, "ready");
  assert.equal(planReviewAwaiting.supportsIsolationToggle, true);
  assert.equal(planReviewAwaiting.secondaryKind, "send_back");

  // ready with ONLY read-only planner session -> MUST NOT mask execution handoff!
  const readyOnlyPlanner = resolveWorkStagePrimaryAction({
    work: makeWork({ status: "ready" }),
    boundTopLevelSessions: [plannerSession],
    supportsIsolatedCheckout: true,
    surface: "surface",
  });
  assert.equal(readyOnlyPlanner.kind, "handoff_execute");
  assert.equal(readyOnlyPlanner.label, "立即优先执行 →");
  assert.equal(readyOnlyPlanner.secondaryKind, "enter_session");
  assert.equal(readyOnlyPlanner.secondaryLabel, "查看规划对话");

  // ready with write-capable orchestrator -> enter_session on surface / transition_active on bar
  const readyWithOrchSurface = resolveWorkStagePrimaryAction({
    work: makeWork({ status: "ready" }),
    boundTopLevelSessions: [orchestratorSession],
    surface: "surface",
  });
  assert.equal(readyWithOrchSurface.kind, "enter_session");
  assert.equal(readyWithOrchSurface.label, "进入编排对话 →");

  // active with ONLY read-only planner session -> 补建编排执行 →
  const activeOnlyPlanner = resolveWorkStagePrimaryAction({
    work: makeWork({
      status: "active",
      traits: { autoReworkCount: 2, maxAutoRework: 3 },
    }),
    boundTopLevelSessions: [plannerSession],
    surface: "surface",
  });
  assert.equal(activeOnlyPlanner.kind, "handoff_execute");
  assert.equal(activeOnlyPlanner.label, "补建编排执行 →");
  assert.equal(activeOnlyPlanner.statusBadge?.label, "自动返工 (2/3)");
  assert.equal(activeOnlyPlanner.secondaryLabel, "查看规划对话");

  // active research-only with explorer -> valid executor, 进入主对话 →
  const activeResearch = resolveWorkStagePrimaryAction({
    work: makeWork({ status: "active", traits: { researchOnly: true } }),
    boundTopLevelSessions: [explorerSession],
    surface: "surface",
  });
  assert.equal(activeResearch.kind, "enter_session");
  assert.equal(activeResearch.label, "进入主对话 →");
  assert.equal(activeResearch.sessionId, "ses_exp");

  // review auditing -> 独立审查验收中…
  const reviewAuditingBar = resolveWorkStagePrimaryAction({
    work: makeWork({
      status: "review",
      liveExecution: {
        state: "auditing",
        stage: "review",
        updatedAt: "2026-12-27T09:15:00.000Z",
      },
    }),
    surface: "bar",
  });
  assert.equal(reviewAuditingBar.kind, "auditing_status");
  assert.equal(reviewAuditingBar.label, "独立审查验收中…");

  // done auto-passed -> honest 独立审查已自动通过 badge
  const doneAutoPassed = resolveWorkStagePrimaryAction({
    work: makeWork({
      status: "done",
      traits: { autoPassed: true },
    }),
    surface: "bar",
  });
  assert.equal(doneAutoPassed.statusBadge?.label, "独立审查已自动通过");
});

// ---------------------------------------------------------------------------
// 3. WorkContextCapsule States & Interactive Popover Preview Caching
// ---------------------------------------------------------------------------

test("WorkContextCapsule presentation states & draft/live WorkStageBar rendering", async () => {
  const work = makeWork({ status: "active", revision: 4 });

  const pendingPres = resolveWorkContextCapsulePresentation(null, work, true);
  assert.equal(pendingPres.tone, "pending");
  assert.equal(pendingPres.label, "✦ 待首轮注入");

  const syncedMeta: HostSessionWorkContextMeta = {
    workId: work.id,
    injected: true,
    deliveryMode: "injected_execution_context",
    injectedRevision: 4,
    currentWorkRevision: 4,
    currentStage: "active",
    deliveredStage: "active",
    byteLength: 1843,
    sections: [
      "WORK_HEADER",
      "LIVING_SPEC",
      "ACCEPTANCE_AND_OUTPUTS",
      "ARTIFACTS_L1",
      "STAGE_DIRECTIVE",
    ],
    artifactCount: 2,
    blockerCount: 0,
  };
  const syncedPres = resolveWorkContextCapsulePresentation(syncedMeta, work);
  assert.equal(syncedPres.tone, "synced");
  assert.equal(syncedPres.label, "✦ 上下文 v4");

  const stageChangedPres = resolveWorkContextCapsulePresentation(
    {
      ...syncedMeta,
      deliveryMode: "transition_or_delta_queued",
      deliveredStage: "shaping",
      currentStage: "active",
    },
    work,
  );
  assert.equal(stageChangedPres.tone, "stale");
  assert.equal(stageChangedPres.label, "↻ 阶段已变 · 下轮同步");

  const deltaPres = resolveWorkContextCapsulePresentation(
    {
      ...syncedMeta,
      deliveryMode: "transition_or_delta_queued",
      injectedRevision: 3,
      currentWorkRevision: 5,
    },
    makeWork({ status: "active", revision: 5 }),
  );
  assert.equal(deltaPres.tone, "stale");
  assert.equal(deltaPres.label, "↻ 待下轮同步 v5");

  // Interactive render test for draft mode & popover preview caching
  const { doc, restore } = installMiniDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  let fetchCount = 0;

  const previewDto: WorkContextPreviewDto = {
    workId: work.id,
    revision: 4,
    stage: "active",
    roleId: "orchestrator",
    text: '<METIS_EXECUTION_CONTEXT kind="work_snapshot" work_id="wrk_test_1">\nhello\n</METIS_EXECUTION_CONTEXT>',
    byteLength: 1843,
    maxBytes: 3600,
    hash: "abc123",
    sections: ["WORK_HEADER", "LIVING_SPEC", "ARTIFACTS_L1", "STAGE_DIRECTIVE"],
    artifactCount: 2,
    blockerCount: 0,
  };

  try {
    // Draft session: hides stage transition buttons, keeps rail + capsule + dock toggle
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(WorkStageBar, {
            work,
            variant: "thread",
            isDraftSession: true,
            workContextMeta: null,
            contextRoleId: "orchestrator",
            onOpenWorkDock: () => {},
            onTransition: () => {},
            onFetchContextPreview: async () => {
              fetchCount += 1;
              return previewDto;
            },
          }),
        ),
      );
    });

    assert.equal(
      container.querySelector('[data-testid="work-stage-bar-submit-review-thread"]'),
      null,
      "draft session must hide stage transition action buttons",
    );
    const capsule = container.querySelector('[data-testid="work-context-capsule"]');
    assert.ok(capsule, "WorkContextCapsule must render inside 35px WorkStageBar");
    assert.ok(capsule.getAllText().includes("待首轮注入"));
    assert.ok(
      container.querySelector('[data-testid="thread-work-signal-chip"]'),
      "work dock toggle must stay active in draft mode",
    );

    // Click capsule -> open popover -> expand raw preview twice -> cached (fetchCount === 1)
    await act(async () => {
      capsule.click();
    });
    const popover = container.querySelector('[data-testid="work-context-popover"]');
    assert.ok(popover, "popover must open on capsule click");
    const popText = popover.getAllText();
    assert.ok(popText.includes("执行上下文注入"));
    assert.ok(popText.includes("阶段产物指针 (0)"));
    assert.equal(
      /\bL1\b|\bCAS\b/.test(popText),
      false,
      "popover must never leak banned internal jargon L1/CAS",
    );

    const toggleRawBtn = container.querySelector(
      '[data-testid="work-context-preview-toggle"]',
    )!;
    await act(async () => {
      toggleRawBtn.click();
      await Promise.resolve();
    });
    assert.equal(fetchCount, 1);
    assert.ok(
      popover.getAllText().includes("阶段产物指针 (2)"),
      "popover must reflect hydrated artifactCount after preview fetch",
    );
    assert.ok(
      container
        .querySelector('[data-testid="work-context-preview-raw"]')
        ?.getAllText()
        .includes("<METIS_EXECUTION_CONTEXT"),
    );

    // Collapse and re-expand -> cache hit, no duplicate RPC!
    await act(async () => {
      toggleRawBtn.click();
    });
    await act(async () => {
      toggleRawBtn.click();
      await Promise.resolve();
    });
    assert.equal(fetchCount, 1, "preview must be cached by workId@rev:roleId");
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

// ---------------------------------------------------------------------------
// 4. Honest 4-State Autopilot Pill (WorkLedgerView)
// ---------------------------------------------------------------------------

test("resolveAutopilotPillState distinguishes paused, running, standby, and neutral observe", () => {
  const base: WorkAutopilotStatusDto = {
    enabled: true,
    paused: false,
    activeAutoRuns: 0,
    maxAutoConcurrency: 2,
  };

  // 1. Paused
  const paused = resolveAutopilotPillState(
    { ...base, paused: true },
    [makeWork({ status: "ready", autonomy: "auto" })],
  );
  assert.equal(paused.tone, "paused");
  assert.equal(paused.label, "自动调度已暂停");

  // 2. Running
  const running = resolveAutopilotPillState(
    { ...base, activeAutoRuns: 2 },
    [makeWork({ status: "active", autonomy: "auto" })],
  );
  assert.equal(running.tone, "running");
  assert.equal(running.label, "自动推进中 (2)");

  // 3. Standby
  const standby = resolveAutopilotPillState(base, [
    makeWork({ status: "ready", autonomy: "auto" }),
    makeWork({ id: "wrk_2" as WorkId, status: "active", autonomy: "auto" }),
    makeWork({ id: "wrk_3" as WorkId, status: "done", autonomy: "auto" }),
  ]);
  assert.equal(standby.tone, "standby");
  assert.equal(standby.label, "自动调度待命 (1 待发 / 2 项开启)");

  // 4. Default observe (0 auto-enabled works -> neutral hollow dot, NEVER green!)
  const observe = resolveAutopilotPillState(base, [
    makeWork({ status: "ready", autonomy: "observe" }),
    makeWork({ id: "wrk_2" as WorkId, status: "active", autonomy: "off" }),
  ]);
  assert.equal(observe.tone, "observe");
  assert.equal(observe.label, "默认人工把关");
});

// ---------------------------------------------------------------------------
// 5. WorkStageDrawer Non-Masking Handoff & WorkItemHomeView + 新建对话 Role Split
// ---------------------------------------------------------------------------

test("WorkStageDrawer keeps handoff CTA visible when only a read-only planner session exists", async () => {
  const { doc, restore } = installMiniDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const work = makeWork({ status: "ready" });
  const plannerSession = makeSession({ id: "ses_plan_1", roleId: "planner" });
  const snap = buildFixtureSnapshot("normal");
  const bridge = createMockBridge("normal");
  const dispatched: Array<{ workId: string; roleId?: string; isolation?: string }> =
    [];

  try {
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkStageDrawer, {
              nodeId: "local",
              work,
              card: makeCard(work),
              allWorks: [work],
              hostWorkspaces: [
                {
                  id: "ws_1",
                  project: "metis",
                  cwd: "/repo/metis",
                  isGitRepo: true,
                },
              ],
              boundSessions: [plannerSession],
              allSessions: [plannerSession],
              effectiveCwd: "/repo/metis",
              onSelectSession: () => {},
              onQuickAction: async () => {},
              onDispatchWork: async (w, _cwd, opts) => {
                dispatched.push({
                  workId: w.id,
                  roleId: opts?.roleId,
                  isolation: opts?.isolation,
                });
              },
              onRequestFriction: () => {},
              onMountWorkspace: async () => {},
              onInheritHeritage: async () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
    });

    const primaryBtn = container.querySelector(
      `[data-testid="work-card-primary-${work.id}"]`,
    )!;
    assert.ok(primaryBtn, "handoff primary CTA must be rendered");
    assert.ok(
      primaryBtn.getAllText().includes("立即优先执行"),
      `expected 立即优先执行, got: ${primaryBtn.getAllText()}`,
    );
    const secondaryBtn = container.querySelector(
      '[data-testid="work-stage-secondary-session"]',
    )!;
    assert.ok(
      secondaryBtn?.getAllText().includes("查看规划对话"),
      "secondary CTA must allow returning to the read-only planner session",
    );

    await act(async () => {
      primaryBtn.click();
    });
    assert.deepEqual(dispatched, [
      { workId: work.id, roleId: "orchestrator", isolation: "isolated" },
    ]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("WorkItemHomeView + 新建对话 split button lists custom roles and passes explicitRoleId", async () => {
  const { doc, restore } = installMiniDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const work = makeWork({ status: "shaping" });
  const snap = buildFixtureSnapshot("normal");
  const baseBridge = createMockBridge("normal");
  const testBridge = {
    ...baseBridge,
    getWorkDetail: async () => ({
      ok: true,
      data: {
        ok: true as const,
        work,
        card: makeCard(work),
        children: [],
        parents: [],
        parentProgress: { total: 0, done: 0, active: 0, blocked: 0 },
        edges: [],
        artifacts: [],
        runs: [],
        events: [],
        heritagePreview: {
          workId: work.id,
          decisions: [],
          specs: [],
          lessons: [],
        },
        mount: null,
        linkedCwd: "/repo/metis",
      },
    }),
  };

  const createdCalls: Array<{ workId: string; roleId?: string | null }> = [];
  const customCatalog = [
    {
      id: "orchestrator",
      name: "任务编排",
      capabilities: ["fs.read", "fs.write"],
      permissions: { sandbox: "workspace-write" },
    },
    {
      id: "planner",
      name: "架构规划",
      capabilities: ["fs.read"],
      permissions: { sandbox: "read-only" },
    },
    {
      id: "sql-auditor",
      name: "SQL 审计师",
      description: "数据库只读审阅专家",
      capabilities: ["fs.read"],
      permissions: { sandbox: "read-only" },
    },
  ] as const;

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
                theme: "light",
                setTheme: () => {},
              },
            },
            React.createElement(WorkItemHomeView, {
              nodeId: "local",
              workId: work.id,
              bridgeData: null,
              allWorks: [work],
              sessions: [],
              hostWorkspaces: [
                {
                  id: "ws_1",
                  project: "metis",
                  cwd: "/repo/metis",
                  isGitRepo: true,
                },
              ],
              installedPacks: [],
              rolesCatalog: customCatalog,
              onBack: () => {},
              onSelectWork: () => {},
              onCreateWorkSession: async (w, _cwd, _hid, explicitRoleId) => {
                createdCalls.push({ workId: w.id, roleId: explicitRoleId });
              },
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const newSessionBtn = container.querySelector(
      '[data-testid="work-home-new-session"]',
    )!;
    assert.ok(
      newSessionBtn.getAllText().includes("+ 新建对话 · 架构规划"),
      `expected shaping recommended role label, got: ${newSessionBtn.getAllText()}`,
    );

    const roleTrigger = container.querySelector(
      '[data-testid="work-home-new-session-role-trigger"]',
    )!;
    await act(async () => {
      roleTrigger.click();
    });

    const customRoleItem = container.querySelector(
      '[data-testid="work-home-new-session-role-sql-auditor"]',
    )!;
    assert.ok(customRoleItem, "custom role must appear in live role picker");
    assert.ok(customRoleItem.getAllText().includes("SQL 审计师"));
    assert.ok(customRoleItem.getAllText().includes("只读"));

    await act(async () => {
      customRoleItem.click();
      await Promise.resolve();
    });
    assert.deepEqual(createdCalls, [
      { workId: work.id, roleId: "sql-auditor" },
    ]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

// ---------------------------------------------------------------------------
// 6. Semantic V2 Work Tool Call Timeline (ToolCallCards) & Zero work_mutate
// ---------------------------------------------------------------------------

test("ToolCallCards maps all V2 work_signal & work_query ops cleanly with flat subtitles and zero work_mutate", () => {
  const signalCases: ReadonlyArray<{
    readonly op: string;
    readonly args?: Record<string, unknown>;
    readonly expectedVerb: string;
  }> = [
    { op: "stage_ready", expectedVerb: "宣告阶段就绪" },
    { op: "needs_input", expectedVerb: "请求人工拍板" },
    { op: "propose_split", expectedVerb: "提交拆解提案" },
    { op: "report_blocker", expectedVerb: "上报外部阻塞" },
    {
      op: "report_blocker",
      args: { nonBlocking: true },
      expectedVerb: "登记跟进发现",
    },
    {
      op: "report_artifact",
      args: { artifactKind: "review" },
      expectedVerb: "提交审查结论",
    },
    {
      op: "report_artifact",
      args: { artifactKind: "spec" },
      expectedVerb: "登记阶段产物",
    },
    { op: "update_spec", expectedVerb: "更新立项方案" },
    // V1 history fallback
    { op: "human_action", expectedVerb: "请求人工处理" },
    { op: "andon", expectedVerb: "拉响异常警报" },
  ];

  for (const c of signalCases) {
    const verb = resolveWorkOpVerb("work_signal", c.op, c.args);
    assert.equal(verb, c.expectedVerb);
    assert.equal(verb.includes("work_mutate"), false);
  }

  assert.equal(resolveWorkOpVerb("work_query", "frontier"), "查询待推进事项");
  assert.equal(resolveWorkOpVerb("work_query", "ready"), "查询待推进事项");
  assert.equal(resolveWorkOpVerb("work_query", "show"), "查看事项详情");
  assert.equal(resolveWorkOpVerb("work_query", "list"), "查询事项列表");
  assert.equal(resolveWorkOpVerb("work_query", "graph"), "查询依赖图谱");

  for (const op of ["create", "update", "transition", "edge", "unknown"]) {
    const verb = resolveWorkOpVerb("work_mutate", op);
    assert.equal(
      verb.includes("work_mutate"),
      false,
      "NEVER render raw work_mutate in visible UI text",
    );
  }

  // Flat top-level subtitle extraction
  assert.equal(
    extractWorkCardHeaderSubject({
      args: { verdict: "approved", summary: "全部检查通过" },
    }),
    "通过 · 全部检查通过",
  );
  assert.equal(
    extractWorkCardHeaderSubject({
      args: { targetStage: "review", summary: "自测与构建完成" },
    }),
    "→ 验收 · 自测与构建完成",
  );
  assert.equal(
    extractWorkCardHeaderSubject({
      args: { title: "设计方案", path: ".metis/plans/work-os.md" },
    }),
    "设计方案 (.metis/plans/work-os.md)",
  );
  assert.equal(
    extractWorkCardHeaderSubject({
      args: { query: "阶段交接" },
    }),
    "“阶段交接”",
  );
});

test("MetisWorkCard interactive clicks trigger onOpenWork & onOpenFile, resolveWorkArtifactFilePath filters URIs, and subagent projection strips English toolSummary", async () => {
  // 1. resolveWorkArtifactFilePath extracts valid file paths and rejects external/non-file URIs
  assert.equal(
    resolveWorkArtifactFilePath({ sourceRef: "file:.metis/plans/spec.md" }),
    ".metis/plans/spec.md",
  );
  assert.equal(
    resolveWorkArtifactFilePath({ l2Detail: { path: "docs/work-system.md" } }),
    "docs/work-system.md",
  );
  assert.equal(
    resolveWorkArtifactFilePath({ sourceRef: "sidecar:thr_abc" }),
    undefined,
  );
  assert.equal(
    resolveWorkArtifactFilePath({ sourceRef: "https://example.com/spec.md" }),
    undefined,
  );
  assert.equal(
    resolveWorkArtifactFilePath({ sourceRef: "file://remote/evil.md" }),
    undefined,
  );

  // 2. Subagent step projection ignores synthetic English toolSummary on built-in metis-work
  const projected = projectSubagentStepsFromChildMessages([
    {
      id: "m-sub-1",
      role: "assistant",
      content: "",
      timestamp: "10:00",
      blocks: [
        {
          kind: "tools",
          tools: [
            {
              id: "sub-wq-1",
              name: "mcp_metis-work_work_query",
              toolKind: "mcp",
              mcpServer: "metis-work",
              mcpTool: "work_query",
              summary: "Inspect current work item",
              brief: "Inspect current work item",
              status: "running",
              durationMs: 0,
              inputPreview: JSON.stringify({ op: "show", workId: "wrk_sub_1" }),
            },
          ],
        },
      ],
    },
  ]);
  assert.equal(projected.activeAction, "查看事项详情 · wrk_sub_1");
  assert.equal(projected.stepPreviews[0]?.summary, "查看事项详情 · wrk_sub_1");

  // 3. Interactive click on tool-work-link and tool-file-link fires callbacks cleanly without bubbling toggle
  const { doc, restore } = installMiniDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const openedWorks: string[] = [];
  const openedFiles: string[] = [];
  let toggledCount = 0;

  try {
    await act(async () => {
      root.render(
        React.createElement(MetisWorkCard, {
          tool: {
            id: "interactive-work-show",
            name: "work_query",
            toolKind: "mcp",
            mcpServer: "metis-work",
            mcpTool: "work_query",
            summary: "work_query",
            status: "done",
            durationMs: 14,
            inputPreview: JSON.stringify({ op: "show", workId: "wrk_main_1" }),
            outputPreview: JSON.stringify({
              work: {
                id: "wrk_main_1",
                title: "主事项",
                status: "active",
                expectedOutputs: [
                  { title: "核心规范", path: ".metis/plans/work-os-tool-call-unification.md" },
                ],
              },
              edges: [
                { fromId: "wrk_main_1", toId: "wrk_peer_2", kind: "blocks", reason: "前置依赖" },
              ],
            }),
          },
          isExpanded: true,
          onToggle: () => {
            toggledCount += 1;
          },
          onOpenWork: (wid) => {
            openedWorks.push(wid);
          },
          onOpenFile: (ref) => {
            openedFiles.push(ref.rawPath);
          },
        }),
      );
    });

    const workLinks = container.querySelectorAll('[data-testid="tool-work-link"]');
    assert.ok(workLinks.length >= 2, "expected clickable work links in detail & edges");
    const peerBtn = workLinks.find(
      (n) => n.getAttribute("data-work-id") === "wrk_peer_2",
    )!;
    assert.ok(peerBtn, "expected peer edge wrk_peer_2 link button");

    await act(async () => {
      peerBtn.click();
    });
    assert.deepEqual(openedWorks, ["wrk_peer_2"]);
    assert.equal(toggledCount, 0, "clicking work link must not toggle card collapse");

    const fileBtn = container.querySelector('[data-testid="tool-file-link"]')!;
    assert.ok(fileBtn, "expected clickable file link");
    await act(async () => {
      fileBtn.click();
    });
    assert.deepEqual(openedFiles, [".metis/plans/work-os-tool-call-unification.md"]);
    assert.equal(toggledCount, 0, "clicking file link must not toggle card collapse");
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Review regressions: ConversationPane opens WorkStageDrawer for bound wrk_* without linkedWork prop, review_brief_v1 parses file:line & rejects bad URIs, and unhydrated SubagentToolCard hides English toolSummary", async () => {
  const { doc, restore } = installMiniDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  try {
    // 1. Major #1: ConversationPane WITHOUT linkedWork prop resolves effectiveLinkedWork via snapshot.workByNode
    const baseSnapshot = buildFixtureSnapshot("rich");
    const hostId = baseSnapshot.hosts[0]!.id;
    const baseSession = baseSnapshot.sessions[0]!;
    const boundWorkId = "wrk_bound_prod_1" as const;
    const otherWorkId = "wrk_other_prod_2" as const;
    const nowIso = "2026-12-28T08:00:00.000Z";
    const boundWork = {
      id: boundWorkId,
      title: "当前绑定事项",
      status: "active" as const,
      revision: 3,
      autonomy: "observe" as const,
      cadence: "once" as const,
      sizingTier: "standard" as const,
      riskLevel: "medium" as const,
      projectKey: "metis",
      summary: "当前会话绑定事项摘要",
      livingSpec: "### 目标\n原地展开右侧抽屉",
      acceptance: ["点击当前绑定事项原地展开抽屉"],
      expectedOutputs: [],
      traits: {},
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const otherWork = {
      ...boundWork,
      id: otherWorkId,
      title: "外部关联事项",
      status: "ready" as const,
    };
    const session = {
      ...baseSession,
      id: "ses-bound-prod-1",
      hostId,
      workId: undefined,
    };
    const snapshot = {
      ...baseSnapshot,
      defaultDensity: "detailed" as const,
      sessions: [session],
      activeSessionId: session.id,
      messagesBySession: {
        ...baseSnapshot.messagesBySession,
        [session.id]: [
          {
            id: "m-work-links-1",
            role: "assistant" as const,
            content: "",
            timestamp: "16:20",
            blocks: [
              {
                kind: "tools" as const,
                tools: [
                  {
                    id: "tc-bound-graph",
                    name: "mcp_metis-work_work_query",
                    toolKind: "mcp" as const,
                    mcpServer: "metis-work",
                    mcpTool: "work_query",
                    summary: "work_query",
                    status: "done" as const,
                    durationMs: 12,
                    inputPreview: JSON.stringify({ op: "graph" }),
                    outputPreview: JSON.stringify({
                      work: { id: boundWorkId, title: "当前绑定事项", status: "active" },
                      edges: [
                        { fromId: boundWorkId, toId: otherWorkId, kind: "blocks" },
                      ],
                    }),
                  },
                ],
              },
            ],
          },
        ],
      },
      workByNode: {
        [hostId]: {
          status: "ready" as const,
          works: [boundWork, otherWork],
          cardsByWorkId: {},
          graph: { edges: [] },
          bridge: {
            sessionBindings: {
              [session.id]: boundWorkId,
            },
          },
          digest: {
            activeCount: 1,
            readyCount: 1,
            blockedCount: 0,
            reviewCount: 0,
            conflictCards: [],
            pendingReviewCards: [],
            frontierWorks: [],
          },
        },
      },
    };
    const bridge = createMockBridge({ initialSnapshot: snapshot as never });
    let openWorkDockCount = 0;
    const selectedWorks: string[] = [];

    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge, snapshot: snapshot as never, mode: "mock" } },
          React.createElement(
            KeyboardProvider,
            null,
            React.createElement(ConversationPane, {
              snapshot: snapshot as never,
              session: session as never,
              activeWorkspace: snapshot.activeWorkspace,
              sidebarOpen: true,
              onRenameSession: () => {},
              onToggleArchiveSession: () => {},
              onCreateSession: () => {},
              onSendPrompt: () => {},
              onStopRun: () => {},
              onResolveApproval: async () => true,
              onAnswerQuestion: async () => true,
              onReconnectHost: () => {},
              onOpenWorkDock: () => {
                openWorkDockCount += 1;
              },
              onSelectWork: (wid) => {
                selectedWorks.push(wid);
              },
            }),
          ),
        ),
      );
    });

    const paneLinks = container.querySelectorAll('[data-testid="tool-work-link"]');
    const boundBtn = paneLinks.find(
      (n) => n.getAttribute("data-work-id") === boundWorkId,
    );
    const otherBtn = paneLinks.find(
      (n) => n.getAttribute("data-work-id") === otherWorkId,
    );
    assert.ok(boundBtn, "expected bound wrk_* link inside ConversationPane");
    assert.ok(otherBtn, "expected other wrk_* link inside ConversationPane");

    await act(async () => {
      boundBtn!.click();
    });
    assert.equal(
      openWorkDockCount,
      1,
      "clicking current bound wrk_* without linkedWork prop must open WorkStageDrawer in place",
    );
    assert.deepEqual(
      selectedWorks,
      [],
      "clicking current bound wrk_* must NOT navigate away to WorkItemHomeView",
    );

    await act(async () => {
      otherBtn!.click();
    });
    assert.equal(openWorkDockCount, 1);
    assert.deepEqual(selectedWorks, [otherWorkId]);

    // 2. Major #3: review_brief_v1 finding location splits :line/:start-end and rejects invalid URIs/prose
    const openedRefs: Array<{
      readonly rawPath: string;
      readonly startLine?: number;
      readonly endLine?: number;
    }> = [];
    await act(async () => {
      root.render(
        React.createElement(MetisWorkCard, {
          tool: {
            id: "tc-review-l2-locations",
            name: "work_recall",
            toolKind: "mcp",
            mcpServer: "metis-work",
            mcpTool: "work_recall",
            summary: "work_recall",
            status: "done",
            durationMs: 9,
            inputPreview: JSON.stringify({ op: "artifact", targetId: "art_rev_1", layer: "l2" }),
            outputPreview: JSON.stringify({
              artifact: {
                id: "art_rev_1",
                kind: "review",
                title: "对抗审查报告",
                l2Detail: {
                  envelopeKind: "review_brief_v1",
                  verdict: "changes_requested",
                  counts: { critical: 0, major: 2, minor: 2 },
                  criteriaMatrix: [],
                  findings: [
                    {
                      severity: "major",
                      title: "绑定检查缺陷",
                      location: "apps/desktop/renderer/components/ConversationPane.tsx:2586",
                      scenario: "s",
                      fix: "f",
                    },
                    {
                      severity: "major",
                      title: "范围行号缺陷",
                      location: "apps/desktop/renderer/components/ToolCallCards.tsx:8162-8175",
                      scenario: "s",
                      fix: "f",
                    },
                    {
                      severity: "minor",
                      title: "非法外链不可点击",
                      location: "https://evil.example/a.ts:10",
                      scenario: "s",
                      fix: "f",
                    },
                    {
                      severity: "minor",
                      title: "纯文本描述不可点击",
                      location: "multiple files across bridge",
                      scenario: "s",
                      fix: "f",
                    },
                  ],
                },
              },
            }),
          },
          isExpanded: true,
          onToggle: () => {},
          onOpenFile: (ref) => {
            openedRefs.push(ref);
          },
        }),
      );
    });

    const locLinks = container.querySelectorAll('[data-testid="tool-file-link"]');
    assert.equal(
      locLinks.length,
      2,
      "only valid workspace file:line locations should render as clickable buttons",
    );
    await act(async () => {
      locLinks[0]!.click();
      locLinks[1]!.click();
    });
    assert.deepEqual(openedRefs, [
      {
        rawPath: "apps/desktop/renderer/components/ConversationPane.tsx",
        startLine: 2586,
      },
      {
        rawPath: "apps/desktop/renderer/components/ToolCallCards.tsx",
        startLine: 8162,
        endLine: 8175,
      },
    ]);
    assert.ok(
      container.textContent?.includes("https://evil.example/a.ts:10"),
      "invalid location should still degrade cleanly to read-only text",
    );
    assert.ok(
      container.textContent?.includes("multiple files across bridge"),
      "prose location should degrade cleanly to read-only text",
    );

    // 3. Minor #5a: unhydrated SubagentDelegationBlock nestedToolCalls renders Chinese work step, hiding English brief
    await act(async () => {
      root.render(
        React.createElement(SubagentDelegationBlock, {
          tool: {
            id: "tc-sub-unhydrated",
            name: "mcp_metis-agents_agent_spawn",
            toolKind: "mcp",
            mcpServer: "metis-agents",
            mcpTool: "agent_spawn",
            summary: "Spawn scout",
            status: "running",
            durationMs: 0,
            isSubagent: true,
            nestedToolCalls: [
              {
                id: "tc-nested-work-1",
                name: "mcp_metis-work_work_query",
                toolKind: "mcp",
                mcpServer: "metis-work",
                mcpTool: "work_query",
                summary: "Query active work items",
                brief: "Query active work items",
                status: "running",
                durationMs: 0,
                inputPreview: JSON.stringify({ op: "show", workId: "wrk_unhydrated_9" }),
              },
            ],
          },
          matchedSubagent: null,
          isExpanded: true,
          onToggle: () => {},
        }),
      );
    });

    const subText = container.textContent ?? "";
    assert.ok(
      subText.includes("查看事项详情 · wrk_unhydrated_9"),
      `expected Chinese work step in unhydrated SubagentToolCard, got: ${subText}`,
    );
    assert.equal(
      subText.includes("Query active work items"),
      false,
      "unhydrated SubagentToolCard must NOT leak synthetic English toolSummary",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("S4 MetisWorkCard: preserves metis:// URIs with Chinese managed labels and renders v2/research/decision L2 envelopes", async () => {
  // 1. resolveWorkArtifactFilePath preserves valid metis:// virtual URIs intact
  assert.equal(
    resolveWorkArtifactFilePath({
      sourceRef: "metis://work/wrk_abc123/artifact/art_xyz789",
    }),
    "metis://work/wrk_abc123/artifact/art_xyz789",
  );
  assert.equal(
    resolveWorkArtifactFilePath({
      l2Detail: { path: "metis://session/artifacts/plans/s4.md" },
    }),
    "metis://session/artifacts/plans/s4.md",
  );

  // 2. Interactive MetisWorkCard renders natural Chinese managed-artifact action labels and fires onOpenFile
  const { doc, restore } = installMiniDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const openedFiles: string[] = [];

  try {
    await act(async () => {
      root.render(
        React.createElement(
          "div",
          null,
          React.createElement(MetisWorkCard, {
            tool: {
              id: "s4-report-spec-v2",
              name: "work_signal",
              toolKind: "mcp",
              mcpServer: "metis-work",
              mcpTool: "work_signal",
              summary: "report_artifact",
              status: "done",
              durationMs: 12,
              inputPreview: JSON.stringify({ op: "report_artifact", artifactKind: "spec" }),
              outputPreview: JSON.stringify({
                artifact: {
                  id: "art_s4specv2",
                  kind: "spec",
                  title: "S4 虚拟制品仓方案",
                  sourceRef: "metis://work/wrk_s4flow/artifact/art_s4specv2",
                  l2Detail: {
                    envelopeKind: "spec_brief_v2",
                    goal: "零宿主路径泄漏",
                    affectedModules: ["apps/desktop"],
                    keyDecisions: [{ topic: "路由", decision: "metis:// 虚拟寻址" }],
                    slices: [
                      {
                        id: "S4",
                        title: "Desktop 视图",
                        paths: ["apps/desktop/renderer/App.tsx"],
                        intent: "路由拦截",
                      },
                    ],
                  },
                },
              }),
            },
            isExpanded: true,
            onToggle: () => {},
            onOpenFile: (ref) => openedFiles.push(ref.rawPath),
          }),
          React.createElement(MetisWorkCard, {
            tool: {
              id: "s4-report-research",
              name: "work_signal",
              toolKind: "mcp",
              mcpServer: "metis-work",
              mcpTool: "work_signal",
              summary: "report_artifact",
              status: "done",
              durationMs: 8,
              inputPreview: JSON.stringify({ op: "report_artifact", artifactKind: "note" }),
              outputPreview: JSON.stringify({
                artifact: {
                  id: "art_research_1",
                  kind: "digest",
                  title: "架构调研简报",
                  sourceRef: "metis://session/artifacts/research/uri-audit.md",
                  l2Detail: {
                    envelopeKind: "research_brief_v1",
                    question: "是否存在路径泄漏",
                    conclusion: "未发现真实宿主机路径拼接",
                    findings: [
                      {
                        claim: "仅暴露逻辑槽位",
                        source: "packages/protocol/src/work.ts:802",
                        confidence: "high",
                      },
                    ],
                  },
                },
              }),
            },
            isExpanded: true,
            onToggle: () => {},
            onOpenFile: (ref) => openedFiles.push(ref.rawPath),
          }),
          React.createElement(MetisWorkCard, {
            tool: {
              id: "s4-report-decision",
              name: "work_signal",
              toolKind: "mcp",
              mcpServer: "metis-work",
              mcpTool: "work_signal",
              summary: "report_artifact",
              status: "done",
              durationMs: 6,
              inputPreview: JSON.stringify({ op: "report_artifact", artifactKind: "decision" }),
              outputPreview: JSON.stringify({
                artifact: {
                  id: "art_decision_1",
                  kind: "decision",
                  title: "ADR 沉淀策略",
                  l2Detail: {
                    envelopeKind: "decision_brief_v1",
                    context: "避免污染用户仓",
                    decision: "仅通过用户显式点击沉淀至 docs/",
                    consequences: ["零 .metis/plans 残留"],
                    alternatives: [
                      { option: "自动落盘", reasonRejected: "产生脏工作树" },
                    ],
                  },
                },
              }),
            },
            isExpanded: true,
            onToggle: () => {},
            onOpenFile: (ref) => openedFiles.push(ref.rawPath),
          }),
        ),
      );
    });

    const text = container.textContent ?? "";
    assert.ok(text.includes("查看托管方案"));
    assert.ok(text.includes("查看托管产物"));
    assert.ok(text.includes("切片 1 组"));
    assert.ok(text.includes("调研简报"));
    assert.ok(text.includes("未发现真实宿主机路径拼接"));
    assert.ok(text.includes("决策记录"));
    assert.ok(text.includes("仅通过用户显式点击沉淀至 docs/"));

    const links = Array.from(
      container.querySelectorAll('[data-testid="tool-file-link"]'),
    ) as HTMLButtonElement[];
    assert.equal(links.length, 2);
    await act(async () => {
      links[0]!.click();
      links[1]!.click();
    });
    assert.deepEqual(openedFiles, [
      "metis://work/wrk_s4flow/artifact/art_s4specv2",
      "metis://session/artifacts/research/uri-audit.md",
    ]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Plan Review 6-step WorkStageBar, default-checked Git Worktree isolation, and review artifact session jump", async () => {
  assert.deepEqual(WORK_MAINLINE_STAGES, [
    "shaping",
    "plan_review",
    "ready",
    "active",
    "review",
    "done",
  ]);
  assert.equal(resolveDefaultIsolateChecked(makeWork(), true), true);
  assert.equal(
    resolveDefaultIsolateChecked(
      makeWork({ traits: { preferredIsolation: "in_place" } }),
      true,
    ),
    false,
  );
  assert.equal(resolveDefaultIsolateChecked(makeWork(), false), false);

  // resolvePrimaryTopLevelSession must NEVER let a reviewer session hijack primary session
  const plannerSess = makeSession({ id: "ses_plan_pri", roleId: "planner" });
  const runningReviewer = makeSession({
    id: "ses_rev_pri",
    roleId: "reviewer",
    status: "running",
  });
  const primary = resolvePrimaryTopLevelSession({
    boundSessions: [runningReviewer, plannerSess],
    allSessions: [runningReviewer, plannerSess],
    preferredSessionId: runningReviewer.id,
  });
  assert.equal(primary?.id, plannerSess.id);

  const { doc, restore } = installMiniDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  const approvals: Array<{ isolation?: string }> = [];
  const openedSessions: string[] = [];

  const planWork = makeWork({
    status: "plan_review",
    liveExecution: {
      state: "awaiting_human",
      stage: "plan_review",
      updatedAt: "2026-12-28T00:06:00.000Z",
    },
  });
  const specReviewArt = {
    id: "art_spec_rev_1",
    workId: planWork.id,
    kind: "review" as const,
    title: "规格盲审报告",
    contentHash: "hash_spec_1",
    l1Summary: "规格通过",
    l2Detail: {
      envelopeKind: "review_brief_v1",
      reviewPhase: "plan_review",
      verdict: "approved",
      summary: "规格完整无硬伤",
      findings: [],
      reviewerSessionId: "ses_rev_spec_99",
    },
    stage: "plan_review" as const,
    originRoleId: "reviewer",
    freshness: "fresh" as const,
    createdAt: "2026-12-28T00:05:00.000Z",
  };
  const deliveryReviewArt = {
    id: "art_deliv_rev_1",
    workId: planWork.id,
    kind: "review" as const,
    title: "交付代码审查",
    contentHash: "hash_deliv_1",
    l1Summary: "代码通过",
    l2Detail: {
      envelopeKind: "review_brief_v1",
      reviewPhase: "delivery_review",
      verdict: "approved",
      summary: "代码通过",
      findings: [],
      reviewerSessionId: "ses_rev_deliv_99",
    },
    stage: "review" as const,
    originRoleId: "reviewer",
    freshness: "fresh" as const,
    createdAt: "2026-12-28T00:06:00.000Z",
  };

  const baseSnap = buildFixtureSnapshot("normal");
  const snap = {
    ...baseSnap,
    sessions: [
      ...baseSnap.sessions,
      makeSession({
        id: "ses_rev_spec_99",
        roleId: "reviewer",
        title: "[审查] 规格盲审报告",
        status: "idle",
      }),
    ],
  };
  const bridge = createMockBridge("normal");

  try {
    // 0. Live DOM check for plan_review auditing state & 6-step rail
    await act(async () => {
      root.render(
        React.createElement(WorkStageBar, {
          work: makeWork({
            status: "plan_review",
            liveExecution: {
              state: "auditing",
              stage: "plan_review",
              sessionId: runningReviewer.id,
              updatedAt: "2026-12-28T00:05:00.000Z",
            },
          }),
          variant: "page",
          supportsIsolatedCheckout: true,
        }),
      );
      await Promise.resolve();
    });
    const auditingText = container.getAllText();
    assert.ok(auditingText.includes("评审"));
    assert.ok(auditingText.includes("盲审规格"));

    // 1. Clicking approve on plan_review defaults to isolated worktree on Git repo
    await act(async () => {
      root.render(
        React.createElement(WorkStageBar, {
          work: planWork,
          variant: "page",
          supportsIsolatedCheckout: true,
          onApprove: (opts) => {
            approvals.push({ isolation: opts?.isolation });
          },
        }),
      );
      await Promise.resolve();
    });
    const approveBtn = container.querySelector(
      '[data-testid="work-stage-bar-approve-plan-page"]',
    );
    assert.ok(approveBtn, "expected approve CTA in plan_review awaiting_human");
    await act(async () => {
      approveBtn!.click();
    });
    assert.deepEqual(approvals, [{ isolation: "isolated" }]);

    // 2. WorkStageArtifactsSection isolates plan_review vs review accordions and opens reviewer session
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
          React.createElement(WorkStageArtifactsSection, {
            nodeId: "local",
            work: planWork,
            card: makeCard(planWork),
            artifacts: [specReviewArt, deliveryReviewArt],
            onSelectSession: (sid) => openedSessions.push(sid),
          }),
        ),
      );
      await Promise.resolve();
    });

    assert.ok(
      container.querySelector('[data-testid="work-artifact-stage-group-plan_review"]'),
      "plan_review artifacts must appear in their own stage accordion",
    );
    assert.ok(
      container.querySelector('[data-testid="work-artifact-stage-group-review"]'),
      "delivery review artifacts must appear in separate review stage accordion",
    );
    const openReviewBtn = container.querySelector(
      '[data-testid="review-artifact-open-session"]',
    );
    assert.ok(openReviewBtn, "expected 查看审查过程 → button on review artifact card");
    await act(async () => {
      openReviewBtn!.click();
    });
    assert.deepEqual(openedSessions, ["ses_rev_spec_99"]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Review regressions: WorkLedgerView open_session never approves, WorkItemHomeView unmounted plan_review picker defaults Git to isolated, and WorkStageDrawer submit_review transitions to plan_review", async () => {
  const { doc, restore } = installMiniDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  try {
    // 1. WorkStageDrawer on unstarted shaping work: clicking「提交方案评审」transitions to plan_review, NEVER dispatches orchestrator
    const shapingWork = makeWork({
      id: "wrk_drawer_shaping_guard" as WorkId,
      status: "shaping",
      livingSpec: "## Spec\nReady for plan review.",
    });
    const drawerQuickActions: Array<{ action: string; toStatus?: string }> = [];
    const drawerDispatches: Array<{ roleId?: string }> = [];
    const snapBase = buildFixtureSnapshot("normal");
    const bridgeBase = createMockBridge("normal");
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: bridgeBase, snapshot: snapBase, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkStageDrawer, {
              nodeId: "local",
              work: shapingWork,
              card: makeCard(shapingWork),
              allWorks: [shapingWork],
              hostWorkspaces: [
                { id: "ws_1", project: "metis", cwd: "/repo/metis", isGitRepo: true },
              ],
              boundSessions: [],
              allSessions: [],
              effectiveCwd: "/repo/metis",
              onSelectSession: () => {},
              onQuickAction: async (req) => {
                drawerQuickActions.push({
                  action: req.action,
                  toStatus: "toStatus" in req ? req.toStatus : undefined,
                });
              },
              onDispatchWork: async (_w, _cwd, opts) => {
                drawerDispatches.push({ roleId: opts?.roleId });
              },
              onRequestFriction: () => {},
              onMountWorkspace: async () => {},
              onInheritHeritage: async () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
    });

    const submitPlanBtn = container.querySelector(
      '[data-testid="work-stage-action-submit-review"]',
    );
    assert.ok(submitPlanBtn, "expected「提交方案评审」button in WorkStageDrawer for shaping work");
    await act(async () => {
      submitPlanBtn!.click();
    });
    assert.deepEqual(
      drawerDispatches,
      [],
      "clicking「提交方案评审」must NEVER dispatch orchestrator directly",
    );
    assert.deepEqual(drawerQuickActions, [
      { action: "transition", toStatus: "plan_review" },
    ]);

    // 2. WorkItemHomeView unmounted plan_review work: approving & choosing a Git repo MUST send isolation='isolated' (NEVER 'in_place')
    const unmountedPlanWork = makeWork({
      id: "wrk_home_unmounted_plan" as WorkId,
      status: "plan_review",
      workspaceMountId: null,
      liveExecution: {
        state: "awaiting_human",
        stage: "plan_review",
        updatedAt: "2026-12-28T00:08:00.000Z",
      },
    });
    const homeActions: Array<{
      action: string;
      isolation?: string;
      cwd?: string;
    }> = [];
    const homeBridge = {
      ...bridgeBase,
      getWorkItem: async () => ({
        ok: true as const,
        work: unmountedPlanWork,
        card: makeCard(unmountedPlanWork),
        runs: [],
        artifacts: [],
        edges: [],
        leases: [],
        mount: null,
        sessionIds: [],
        events: [],
        pendingInteractions: [],
      }),
      performWorkAction: async (_hostId: string, req: { action: string; isolation?: string; cwd?: string }) => {
        homeActions.push({
          action: req.action,
          isolation: req.isolation,
          cwd: req.cwd,
        });
        return {
          ok: true as const,
          result: {
            work: { ...unmountedPlanWork, status: "ready" as const },
            card: makeCard({ ...unmountedPlanWork, status: "ready" as const }),
            unlockedWorks: [],
            eventSeq: 1,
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
            { value: { bridge: homeBridge, snapshot: snapBase, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkItemHomeView, {
              nodeId: "local",
              workId: unmountedPlanWork.id,
              bridgeData: null,
              allWorks: [unmountedPlanWork],
              sessions: [],
              hostWorkspaces: [
                { id: "ws_git", project: "metis-git", cwd: "/repo/metis", isGitRepo: true },
                { id: "ws_dir", project: "plain-dir", cwd: "/tmp/plain", isGitRepo: false },
              ],
              installedPacks: [],
              rolesCatalog: [],
              onBack: () => {},
              onSelectWork: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const stageApproveBtn = container.querySelector(
      '[data-testid="work-stage-bar-approve-plan-page"]',
    );
    assert.ok(stageApproveBtn, "expected approve CTA on unmounted plan_review WorkItemHomeView");
    await act(async () => {
      stageApproveBtn!.click();
      await Promise.resolve();
    });
    const gitWsBtn = container.querySelector('[data-testid="work-home-handoff-ws-ws_git"]');
    assert.ok(gitWsBtn, "expected workspace picker to open for unmounted plan_review approval");
    await act(async () => {
      gitWsBtn!.click();
      await Promise.resolve();
    });
    assert.deepEqual(homeActions, [
      { action: "approve", isolation: "isolated", cwd: "/repo/metis" },
    ]);

    // Re-open picker and choose non-Git folder -> isolation must be omitted (never forced)
    await act(async () => {
      stageApproveBtn!.click();
      await Promise.resolve();
    });
    const dirWsBtn = container.querySelector('[data-testid="work-home-handoff-ws-ws_dir"]');
    assert.ok(dirWsBtn, "expected plain folder option in workspace picker");
    await act(async () => {
      dirWsBtn!.click();
      await Promise.resolve();
    });
    assert.deepEqual(homeActions[1], {
      action: "approve",
      isolation: undefined,
      cwd: "/tmp/plain",
    });

    // 3. WorkLedgerView pending spec_clarify card: clicking「进入规划对齐」(open_session) MUST select planner session and NEVER call approve!
    const clarifyWork = makeWork({
      id: "wrk_clarify_open_session" as WorkId,
      status: "shaping",
      title: "需要对齐取舍的事项",
      liveExecution: {
        state: "needs_input",
        stage: "shaping",
        sessionId: "ses_planner_clarify",
        summary: "存在产品取舍分歧",
        updatedAt: "2026-12-28T00:09:00.000Z",
      },
    });
    const ledgerPerformedActions: Array<{ workId: string; action: string }> = [];
    const ledgerOpenedSessions: Array<{ sid: string; hostId?: string }> = [];
    const clarifyHostId = snapBase.hosts[0]!.id;
    const clarifyPendingItem = {
      id: `work:spec_clarify:${clarifyWork.id}`,
      kind: "work_review" as const,
      source: {
        workId: clarifyWork.id,
        workTitle: clarifyWork.title,
        sessionId: "ses_planner_clarify",
        sessionTitle: "规划会话",
      },
      blocking: false,
      prompt: `规格分歧待确认：「${clarifyWork.title}」`,
      impact: "请与规划师对齐需求取舍后重新提交方案评审",
      payload: { kind: "review" as const, card: makeCard(clarifyWork) },
      actions: [{ id: "open_session", label: "进入规划对齐", style: "primary" as const }],
      createdAt: "2026-12-28T00:09:00.000Z",
    };
    const baseNodeBridge = snapBase.workByNode![clarifyHostId]!.bridge!;
    const clarifyBridgeData = {
      ...baseNodeBridge,
      connectedClusters: [],
      standaloneWorks: [],
      pendingInteractions: [clarifyPendingItem],
      sessionBindings: { ses_planner_clarify: clarifyWork.id },
      cards: { [clarifyWork.id]: makeCard(clarifyWork) },
    };
    const clarifySnap = {
      ...snapBase,
      workByNode: {
        ...(snapBase.workByNode ?? {}),
        [clarifyHostId]: {
          ...(snapBase.workByNode?.[clarifyHostId] ?? {
            supported: true,
            loading: false,
            error: null,
            bridge: null,
            digest: null,
          }),
          supported: true,
          loading: false,
          error: null,
          works: [],
          bridge: clarifyBridgeData,
        },
      },
    };
    const clarifyBridge = {
      ...bridgeBase,
      loadWorkBridge: async () => ({
        ok: true as const,
        supported: true as const,
        bridge: clarifyBridgeData,
      }),
      loadWorkDigest: async () => ({
        ok: true as const,
        supported: true as const,
        digest: snapBase.workByNode![clarifyHostId]!.digest,
      }),
      getWorkStream: async () => ({
        ok: true as const,
        supported: false as const,
      }),
      performWorkAction: async (_hostId: string, req: { workId: string; action: string }) => {
        ledgerPerformedActions.push({ workId: req.workId, action: req.action });
        return { ok: true as const };
      },
    };
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge: clarifyBridge, snapshot: clarifySnap, theme: "dark", setTheme: () => {} } },
            React.createElement(WorkLedgerView, {
              snapshot: clarifySnap,
              selectedWorkId: null,
              onSelectWorkId: () => {},
              onSelectSession: (sid, hostId) => {
                ledgerOpenedSessions.push({ sid, hostId });
              },
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const openSessionBtn = container
      .querySelectorAll("button")
      .find((b) => b.getAllText().includes("进入规划对齐"));
    assert.ok(openSessionBtn, "expected「进入规划对齐」button on spec_clarify pending card");
    await act(async () => {
      openSessionBtn!.click();
      await Promise.resolve();
    });
    assert.deepEqual(
      ledgerPerformedActions,
      [],
      "clicking「进入规划对齐」(open_session) must NEVER invoke performWorkAction(approve)",
    );
    assert.deepEqual(ledgerOpenedSessions, [
      { sid: "ses_planner_clarify", hostId: clarifyHostId },
    ]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Round 3 regression: WorkItemHomeView work-home-dispatch-btn and unmounted handoffCwdPicker preserve D3 default Git Worktree isolation", async () => {
  const { doc, restore } = installMiniDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  try {
    const snapBase = buildFixtureSnapshot("normal");
    const bridgeBase = createMockBridge("normal");
    const dispatched: Array<{
      workId: string;
      roleId?: string;
      isolation?: string;
      createWorktree?: boolean;
      cwd?: string;
    }> = [];

    const mountedGitReadyWork = makeWork({
      id: "wrk_home_git_ready_iso" as WorkId,
      status: "ready",
      workspaceMountId: "mnt_git_ready",
      traits: { preferredIsolation: "isolated" },
    });
    const gitMount = {
      id: "mnt_git_ready",
      projectKey: "metis",
      driver: "git" as const,
      rootPath: "/repo/metis",
      defaultBranch: "main",
      createdAt: "2026-12-28T00:00:00.000Z",
    };

    const makeHomeBridge = (w: WorkRecordDto, mount: typeof gitMount | null) => ({
      ...bridgeBase,
      getWorkItem: async () => ({
        ok: true as const,
        work: w,
        card: makeCard(w),
        runs: [],
        artifacts: [],
        edges: [],
        leases: [],
        mount,
        sessionIds: [],
        events: [],
        pendingInteractions: [],
      }),
      dispatchWork: async (
        _hostId: string,
        req: {
          workId: string;
          roleId?: string;
          isolation?: string;
          createWorktree?: boolean;
          cwd?: string;
        },
      ) => {
        dispatched.push({
          workId: req.workId,
          roleId: req.roleId,
          isolation: req.isolation,
          createWorktree: req.createWorktree,
          cwd: req.cwd,
        });
        return { ok: true as const, data: { sessionId: "ses_dispatched_iso" } };
      },
    });

    // 1. Mounted Git ready work clicking header work-home-dispatch-btn -> MUST send isolation='isolated', createWorktree=true
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            {
              value: {
                bridge: makeHomeBridge(mountedGitReadyWork, gitMount),
                snapshot: snapBase,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(WorkItemHomeView, {
              nodeId: "local",
              workId: mountedGitReadyWork.id,
              bridgeData: null,
              allWorks: [mountedGitReadyWork],
              sessions: [],
              hostWorkspaces: [
                { id: "ws_git", project: "metis", cwd: "/repo/metis", isGitRepo: true },
                { id: "ws_dir", project: "plain-dir", cwd: "/tmp/plain", isGitRepo: false },
              ],
              installedPacks: [],
              rolesCatalog: [],
              onBack: () => {},
              onSelectWork: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const headerDispatchBtn = container.querySelector(
      '[data-testid="work-home-dispatch-btn"]',
    );
    assert.ok(headerDispatchBtn, "expected work-home-dispatch-btn on mounted ready WorkItemHomeView");
    await act(async () => {
      headerDispatchBtn!.click();
      await Promise.resolve();
    });
    assert.deepEqual(dispatched[0], {
      workId: mountedGitReadyWork.id,
      roleId: "orchestrator",
      isolation: "isolated",
      createWorktree: true,
      cwd: "/repo/metis",
    });

    // 2. Unmounted ready work clicking WorkStageBar dispatch -> handoffCwdPicker -> Git repo MUST send isolated, plain folder MUST send in_place
    const unmountedReadyWork = makeWork({
      id: "wrk_home_unmounted_ready_iso" as WorkId,
      status: "ready",
      projectKey: null,
      workspaceMountId: null,
    });
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            {
              value: {
                bridge: makeHomeBridge(unmountedReadyWork, null),
                snapshot: snapBase,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(WorkItemHomeView, {
              key: unmountedReadyWork.id,
              nodeId: "local",
              workId: unmountedReadyWork.id,
              bridgeData: null,
              allWorks: [unmountedReadyWork],
              sessions: [],
              hostWorkspaces: [
                { id: "ws_git", project: "metis", cwd: "/repo/metis", isGitRepo: true },
                { id: "ws_dir", project: "plain-dir", cwd: "/tmp/plain", isGitRepo: false },
              ],
              installedPacks: [],
              rolesCatalog: [],
              onBack: () => {},
              onSelectWork: () => {},
            }),
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const stageDispatchBtn = container.querySelector(
      '[data-testid="work-stage-bar-dispatch-page"]',
    );
    assert.ok(stageDispatchBtn, "expected WorkStageBar dispatch CTA on unmounted ready work");
    await act(async () => {
      stageDispatchBtn!.click();
      await Promise.resolve();
    });
    const pickGitBtn = container.querySelector('[data-testid="work-home-handoff-ws-ws_git"]');
    assert.ok(pickGitBtn, "expected handoffCwdPicker Git workspace button");
    await act(async () => {
      pickGitBtn!.click();
      await Promise.resolve();
    });
    assert.deepEqual(dispatched[1], {
      workId: unmountedReadyWork.id,
      roleId: "orchestrator",
      isolation: "isolated",
      createWorktree: true,
      cwd: "/repo/metis",
    });

    // Re-open picker and select plain folder -> degrades cleanly to in_place
    await act(async () => {
      stageDispatchBtn!.click();
      await Promise.resolve();
    });
    const pickDirBtn = container.querySelector('[data-testid="work-home-handoff-ws-ws_dir"]');
    assert.ok(pickDirBtn, "expected handoffCwdPicker plain folder button");
    await act(async () => {
      pickDirBtn!.click();
      await Promise.resolve();
    });
    assert.deepEqual(dispatched[2], {
      workId: unmountedReadyWork.id,
      roleId: "orchestrator",
      isolation: "in_place",
      createWorktree: false,
      cwd: "/tmp/plain",
    });
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});

test("Round 4 regression: WorkLedgerView quick dispatch respects D3 default Git Worktree isolation and MicroStageRail highlights blocked at 6-step stageIdx", async () => {
  const { doc, restore } = installMiniDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  try {
    const snapBase = buildFixtureSnapshot("normal");
    const bridgeBase = createMockBridge("normal");
    const hostId = snapBase.hosts[0]!.id;
    const baseNodeBridge = snapBase.workByNode![hostId]!.bridge!;

    const gitMount = {
      id: "mnt_ledger_git",
      projectKey: "metis",
      driver: "git" as const,
      rootPath: "/repo/metis",
      defaultBranch: "main",
      createdAt: "2026-12-28T00:00:00.000Z",
    };
    const defaultIsoReady = makeWork({
      id: "wrk_ledger_ready_default_iso" as WorkId,
      title: "默认隔离就绪事项",
      status: "ready",
      workspaceMountId: gitMount.id,
      traits: { preferredIsolation: "isolated" },
    });
    const optedOutReady = makeWork({
      id: "wrk_ledger_ready_in_place" as WorkId,
      title: "显式原地就绪事项",
      status: "ready",
      workspaceMountId: gitMount.id,
      traits: { preferredIsolation: "in_place" },
    });
    const blockedWork = makeWork({
      id: "wrk_ledger_blocked_rail" as WorkId,
      title: "阻塞态六步进度点核对",
      status: "blocked",
      workspaceMountId: gitMount.id,
    });

    const templateNode =
      baseNodeBridge.standaloneWorks[0] ??
      baseNodeBridge.connectedClusters[0]?.nodes[0];
    const toBridgeNode = (w: WorkRecordDto) => ({
      ...(templateNode ?? {
        activeSubagents: [],
        pendingInteractions: [],
        leases: [],
        sessionIds: [],
        downstreamCount: 0,
        upstreamCount: 0,
      }),
      work: w,
      card: makeCard(w),
      mount: gitMount,
      sessionIds: [],
      activeSubagents: [],
      pendingCount: 0,
      blockingPendingCount: 0,
      downstreamCount: 0,
      upstreamCount: 0,
      hasActiveRun: false,
      leases: [],
    });

    const ledgerBridgeData = {
      ...baseNodeBridge,
      connectedClusters: [],
      standaloneWorks: [
        toBridgeNode(defaultIsoReady),
        toBridgeNode(optedOutReady),
        toBridgeNode(blockedWork),
      ],
      pendingInteractions: [],
      sessionBindings: {},
      cards: {
        [defaultIsoReady.id]: makeCard(defaultIsoReady),
        [optedOutReady.id]: makeCard(optedOutReady),
        [blockedWork.id]: makeCard(blockedWork),
      },
    };
    const ledgerSnap = {
      ...snapBase,
      hosts: snapBase.hosts.map((h, i) =>
        i === 0
          ? {
              ...h,
              workspaceEntries: [
                { id: "ws_git", project: "metis", cwd: "/repo/metis", isGitRepo: true },
              ],
            }
          : h,
      ),
      workByNode: {
        ...(snapBase.workByNode ?? {}),
        [hostId]: {
          ...(snapBase.workByNode?.[hostId] ?? {
            supported: true,
            loading: false,
            error: null,
            bridge: null,
            digest: null,
          }),
          supported: true,
          loading: false,
          error: null,
          works: [defaultIsoReady, optedOutReady, blockedWork],
          bridge: ledgerBridgeData,
        },
      },
    };

    const dispatched: Array<{
      workId: string;
      roleId?: string;
      isolation?: string;
      createWorktree?: boolean;
      cwd?: string;
    }> = [];
    const ledgerBridge = {
      ...bridgeBase,
      loadWorkBridge: async () => ({
        ok: true as const,
        supported: true as const,
        bridge: ledgerBridgeData,
      }),
      loadWorkDigest: async () => ({
        ok: true as const,
        supported: true as const,
        digest: snapBase.workByNode![hostId]!.digest,
      }),
      getWorkStream: async () => ({
        ok: true as const,
        supported: false as const,
      }),
      dispatchWork: async (
        _nodeId: string,
        req: {
          workId: string;
          roleId?: string;
          isolation?: string;
          createWorktree?: boolean;
          cwd?: string;
        },
      ) => {
        dispatched.push({
          workId: req.workId,
          roleId: req.roleId,
          isolation: req.isolation,
          createWorktree: req.createWorktree,
          cwd: req.cwd,
        });
        return { ok: true as const, data: { sessionId: `ses_${req.workId}` } };
      },
    };

    // Render WorkLedgerView WITHOUT onDispatchWork (mirroring App.tsx:3301-3340)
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
      await Promise.resolve();
    });

    // 1. Default isolated ready work clicking ledger-quick-dispatch -> MUST send isolated + createWorktree:true
    const isoDispatchBtn = container.querySelector(
      `[data-testid="ledger-quick-dispatch-${defaultIsoReady.id}"]`,
    );
    assert.ok(isoDispatchBtn, "expected quick dispatch button for ready Git work");
    await act(async () => {
      isoDispatchBtn!.click();
      await Promise.resolve();
    });
    assert.deepEqual(dispatched[0], {
      workId: defaultIsoReady.id,
      roleId: "orchestrator",
      isolation: "isolated",
      createWorktree: true,
      cwd: "/repo/metis",
    });

    // 2. Opted-out preferredIsolation='in_place' ready work -> MUST respect in_place + createWorktree:false
    const inPlaceDispatchBtn = container.querySelector(
      `[data-testid="ledger-quick-dispatch-${optedOutReady.id}"]`,
    );
    assert.ok(inPlaceDispatchBtn, "expected quick dispatch button for opted-out in_place work");
    await act(async () => {
      inPlaceDispatchBtn!.click();
      await Promise.resolve();
    });
    assert.deepEqual(dispatched[1], {
      workId: optedOutReady.id,
      roleId: "orchestrator",
      isolation: "in_place",
      createWorktree: false,
      cwd: "/repo/metis",
    });

    // 3. MicroStageRail for blocked work in 6-step mainline: idx 2 (ready) must be is-done, idx 3 (active/blocked) must be is-blocked!
    const blockedRow = container.querySelector(
      `[data-testid="ledger-list-row-${blockedWork.id}"]`,
    );
    assert.ok(blockedRow, "expected list row for blocked work");
    const railDots = blockedRow!.querySelectorAll(".ledger-micro-dot");
    assert.equal(railDots.length, 6, "MicroStageRail must render 6 mainline dots");
    assert.ok(
      railDots[2]!.getAttribute("class")?.includes("is-done"),
      `index 2 (ready) dot must be is-done, got: ${railDots[2]!.getAttribute("class")}`,
    );
    assert.equal(
      railDots[2]!.getAttribute("class")?.includes("is-blocked"),
      false,
      "index 2 (ready) dot must NOT be highlighted as is-blocked",
    );
    assert.ok(
      railDots[3]!.getAttribute("class")?.includes("is-blocked"),
      `index 3 (active/blocked) dot must be is-blocked, got: ${railDots[3]!.getAttribute("class")}`,
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    restore();
  }
});
