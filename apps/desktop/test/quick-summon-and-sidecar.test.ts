import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import React, { act } from 'react'
import ts from 'typescript'
import type {
  DesktopSnapshot,
  FastSlotsRequest,
  HostNode,
  RendererBridge,
  SidecarAskRequest,
  SidecarCancelRequest,
  SidecarEventDto,
  SidecarEventsQuery,
  SidecarMessageDto,
  SidecarPromoteRequest,
  SidecarThreadDto,
  WorkActionRequest,
  WorkCreateRequest,
  WorkDispatchRequest,
  WorkId,
  WorkRecordDto,
} from '../renderer/bridge/types.ts'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith('.css') &&
      context.parentURL?.includes('/renderer/')
    ) {
      return {
        url: 'data:text/javascript,export default {};',
        shortCircuit: true,
      }
    }
    if (
      specifier.startsWith('@xterm/') &&
      context.parentURL?.includes('/renderer/')
    ) {
      return {
        url: 'data:text/javascript,export class Terminal {}; export class FitAddon {}; export class SearchAddon {}; export class Unicode11Addon {}; export class WebLinksAddon {}; export class WebglAddon {};',
        shortCircuit: true,
      }
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL?.includes('/renderer/')
    ) {
      for (const ext of ['.ts', '.tsx']) {
        const candidate = new URL(`${specifier}${ext}`, context.parentURL)
        if (existsSync(fileURLToPath(candidate))) {
          return {
            url: pathToFileURL(fileURLToPath(candidate)).href,
            shortCircuit: true,
          }
        }
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && url.endsWith('.tsx')) {
      const filePath = fileURLToPath(url)
      const source = readFileSync(filePath, 'utf8')
      const compiled = ts.transpileModule(source, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      })
      return {
        format: 'module',
        source: compiled.outputText,
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

const BANNED_JARGON: readonly string[] = [
  '塑形',
  '就绪前沿',
  '堆肥',
  '背压',
  '穿透',
  'L1',
  'L2',
  'L3',
  'CAS',
  'FSRS',
  'MetaWork',
  '聚簇',
  '双环',
  '自演化',
  '玻璃箱',
  '只读问答',
  'work_mutate',
  '意图性摩擦',
  '宽容',
  '衰减潮汐',
  '今日焦点',
  '随手聊',
  '制品',
  '锚点',
  '遗产',
  'Jarvis',
  '贾维斯',
  '管家',
  '工作幕僚',
]

function findBannedJargon(text: string): string[] {
  return BANNED_JARGON.filter((term) => {
    if (/^[A-Za-z0-9_]+$/.test(term)) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(text)
    }
    return text.includes(term)
  })
}

// ---------------------------------------------------------------------------
// Minimal deterministic in-process DOM harness for react-dom/client in Node.
// ---------------------------------------------------------------------------

interface ListenerRecord {
  fn: (event: MiniEvent) => void
  capture: boolean
}

class MiniEvent {
  readonly type: string
  readonly bubbles: boolean
  readonly cancelable: boolean
  readonly relatedTarget?: MiniEventTarget | null
  defaultPrevented = false
  cancelBubble = false
  target: MiniEventTarget | null = null
  currentTarget: MiniEventTarget | null = null
  eventPhase = 0
  timeStamp = Date.now()
  isTrusted = true

  constructor(
    type: string,
    init: {
      bubbles?: boolean
      cancelable?: boolean
      relatedTarget?: MiniEventTarget | null
    } = {},
  ) {
    this.type = type
    this.bubbles = Boolean(init.bubbles)
    this.cancelable = Boolean(init.cancelable)
    if ('relatedTarget' in init) {
      this.relatedTarget = init.relatedTarget
    }
  }

  preventDefault(): void {
    if (this.cancelable) this.defaultPrevented = true
  }

  stopPropagation(): void {
    this.cancelBubble = true
  }

  stopImmediatePropagation(): void {
    this.cancelBubble = true
  }
}

class MiniKeyboardEvent extends MiniEvent {
  readonly key: string
  readonly code: string
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly shiftKey: boolean
  readonly altKey: boolean
  readonly isComposing: boolean
  readonly keyCode: number
  readonly repeat: boolean

  constructor(
    type: string,
    init: {
      bubbles?: boolean
      cancelable?: boolean
      key?: string
      code?: string
      metaKey?: boolean
      ctrlKey?: boolean
      shiftKey?: boolean
      altKey?: boolean
      isComposing?: boolean
      keyCode?: number
      repeat?: boolean
    } = {},
  ) {
    super(type, {
      bubbles: init.bubbles ?? true,
      cancelable: init.cancelable ?? true,
    })
    this.key = init.key ?? ''
    this.code = init.code ?? ''
    this.metaKey = Boolean(init.metaKey)
    this.ctrlKey = Boolean(init.ctrlKey)
    this.shiftKey = Boolean(init.shiftKey)
    this.altKey = Boolean(init.altKey)
    this.isComposing = Boolean(init.isComposing)
    this.keyCode = init.keyCode ?? 0
    this.repeat = Boolean(init.repeat)
  }
}

class MiniEventTarget {
  private readonly listeners = new Map<string, ListenerRecord[]>()

  addEventListener(
    type: string,
    fn: ((event: MiniEvent) => void) | null,
    options?: boolean | { capture?: boolean },
  ): void {
    if (!fn) return
    const capture =
      typeof options === 'boolean' ? options : Boolean(options?.capture)
    const list = this.listeners.get(type) ?? []
    if (list.some((r) => r.fn === fn && r.capture === capture)) return
    list.push({ fn, capture })
    this.listeners.set(type, list)
  }

  removeEventListener(
    type: string,
    fn: ((event: MiniEvent) => void) | null,
    options?: boolean | { capture?: boolean },
  ): void {
    if (!fn) return
    const capture =
      typeof options === 'boolean' ? options : Boolean(options?.capture)
    const list = this.listeners.get(type)
    if (!list) return
    const next = list.filter((r) => !(r.fn === fn && r.capture === capture))
    if (next.length === 0) this.listeners.delete(type)
    else this.listeners.set(type, next)
  }

  protected invokeListeners(event: MiniEvent, capture: boolean): void {
    const list = this.listeners.get(event.type)
    if (!list) return
    for (const rec of [...list]) {
      if (rec.capture !== capture) continue
      event.currentTarget = this
      rec.fn.call(this, event)
    }
  }

  protected getEventParent(): MiniEventTarget | null {
    return null
  }

  dispatchEvent(event: MiniEvent): boolean {
    event.target = this
    const path: MiniEventTarget[] = []
    let cur: MiniEventTarget | null = this
    while (cur) {
      path.push(cur)
      cur = cur.getEventParent()
    }
    event.eventPhase = 1
    for (let i = path.length - 1; i >= 0; i -= 1) {
      if (event.cancelBubble) break
      const node = path[i]!
      if (node === this) event.eventPhase = 2
      node.invokeListeners(event, true)
    }
    if (!event.cancelBubble) {
      event.eventPhase = 2
      this.invokeListeners(event, false)
    }
    if (event.bubbles) {
      event.eventPhase = 3
      for (let i = 1; i < path.length; i += 1) {
        if (event.cancelBubble) break
        path[i]!.invokeListeners(event, false)
      }
    }
    event.currentTarget = null
    event.eventPhase = 0
    return !event.defaultPrevented
  }
}

class MiniStyle {
  private readonly props = new Map<string, string>()

  setProperty(name: string, value: string): void {
    this.props.set(name, String(value))
  }

  getPropertyValue(name: string): string {
    return this.props.get(name) ?? ''
  }

  removeProperty(name: string): string {
    const prev = this.props.get(name) ?? ''
    this.props.delete(name)
    return prev
  }
}

class MiniNode extends MiniEventTarget {
  readonly nodeType: number
  readonly nodeName: string
  ownerDocument: MiniDocument | null
  parentNode: MiniNode | null = null
  readonly childNodes: MiniNode[] = []
  private _nodeValue: string | null = null

  constructor(
    nodeType: number,
    nodeName: string,
    ownerDocument: MiniDocument | null,
  ) {
    super()
    this.nodeType = nodeType
    this.nodeName = nodeName
    this.ownerDocument = ownerDocument
  }

  protected override getEventParent(): MiniEventTarget | null {
    return this.parentNode
  }

  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null
  }

  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null
  }

  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null
    const idx = this.parentNode.childNodes.indexOf(this)
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null
  }

  get nodeValue(): string | null {
    return this._nodeValue
  }

  set nodeValue(v: string | null) {
    this._nodeValue = v
  }

  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._nodeValue ?? ''
    return this.childNodes.map((c) => c.textContent).join('')
  }

  set textContent(v: string) {
    while (this.childNodes.length > 0) {
      this.removeChild(this.childNodes[0]!)
    }
    if (v) {
      this.appendChild(this.ownerDocument!.createTextNode(v))
    }
  }

  appendChild<T extends MiniNode>(child: T): T {
    if (child.nodeType === 11) {
      for (const sub of [...child.childNodes]) {
        this.appendChild(sub)
      }
      return child
    }
    if (child.parentNode) child.parentNode.removeChild(child)
    child.parentNode = this
    child.ownerDocument =
      this.nodeType === 9
        ? (this as unknown as MiniDocument)
        : this.ownerDocument
    this.childNodes.push(child)
    return child
  }

  insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
    if (!ref) return this.appendChild(child)
    if (child.nodeType === 11) {
      for (const sub of [...child.childNodes]) {
        this.insertBefore(sub, ref)
      }
      return child
    }
    if (child.parentNode) child.parentNode.removeChild(child)
    const idx = this.childNodes.indexOf(ref)
    child.parentNode = this
    child.ownerDocument =
      this.nodeType === 9
        ? (this as unknown as MiniDocument)
        : this.ownerDocument
    if (idx < 0) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }

  removeChild<T extends MiniNode>(child: T): T {
    const idx = this.childNodes.indexOf(child)
    if (idx >= 0) {
      const active = this.ownerDocument?.activeElement ?? null
      if (active && child.contains(active)) {
        active.blur()
      }
      this.childNodes.splice(idx, 1)
      child.parentNode = null
    }
    return child
  }

  contains(other: MiniNode | null): boolean {
    let cur: MiniNode | null = other
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }
}

class MiniElement extends MiniNode {
  readonly tagName: string
  readonly namespaceURI: string
  readonly attributes = new Map<string, string>()
  readonly dataset: Record<string, string | undefined> = {}
  readonly style: MiniStyle & Record<string, unknown>
  private _value = ''
  private _checked = false
  private _selected = false
  disabled = false
  defaultValue = ''
  defaultChecked = false
  oninput: unknown = null
  onchange: unknown = null

  constructor(tag: string, ownerDocument: MiniDocument, ns?: string) {
    const upper = ns ? tag : tag.toUpperCase()
    super(1, upper, ownerDocument)
    this.tagName = upper
    this.namespaceURI = ns ?? 'http://www.w3.org/1999/xhtml'
    this.style = new MiniStyle() as MiniStyle & Record<string, unknown>
  }

  get isContentEditable(): boolean {
    const attr = this.attributes.get('contenteditable')
    return attr === 'true' || attr === ''
  }

  get value(): string {
    if (this.tagName === 'OPTION') {
      return this.attributes.get('value') ?? this.textContent
    }
    if (this.tagName === 'SELECT') {
      const selected = this.options.find((o) => o.selected)
      if (selected) return selected.value
      if (this._value) return this._value
      return this.options[0]?.value ?? ''
    }
    return this._value
  }

  set value(v: string) {
    this._value = v == null ? '' : String(v)
    if (this.tagName === 'SELECT') {
      for (const opt of this.options) {
        opt.selected = opt.value === this._value
      }
    }
  }

  get checked(): boolean {
    return this._checked
  }

  set checked(v: boolean) {
    this._checked = Boolean(v)
  }

  get selected(): boolean {
    return this._selected
  }

  set selected(v: boolean) {
    const next = Boolean(v)
    if (next && this.tagName === 'OPTION' && this.parentElement?.tagName === 'SELECT') {
      for (const opt of this.parentElement.options) {
        opt._selected = opt === this
      }
      return
    }
    this._selected = next
  }

  get type(): string {
    return (this.attributes.get('type') ?? '').toLowerCase()
  }

  set type(v: string) {
    this.setAttribute('type', v)
  }

  get tabIndex(): number {
    const attr = this.attributes.get('tabindex')
    if (attr !== undefined) return Number(attr)
    if (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A'].includes(this.tagName)) {
      return 0
    }
    return -1
  }

  set tabIndex(v: number) {
    this.setAttribute('tabindex', String(v))
  }

  get options(): MiniElement[] {
    return this.querySelectorAll('option')
  }

  get selectedIndex(): number {
    const opts = this.options
    const idx = opts.findIndex((o) => o.selected || o.value === this._value)
    return idx >= 0 ? idx : opts.length > 0 ? 0 : -1
  }

  set selectedIndex(idx: number) {
    const opts = this.options
    opts.forEach((o, i) => {
      o.selected = i === idx
    })
    if (opts[idx]) this._value = opts[idx]!.value
  }

  get id(): string {
    return this.attributes.get('id') ?? ''
  }

  set id(v: string) {
    this.setAttribute('id', v)
  }

  get className(): string {
    return this.attributes.get('class') ?? ''
  }

  set className(v: string) {
    this.setAttribute('class', v)
  }

  get children(): MiniElement[] {
    return this.childNodes.filter(
      (n): n is MiniElement => n instanceof MiniElement,
    )
  }

  setAttribute(name: string, value: string): void {
    const key = name.toLowerCase()
    this.attributes.set(key, String(value))
    if (key === 'disabled') this.disabled = true
    if (key === 'value') this._value = String(value)
    if (key === 'checked') this._checked = true
  }

  setAttributeNS(_ns: string | null, name: string, value: string): void {
    this.setAttribute(name, value)
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null
  }

  removeAttribute(name: string): void {
    const key = name.toLowerCase()
    this.attributes.delete(key)
    if (key === 'disabled') this.disabled = false
    if (key === 'checked') this._checked = false
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase())
  }

  matches(selector: string): boolean {
    const parts = selector.split(',').map((s) => s.trim())
    return parts.some((sel) => this.matchesSingle(sel))
  }

  private matchesSingle(sel: string): boolean {
    let rest = sel
    const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/)
    if (tagMatch) {
      if (this.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) {
        return false
      }
      rest = rest.slice(tagMatch[0].length)
    }
    const attrRe = /\[([^\]=]+)(?:="([^"]*)")?\]/g
    let m: RegExpExecArray | null
    while ((m = attrRe.exec(rest)) !== null) {
      const attrName = m[1]!
      const expected = m[2]
      const actual = this.getAttribute(attrName)
      if (expected === undefined) {
        if (actual === null) return false
      } else if (actual !== expected) {
        return false
      }
    }
    const stripped = rest.replace(attrRe, '')
    const classMatches = stripped.match(/\.[a-zA-Z0-9_-]+/g) ?? []
    const classes = new Set(this.className.split(/\s+/).filter(Boolean))
    for (const cls of classMatches) {
      if (!classes.has(cls.slice(1))) return false
    }
    return true
  }

  closest(selector: string): MiniElement | null {
    let cur: MiniElement | null = this
    while (cur) {
      if (cur.matches(selector)) return cur
      cur = cur.parentElement
    }
    return null
  }

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = []
    const walk = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (child.matches(selector)) out.push(child)
          walk(child)
        }
      }
    }
    walk(this)
    return out
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  click(): void {
    if (this.disabled) return
    this.dispatchEvent(
      new MiniEvent('click', { bubbles: true, cancelable: true }),
    )
  }

  focus(): void {
    if (!this.ownerDocument) return
    const prev = this.ownerDocument.activeElement
    if (prev === this) return
    this.ownerDocument.activeElement = this
    if (prev) {
      prev.dispatchEvent(new MiniEvent('blur', { bubbles: false }))
      prev.dispatchEvent(new MiniEvent('focusout', { bubbles: true }))
    }
    this.dispatchEvent(new MiniEvent('focus', { bubbles: false }))
    this.dispatchEvent(new MiniEvent('focusin', { bubbles: true }))
  }

  blur(): void {
    if (!this.ownerDocument || this.ownerDocument.activeElement !== this) return
    this.ownerDocument.activeElement = this.ownerDocument.body
    this.dispatchEvent(new MiniEvent('blur', { bubbles: false }))
    this.dispatchEvent(new MiniEvent('focusout', { bubbles: true }))
  }

  attachEvent(): void {}
  detachEvent(): void {}
}

class MiniDocument extends MiniNode {
  readonly defaultView: MiniWindow
  readonly documentElement: MiniElement
  readonly head: MiniElement
  readonly body: MiniElement
  activeElement: MiniElement | null = null
  readyState = 'complete'
  oninput: unknown = null
  onchange: unknown = null

  constructor(win: MiniWindow) {
    super(9, '#document', null)
    this.defaultView = win
    this.documentElement = new MiniElement('html', this)
    this.head = new MiniElement('head', this)
    this.body = new MiniElement('body', this)
    this.appendChild(this.documentElement)
    this.documentElement.appendChild(this.head)
    this.documentElement.appendChild(this.body)
    this.activeElement = this.body
  }

  protected override getEventParent(): MiniEventTarget | null {
    return this.defaultView
  }

  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this)
  }

  createElementNS(ns: string, tag: string): MiniElement {
    return new MiniElement(tag, this, ns)
  }

  createTextNode(text: string): MiniNode {
    const node = new MiniNode(3, '#text', this)
    node.nodeValue = String(text)
    return node
  }

  createComment(text: string): MiniNode {
    const node = new MiniNode(8, '#comment', this)
    node.nodeValue = String(text)
    return node
  }

  createDocumentFragment(): MiniNode {
    return new MiniNode(11, '#document-fragment', this)
  }

  querySelector(selector: string): MiniElement | null {
    return this.documentElement.querySelector(selector)
  }

  querySelectorAll(selector: string): MiniElement[] {
    return this.documentElement.querySelectorAll(selector)
  }
}

class MiniWindow extends MiniEventTarget {
  readonly document: MiniDocument
  readonly navigator = { platform: 'Linux x86_64', userAgent: 'MetisTest' }
  readonly location = { href: 'http://localhost/', search: '' }
  readonly HTMLElement = MiniElement
  readonly HTMLInputElement = MiniElement
  readonly HTMLSelectElement = MiniElement
  readonly HTMLTextAreaElement = MiniElement
  readonly HTMLIFrameElement = class HTMLIFrameElement {}
  readonly Element = MiniElement
  readonly Node = MiniNode
  readonly Event = MiniEvent
  readonly KeyboardEvent = MiniKeyboardEvent
  innerWidth = 1440
  innerHeight = 900

  constructor() {
    super()
    this.document = new MiniDocument(this)
  }

  setTimeout = globalThis.setTimeout.bind(globalThis)
  clearTimeout = globalThis.clearTimeout.bind(globalThis)
  requestAnimationFrame = (cb: (ts: number) => void): number => {
    cb(Date.now())
    return 1
  }
  cancelAnimationFrame = (): void => {}
  getComputedStyle = (): { getPropertyValue: () => string } => ({
    getPropertyValue: () => '',
  })
  getSelection = () => ({
    anchorNode: null,
    anchorOffset: 0,
    focusNode: null,
    focusOffset: 0,
    rangeCount: 0,
    isCollapsed: true,
    toString: () => '',
  })
}

function installMiniDom(): {
  window: MiniWindow
  document: MiniDocument
  restore: () => void
} {
  const win = new MiniWindow()
  const prev = new Map<string, PropertyDescriptor | undefined>()
  const globals: Record<string, unknown> = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: MiniElement,
    HTMLInputElement: MiniElement,
    HTMLSelectElement: MiniElement,
    HTMLTextAreaElement: MiniElement,
    HTMLIFrameElement: win.HTMLIFrameElement,
    Element: MiniElement,
    Node: MiniNode,
    Event: MiniEvent,
    KeyboardEvent: MiniKeyboardEvent,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [k, v] of Object.entries(globals)) {
    prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k))
    Object.defineProperty(globalThis, k, {
      value: v,
      configurable: true,
      writable: true,
    })
  }
  return {
    window: win,
    document: win.document,
    restore: () => {
      for (const [k, desc] of prev.entries()) {
        if (desc) Object.defineProperty(globalThis, k, desc)
        else Reflect.deleteProperty(globalThis, k)
      }
    },
  }
}

const VALUE_SETTER = Object.getOwnPropertyDescriptor(
  MiniElement.prototype,
  'value',
)!.set!

function setInputValue(el: MiniElement, value: string): void {
  el.focus()
  VALUE_SETTER.call(el, value)
  el.dispatchEvent(new MiniEvent('input', { bubbles: true, cancelable: true }))
  el.dispatchEvent(new MiniEvent('change', { bubbles: true, cancelable: true }))
  el.dispatchEvent(new MiniEvent('keyup', { bubbles: true, cancelable: true }))
}

async function selectMetisOption(
  el: MiniElement,
  value: string,
): Promise<void> {
  await act(async () => {
    el.click()
  })
  const doc = el.ownerDocument!
  const option = doc.body.querySelector(
    `[role="option"][data-value="${value}"]`,
  )
  assert.ok(
    option,
    `MetisSelect option "${value}" should render in portal menu`,
  )
  await act(async () => {
    option!.click()
  })
}

function dispatchKey(
  target: MiniEventTarget,
  init: ConstructorParameters<typeof MiniKeyboardEvent>[1],
): MiniKeyboardEvent {
  const ev = new MiniKeyboardEvent('keydown', init)
  target.dispatchEvent(ev)
  return ev
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve()
  }
}

function makeHost(
  id: string,
  name: string,
  status: HostNode['status'],
  workspaces: readonly { project: string; cwd: string }[],
): HostNode {
  return {
    id,
    name,
    isLocal: id === 'local',
    status,
    endpoint: id === 'local' ? 'local://metis' : `https://${id}.example`,
    projects: workspaces.map((w) => w.project),
    workspaceEntries: workspaces.map((w, idx) => ({
      id: `${id}-ws-${idx}`,
      project: w.project,
      cwd: w.cwd,
      pathExists: true,
    })),
    pendingCount: 0,
    runningCount: 0,
  }
}

function makeWorkRecord(
  id: string,
  title: string,
  projectKey: string | null = 'metis',
): WorkRecordDto {
  const nowIso = '2026-12-26T00:00:00.000Z'
  return {
    id: id as WorkId,
    title,
    summary: title,
    livingSpec: '',
    status: 'shaping',
    cadence: 'once',
    cadenceState: {},
    autonomy: 'observe',
    prototypeMode: false,
    workspaceMountId: null,
    projectKey,
    acceptance: [],
    anchors: [],
    traits: {},
    priorityScore: 50,
    ttlAt: null,
    revision: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  }
}

function createStubBridge(overrides: Partial<RendererBridge> = {}): RendererBridge {
  const stubSnapshot = {
    fixture: 'normal',
    isLiveMode: false,
    zoomFactor: 1,
    themePreference: 'dark',
    defaultDensity: 'standard',
    hiddenHostIds: [],
    effortByModel: {},
    modelCatalogByNode: {},
    providersByNode: {},
    mcpServersByNode: {},
    mcpCatalogByNode: {},
    externalEnginesByNode: {},
    quotaByNodeSource: {},
    hosts: [],
    sessions: [],
    draftSession: null,
    activeSessionId: null,
    activeWorkspace: null,
    messagesBySession: {},
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
    queuedMessagesBySession: {},
    workItems: [],
    identityFingerprint: 'test',
    hubUrl: '',
    hubConnected: false,
    directNodes: [],
    settingsByNode: {},
    terminals: [],
    gitStatusByCwd: {},
    worktreesByRepo: {},
  } as unknown as DesktopSnapshot

  return {
    getSnapshot: async () => stubSnapshot,
    refreshLiveState: async () => {},
    selectSession: async () => {},
    selectWorkspace: async () => {},
    createSession: async () => null,
    createWorkspace: async () => ({ ok: true }),
    deleteWorkspace: async () => ({ ok: true }),
    checkWorkspacePaths: async () => {},
    refreshWorkspaceGit: async () => null,
    checkoutWorkspaceBranch: async () => ({ ok: true }),
    listWorkspaceWorktrees: async () => null,
    removeWorkspaceWorktree: async () => ({ ok: true }),
    setDraftGitConfig: () => {},
    acknowledgeBranchDrift: () => {},
    renameSession: async () => {},
    toggleArchiveSession: async () => {},
    archiveSession: async () => ({ ok: true }),
    restoreSession: async () => ({ ok: true }),
    togglePinSession: async () => {},
    reorderSessionInWorkspace: async () => {},
    forkSession: async () => null,
    rewindSession: async () => ({
      ok: true,
      sessionId: 's-1',
      rewoundToSeq: 0,
      removedMessages: 0,
    }),
    stopRun: async () => {},
    stopSession: async () => {},
    removeQueuedMessage: async () => {},
    sendPrompt: async () => {},
    sendMessage: async () => undefined,
    setPermissionMode: async () => ({ ok: true }),
    resolveApproval: async () => true,
    respondApproval: async () => true,
    answerQuestion: async () => true,
    respondQuestion: async () => true,
    listSessionArtifacts: async () => [],
    readSessionArtifact: async () => null,
    markArtifactsRead: () => {},
    exportMarkdown: () => '',
    selectModel: async () => true,
    saveProviderConfig: async () => ({ ok: true }),
    refreshQuota: async () => {},
    updateSettingsNamespace: async () => {},
    updateHubConfig: async () => {},
    connectSshNode: async () => ({ ok: true }),
    setZoomFactor: async () => {},
    setThemePreference: async () => {},
    setDefaultDensity: async () => {},
    hideHost: async () => {},
    unhideHost: async () => {},
    removeHost: async () => {},
    dismissError: () => {},
    dismissSessionError: () => {},
    getWorkspaceDiff: async () => ({
      cwd: '',
      branch: '',
      files: [],
      totalAdded: 0,
      totalRemoved: 0,
    }),
    getWorkspaceFiles: async () => [],
    readWorkspaceFile: async () => null,
    reconnectHost: async () => {},
    resyncHost: async () => {},
    refreshWorkbench: async () => {},
    copyPublicKey: async () => true,
    subscribe: () => () => {},
    ...overrides,
  }
}

const { QuickSummonBar, QUICK_SUMMON_DRAFT_TTL_MS } = await import(
  '../renderer/components/QuickSummonBar.tsx'
)
const { SidecarAskPane } = await import(
  '../renderer/components/SidecarAskPane.tsx'
)
const {
  UndoToast,
  createQueuedCaptureUndoController,
  isStrictUndoShortcutEvent,
  isUndoShortcutSuppressedElement,
  performFastCaptureUndoAction,
} = await import('../renderer/components/UndoToast.tsx')

// ---------------------------------------------------------------------------
// 1. QuickSummonBar tests
// ---------------------------------------------------------------------------

test('QuickSummonBar preserves native Tab/Shift+Tab, switches modes via Mod+1/2/3, tablist arrows, ! and ? / ？ prefixes', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)

  const hosts: HostNode[] = [
    makeHost('local', '本机 Mac', 'online', [
      { project: 'metis', cwd: '/repo/metis' },
    ]),
  ]
  const bridge = createStubBridge()

  try {
    await act(async () => {
      root.render(
        React.createElement(QuickSummonBar, {
          open: true,
          bridge,
          hosts,
          activeNodeId: 'local',
          activeWorkspace: {
            hostId: 'local',
            project: 'metis',
            cwd: '/repo/metis',
          },
          viewportHint: { activeFile: 'src/app.ts', workspace: 'metis' },
          isMac: true,
          onClose: () => {},
        }),
      )
    })

    const bar = container.querySelector('[data-testid="quick-summon-bar"]')!
    assert.ok(bar, 'QuickSummonBar should render')
    assert.equal(bar.getAttribute('data-focus-region'), 'quick-summon')
    assert.equal(bar.getAttribute('data-mode'), 'capture')

    // Native Tab / Shift+Tab must NEVER be prevented on tablist, input, or pills
    const captureTab = container.querySelector('[data-testid="quick-summon-tab-capture"]')!
    const input = container.querySelector('[data-testid="quick-summon-input"]')!
    const projectSelect = container.querySelector('[data-testid="quick-summon-project-select"]')!

    for (const el of [captureTab, input, projectSelect]) {
      const tabEv = dispatchKey(el, { key: 'Tab', shiftKey: false })
      assert.equal(
        tabEv.defaultPrevented,
        false,
        `Tab must not be hijacked on ${el.getAttribute('data-testid')}`,
      )
      const shiftTabEv = dispatchKey(el, { key: 'Tab', shiftKey: true })
      assert.equal(
        shiftTabEv.defaultPrevented,
        false,
        `Shift+Tab must not be hijacked on ${el.getAttribute('data-testid')}`,
      )
    }

    // Verify natural DOM focusable order: active tab -> input -> context pills
    const focusables = bar
      .querySelectorAll('button, input, select')
      .filter((el) => !el.disabled && el.tabIndex >= 0)
    const testIds = focusables.map((el) => el.getAttribute('data-testid'))
    const tabPos = testIds.indexOf('quick-summon-tab-capture')
    const inputPos = testIds.indexOf('quick-summon-input')
    const pillPos = testIds.indexOf('quick-summon-project-select')
    assert.ok(
      tabPos >= 0 && inputPos > tabPos && pillPos > inputPos,
      `Expected Tab order tablist -> input -> pills, got: ${JSON.stringify(testIds)}`,
    )

    // Mod+2 switches to dispatch, Mod+3 to ask, Mod+1 back to capture
    await act(async () => {
      const ev = dispatchKey(input, { key: '2', metaKey: true })
      assert.equal(ev.defaultPrevented, true)
    })
    assert.equal(bar.getAttribute('data-mode'), 'dispatch')

    // In dispatch mode, Tab order includes node, workspace, and start-mode radiogroup
    const dispatchFocusIds = bar
      .querySelectorAll('button, input, select')
      .filter((el) => !el.disabled && el.tabIndex >= 0)
      .map((el) => el.getAttribute('data-testid'))
    assert.ok(dispatchFocusIds.includes('quick-summon-node-select'))
    assert.ok(dispatchFocusIds.includes('quick-summon-workspace-select'))
    assert.ok(dispatchFocusIds.includes('quick-summon-start-mode-plan'))
    assert.equal(
      bar.querySelector('[data-testid="quick-summon-role-select"]'),
      null,
      'legacy role select must be removed from QuickSummonBar',
    )
    assert.equal(
      bar.querySelector('[data-testid="quick-summon-worktree-toggle"]'),
      null,
      'isolation branch toggle must be removed from QuickSummonBar',
    )
    assert.equal(
      bar.querySelector('[data-testid="quick-summon-plan-first-toggle"]'),
      null,
      'legacy planFirst toggle must be replaced by 2-option start-mode radiogroup',
    )
    const footerText = bar.querySelector('.qs-footer-hint')?.textContent ?? ''
    assert.ok(
      !footerText.includes('Tab'),
      `footer must not show inaccurate Tab hint, got: ${footerText}`,
    )
    assert.ok(
      footerText.includes('⌘1/2/3') || footerText.includes('Ctrl+1/2/3'),
      `footer must advertise real mode switch shortcut, got: ${footerText}`,
    )

    await act(async () => {
      dispatchKey(input, { key: '3', metaKey: true })
    })
    assert.equal(bar.getAttribute('data-mode'), 'ask')

    await act(async () => {
      dispatchKey(input, { key: '1', metaKey: true })
    })
    assert.equal(bar.getAttribute('data-mode'), 'capture')

    // Tablist ArrowRight / ArrowLeft switches mode
    await act(async () => {
      const ev = dispatchKey(captureTab, { key: 'ArrowRight' })
      assert.equal(ev.defaultPrevented, true)
    })
    assert.equal(bar.getAttribute('data-mode'), 'dispatch')

    const dispatchTab = container.querySelector('[data-testid="quick-summon-tab-dispatch"]')!
    await act(async () => {
      dispatchKey(dispatchTab, { key: 'ArrowLeft' })
    })
    assert.equal(bar.getAttribute('data-mode'), 'capture')

    // Leading "! " switches to dispatch and strips prefix
    await act(async () => {
      setInputValue(input, '! 修复 CI 超时')
    })
    assert.equal(bar.getAttribute('data-mode'), 'dispatch')
    assert.equal(input.value, '修复 CI 超时')

    // Leading "? " switches to ask and strips prefix
    await act(async () => {
      setInputValue(input, '? 为什么这里用了乐观更新')
    })
    assert.equal(bar.getAttribute('data-mode'), 'ask')
    assert.equal(input.value, '为什么这里用了乐观更新')

    // Switch back and test full-width "？" prefix
    await act(async () => {
      dispatchKey(input, { key: '1', metaKey: true })
    })
    await act(async () => {
      setInputValue(input, '？这个函数在哪里调用')
    })
    assert.equal(bar.getAttribute('data-mode'), 'ask')
    assert.equal(input.value, '这个函数在哪里调用')
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }
})

test('QuickSummonBar offline-node dispatch hard-disables submit and offers switch-online + fallback-capture actions', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)

  const dispatchCalls: Array<{ nodeId: string; req: WorkDispatchRequest }> = []
  const hosts: HostNode[] = [
    makeHost('remote-gpu', '远端 GPU', 'offline', [
      { project: 'infra', cwd: '/srv/infra' },
    ]),
    makeHost('local', '本机工作站', 'online', [
      { project: 'metis', cwd: '/repo/metis' },
    ]),
  ]
  const bridge = createStubBridge({
    dispatchWork: async (nodeId, req) => {
      dispatchCalls.push({ nodeId, req })
      return {
        ok: true,
        data: {
          ok: true,
          work: makeWorkRecord('wrk_dispatched_1', req.title, req.projectKey ?? null),
          run: {
            id: 'run_1',
            workId: 'wrk_dispatched_1' as WorkId,
            kind: 'execute',
            executorId: 'sess_bg_1',
            status: 'running',
            inputsDelivered: 1,
            inputsRead: 0,
            spawnsUsed: 0,
            contextWatermark: 0,
            summary: req.title,
            startedAt: '2026-12-26T00:00:00.000Z',
            endedAt: null,
          },
          sessionId: 'sess_bg_1',
          cwd: req.cwd,
        },
      }
    },
  })

  let closedCount = 0
  let dispatchedCount = 0

  try {
    await act(async () => {
      root.render(
        React.createElement(QuickSummonBar, {
          open: true,
          initialMode: 'dispatch',
          bridge,
          hosts,
          activeNodeId: 'remote-gpu',
          onClose: () => {
            closedCount += 1
          },
          onDispatched: () => {
            dispatchedCount += 1
          },
        }),
      )
    })

    const input = container.querySelector('[data-testid="quick-summon-input"]')!
    const submitBtn = container.querySelector('[data-testid="quick-summon-submit-btn"]')!
    const offlineGuard = container.querySelector('[data-testid="quick-summon-offline-guard"]')!
    const startModeGroup = container.querySelector('[data-testid="quick-summon-start-mode"]')!
    const planRadio = container.querySelector('[data-testid="quick-summon-start-mode-plan"]')!
    const researchRadio = container.querySelector('[data-testid="quick-summon-start-mode-research"]')!

    assert.ok(offlineGuard, 'Offline guard banner must appear for offline node')
    assert.equal(startModeGroup.getAttribute('role'), 'radiogroup')
    assert.equal(planRadio.getAttribute('aria-checked'), 'true', 'Default start mode must be 先出方案 (planner)')
    assert.equal(researchRadio.getAttribute('aria-checked'), 'false')
    assert.equal(container.querySelector('[data-testid="quick-summon-role-select"]'), null)
    assert.equal(container.querySelector('[data-testid="quick-summon-worktree-toggle"]'), null)

    await act(async () => {
      setInputValue(input, '后台运行集成测试')
    })

    // Hard-disabled submit button + Enter does NOT invoke dispatchWork
    assert.equal(submitBtn.disabled, true)
    await act(async () => {
      dispatchKey(input, { key: 'Enter' })
    })
    assert.equal(dispatchCalls.length, 0)

    // Fallback to capture preserves typed text
    const fallbackBtn = container.querySelector(
      '[data-testid="quick-summon-fallback-capture"]',
    )!
    await act(async () => {
      fallbackBtn.click()
    })
    const bar = container.querySelector('[data-testid="quick-summon-bar"]')!
    assert.equal(bar.getAttribute('data-mode'), 'capture')
    assert.equal(input.value, '后台运行集成测试')

    // Switch back to dispatch and use "切换在线节点"
    await act(async () => {
      container.querySelector('[data-testid="quick-summon-tab-dispatch"]')!.click()
    })
    const switchOnlineBtn = container.querySelector(
      '[data-testid="quick-summon-switch-online-node"]',
    )!
    await act(async () => {
      switchOnlineBtn.click()
    })
    assert.equal(
      container.querySelector('[data-testid="quick-summon-offline-guard"]'),
      null,
    )
    assert.equal(submitBtn.disabled, false)

    // Submit dispatches to online node with default 先出方案 (planner + planFirst + in_place)
    const activeSubmitBtn = container.querySelector(
      '[data-testid="quick-summon-submit-btn"]',
    )!
    await act(async () => {
      activeSubmitBtn.click()
      await flushMicrotasks()
    })
    assert.equal(dispatchCalls.length, 1)
    assert.equal(dispatchCalls[0]!.nodeId, 'local')
    assert.equal(dispatchCalls[0]!.req.cwd, '/repo/metis')
    assert.equal(dispatchCalls[0]!.req.roleId, 'planner')
    assert.equal(dispatchCalls[0]!.req.planFirst, true)
    assert.equal(dispatchCalls[0]!.req.isolation, 'in_place')
    assert.equal(dispatchedCount, 1)
    assert.equal(closedCount, 1)
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }
})

test('QuickSummonBar fast_capture closes optimistically, restores prior focus, supports queued clientRequestId undo, and retains Esc draft for 60 s with injected clock', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)

  const priorButton = dom.document.createElement('button')
  priorButton.textContent = 'Trigger'
  dom.document.body.appendChild(priorButton)
  priorButton.focus()

  let clock = 10_000
  const nowMs = () => clock
  const hosts: HostNode[] = [
    makeHost('local', '本机', 'online', [
      { project: 'metis', cwd: '/repo/metis' },
      { project: 'docs', cwd: '/repo/docs' },
    ]),
  ]

  let resolveCreateWork:
    | ((value: {
        ok: boolean
        result?: {
          ok: true
          outcome: 'created'
          work: WorkRecordDto
          card: never
          verdict: never
          stage1Matches: []
        }
      }) => void)
    | null = null
  const createCalls: Array<{ nodeId: string; req: WorkCreateRequest }> = []
  const undoActionCalls: Array<{ nodeId: string; req: WorkActionRequest }> = []

  const bridge = createStubBridge({
    createWork: (nodeId, req) => {
      createCalls.push({ nodeId, req })
      return new Promise((resolve) => {
        resolveCreateWork = resolve as typeof resolveCreateWork
      })
    },
    performWorkAction: async (nodeId, req) => {
      undoActionCalls.push({ nodeId, req })
      return { ok: true }
    },
  })

  const emittedToasts: Array<{
    id: string
    label: string
    onUndo: () => void
  }> = []
  const optimisticRemoved: string[] = []
  let openState = true
  const undoCtrl = createQueuedCaptureUndoController()

  const renderBar = async () => {
    await act(async () => {
      root.render(
        React.createElement(QuickSummonBar, {
          open: openState,
          bridge,
          hosts,
          activeNodeId: 'local',
          activeWorkspace: {
            hostId: 'local',
            project: 'metis',
            cwd: '/repo/metis',
          },
          captureUndoController: undoCtrl,
          nowMs,
          createClientRequestId: () => 'fc_test_001',
          onClose: () => {
            openState = false
          },
          onEmitUndoToast: (item) => {
            emittedToasts.push(item)
          },
          onUndoCaptureOptimistic: (reqId) => {
            optimisticRemoved.push(reqId)
          },
        }),
      )
    })
  }

  try {
    await renderBar()
    const input = container.querySelector('[data-testid="quick-summon-input"]')!
    assert.equal(dom.document.activeElement, input)

    // 1. IME Esc must NOT close
    await act(async () => {
      setInputValue(input, '草稿内容保留测试')
      dispatchKey(input, { key: 'Escape', isComposing: true })
    })
    assert.equal(openState, true)

    // 2. Non-IME Esc closes, restores prior focus, retains draft within 60 s
    await act(async () => {
      dispatchKey(input, { key: 'Escape' })
    })
    assert.equal(openState, false)
    assert.equal(dom.document.activeElement, priorButton)

    await renderBar() // unmount bar DOM
    clock += QUICK_SUMMON_DRAFT_TTL_MS - 1 // 59_999 ms later
    openState = true
    await renderBar()
    const reopenedWithinTtl = container.querySelector(
      '[data-testid="quick-summon-input"]',
    )!
    assert.equal(
      reopenedWithinTtl.value,
      '草稿内容保留测试',
      'Draft must be retained within 60 s TTL',
    )

    // 3. Close again and advance > 60 s -> draft expires cleanly
    await act(async () => {
      dispatchKey(reopenedWithinTtl, { key: 'Escape' })
    })
    await renderBar()
    clock += QUICK_SUMMON_DRAFT_TTL_MS + 1 // 60_001 ms later
    openState = true
    await renderBar()
    const reopenedAfterTtl = container.querySelector(
      '[data-testid="quick-summon-input"]',
    )!
    assert.equal(
      reopenedAfterTtl.value,
      '',
      'Draft must clear after 60 s TTL expires',
    )

    // 4. Optimistic fast_capture + queued in-flight clientRequestId undo
    await act(async () => {
      setInputValue(reopenedAfterTtl, '补充回归用例')
      dispatchKey(reopenedAfterTtl, { key: 'Enter' })
    })
    assert.equal(openState, false, 'Bar must close optimistically before createWork resolves')
    assert.equal(dom.document.activeElement, priorButton)
    assert.equal(createCalls.length, 1)
    assert.equal(createCalls[0]!.req.intakeMode, 'fast_capture')
    assert.equal(createCalls[0]!.req.skipDedup, true)
    assert.equal(createCalls[0]!.req.clientRequestId, 'fc_test_001')
    assert.equal(createCalls[0]!.req.projectKey, 'metis')
    assert.equal(emittedToasts.length, 1)

    // User clicks Undo BEFORE server returns wrk_ ID
    await act(async () => {
      emittedToasts[0]!.onUndo()
      await flushMicrotasks()
    })
    assert.deepEqual(optimisticRemoved, ['fc_test_001'])
    assert.equal(undoCtrl.isUndoQueued('fc_test_001'), true)
    assert.equal(undoActionCalls.length, 0)

    // Server now returns wrk_created_42 -> queued undo automatically fires
    await act(async () => {
      resolveCreateWork?.({
        ok: true,
        result: {
          ok: true,
          outcome: 'created',
          work: makeWorkRecord('wrk_created_42', '补充回归用例', 'metis'),
          card: {} as never,
          verdict: {} as never,
          stage1Matches: [],
        },
      })
      await flushMicrotasks()
    })
    assert.equal(undoActionCalls.length, 1)
    assert.equal(undoActionCalls[0]!.req.workId, 'wrk_created_42')
    assert.equal(undoActionCalls[0]!.req.action, 'compost')
    assert.equal(undoActionCalls[0]!.req.skipFrictionWithinUndoGrace, true)
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }
})

test('QuickSummonBar non-blocking suggestFastSlots only highlights workspace pill and NEVER mutates user-selected mode', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)

  const suggestCalls: FastSlotsRequest[] = []
  const hosts: HostNode[] = [
    makeHost('local', '本机', 'online', [
      { project: 'metis', cwd: '/repo/metis' },
      { project: 'infra-nix', cwd: '/repo/infra-nix' },
    ]),
  ]
  const bridge = createStubBridge({
    suggestFastSlots: async (_nodeId, req) => {
      suggestCalls.push(req)
      return {
        ok: true,
        supported: true,
        data: {
          ok: true,
          enabled: true,
          suggestion: {
            projectKey: 'infra-nix',
            workspaceCwd: '/repo/infra-nix',
            // Even if model suggests switching intent to 'dispatch', UI MUST NOT mutate user's 'capture' mode!
            suggestedIntent: 'dispatch',
            confidence: 0.94,
          },
        },
      }
    },
  })

  try {
    await act(async () => {
      root.render(
        React.createElement(QuickSummonBar, {
          open: true,
          initialMode: 'capture',
          bridge,
          hosts,
          activeNodeId: 'local',
          activeWorkspace: {
            hostId: 'local',
            project: 'metis',
            cwd: '/repo/metis',
          },
          fastDecisionEnabled: true,
          suggestDebounceMs: 15,
          onClose: () => {},
        }),
      )
    })

    const bar = container.querySelector('[data-testid="quick-summon-bar"]')!
    const input = container.querySelector('[data-testid="quick-summon-input"]')!
    await act(async () => {
      setInputValue(input, '检查 Nix 缓存清理策略')
    })

    // Wait for debounce + resolution
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40))
      await flushMicrotasks()
    })

    assert.equal(suggestCalls.length, 1)
    assert.equal(
      bar.getAttribute('data-mode'),
      'capture',
      'suggestFastSlots MUST NEVER mutate user-selected mode',
    )

    const suggestionChip = container.querySelector(
      '[data-testid="quick-summon-slot-suggestion"]',
    )!
    assert.ok(suggestionChip, 'Workspace suggestion chip should render')
    assert.ok(suggestionChip.textContent.includes('infra-nix'))

    // Clicking suggestion applies workspace without mutating mode
    await act(async () => {
      suggestionChip.click()
    })
    assert.equal(bar.getAttribute('data-mode'), 'capture')
    assert.equal(
      container.querySelector('[data-testid="quick-summon-project-select"]')!.value,
      'infra-nix',
    )
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }
})

test('QuickSummonBar supports Mod+Shift+C viewport toggle, Mod+Enter / Alt+Enter submit modifiers, unbound project capture, and SidecarAskPane dockPosition + pendingAsk handoff', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)

  const hosts: HostNode[] = [
    makeHost('local', '本机', 'online', [
      { project: 'metis', cwd: '/repo/metis' },
    ]),
  ]
  const createCalls: WorkCreateRequest[] = []
  const dispatchCalls: WorkDispatchRequest[] = []
  const askPayloads: Array<{
    question: string
    includeViewport: boolean
    hasViewport: boolean
  }> = []
  const sidecarAskCalls: SidecarAskRequest[] = []

  const bridge = createStubBridge({
    createWork: async (_nodeId, req) => {
      createCalls.push(req)
      return {
        ok: true,
        result: {
          ok: true,
          outcome: 'created',
          work: makeWorkRecord('wrk_unbound_1', req.title, req.projectKey ?? null),
          card: {} as never,
          verdict: {} as never,
          stage1Matches: [],
        },
      }
    },
    dispatchWork: async (_nodeId, req) => {
      dispatchCalls.push(req)
      return {
        ok: true,
        data: {
          ok: true,
          work: makeWorkRecord('wrk_mod_enter', req.title, req.projectKey ?? null),
          run: {
            id: 'run_mod_enter',
            workId: 'wrk_mod_enter' as WorkId,
            kind: 'execute',
            executorId: 'sess_mod_enter',
            status: 'running',
            inputsDelivered: 1,
            inputsRead: 0,
            spawnsUsed: 0,
            contextWatermark: 0,
            summary: req.title,
            startedAt: '2026-12-26T00:00:00.000Z',
            endedAt: null,
          },
          sessionId: 'sess_mod_enter',
          cwd: req.cwd,
        },
      }
    },
    askSidecar: async (_nodeId, req) => {
      sidecarAskCalls.push(req)
      return {
        ok: true,
        data: {
          ok: true,
          accepted: true,
          thread: {
            id: 'sc_handoff_1',
            title: req.question,
            modelLabel: 'engine-reuse',
            viewport: req.viewportHint ?? null,
            promotedWorkId: null,
            messageCount: 2,
            createdAt: '2026-12-26T00:00:00.000Z',
            updatedAt: '2026-12-26T00:00:00.000Z',
          },
          userMessage: {
            seq: 1,
            id: 'scm_ho_u',
            threadId: 'sc_handoff_1',
            role: 'user',
            contentMd: req.question,
            meta: {},
            createdAt: '2026-12-26T00:00:00.000Z',
          },
          turnId: 'sct_ho_1',
          assistantMessageId: 'scm_ho_a',
        },
      }
    },
    getSidecarEvents: async () => ({
      ok: true,
      supported: true,
      data: {
        ok: true,
        events: [
          {
            seq: 1,
            kind: 'completed',
            threadId: 'sc_handoff_1',
            turnId: 'sct_ho_1',
            messageId: 'scm_ho_a',
            contentMd: '已收到交接提问。',
            ts: '2026-12-26T00:00:01.000Z',
          },
        ],
        latestSeq: 1,
        activeTurnId: null,
      },
    }),
  })

  try {
    // 1. Switch capture project to unbound ("") and submit
    await act(async () => {
      root.render(
        React.createElement(QuickSummonBar, {
          open: true,
          initialMode: 'capture',
          bridge,
          hosts,
          activeNodeId: 'local',
          activeWorkspace: { hostId: 'local', project: 'metis', cwd: '/repo/metis' },
          viewportHint: { activeFile: 'renderer/App.tsx', workspace: 'metis' },
          isMac: true,
          onClose: () => {},
          onSubmitAsk: (p) => {
            askPayloads.push({
              question: p.question,
              includeViewport: p.includeViewport,
              hasViewport: Boolean(p.viewportHint),
            })
          },
        }),
      )
    })

    const projSelect = container.querySelector('[data-testid="quick-summon-project-select"]')!
    assert.equal(projSelect.value, 'metis')
    await selectMetisOption(projSelect, '')
    const input = container.querySelector('[data-testid="quick-summon-input"]')!
    await act(async () => {
      setInputValue(input, '未绑定项目的随手灵感')
    })
    await act(async () => {
      dispatchKey(input, { key: 'Enter' })
      await flushMicrotasks()
    })
    assert.equal(createCalls.length, 1)
    assert.equal(createCalls[0]!.projectKey, null)

    // 2. Mod+Enter submits directly as dispatch even while tab is capture
    await act(async () => {
      setInputValue(input, '快捷键直接派发后台任务')
    })
    await act(async () => {
      dispatchKey(input, { key: 'Enter', metaKey: true })
      await flushMicrotasks()
    })
    assert.equal(dispatchCalls.length, 1)
    assert.equal(dispatchCalls[0]!.cwd, '/repo/metis')

    // 3. Mod+Shift+C toggles passive viewport pill & Alt+Enter submits as ask
    await act(async () => {
      input.focus()
      dispatchKey(input, { key: '3', metaKey: true })
    })
    const vpPill = container.querySelector('[data-testid="quick-summon-viewport-pill"]')!
    assert.equal(vpPill.getAttribute('aria-pressed'), 'true')
    assert.ok(vpPill.textContent.includes('当前视野：App.tsx'))

    await act(async () => {
      const ev = dispatchKey(input, { key: 'c', metaKey: true, shiftKey: true })
      assert.equal(ev.defaultPrevented, true)
    })
    assert.equal(vpPill.getAttribute('aria-pressed'), 'false')

    await act(async () => {
      setInputValue(input, '不附视野直接问')
    })
    await act(async () => {
      dispatchKey(input, { key: 'Enter', altKey: true })
      await flushMicrotasks()
    })
    assert.deepEqual(askPayloads, [
      { question: '不附视野直接问', includeViewport: false, hasViewport: false },
    ])

    // 4. SidecarAskPane supports dockPosition="right" and "floating" + pendingAsk handoff
    await act(async () => {
      input.blur()
    })
    let consumedId: string | null = null
    await act(async () => {
      root.render(
        React.createElement(SidecarAskPane, {
          open: true,
          nodeId: 'local',
          bridge,
          dockPosition: 'floating',
          pendingAsk: {
            id: 'handoff-1',
            question: '从随手唤起交接过来的提问',
            includeViewport: false,
          },
          pollIntervalMs: 10,
          eventsWaitMs: 10,
          onPendingAskConsumed: (id) => {
            consumedId = id
          },
          onClose: () => {},
        }),
      )
      await flushMicrotasks()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
      await flushMicrotasks()
    })
    assert.equal(consumedId, 'handoff-1')
    assert.equal(sidecarAskCalls.length, 1)
    assert.equal(
      container.querySelector('[data-testid="sidecar-ask-pane"]')!.getAttribute(
        'data-dock-position',
      ),
      'floating',
    )
    assert.ok(
      container.querySelector('[data-testid="sidecar-messages"]')!.textContent.includes(
        '已收到交接提问。',
      ),
    )

    await act(async () => {
      root.render(
        React.createElement(SidecarAskPane, {
          open: true,
          nodeId: 'local',
          bridge,
          dockPosition: 'right',
          onClose: () => {},
        }),
      )
    })
    assert.equal(
      container.querySelector('[data-testid="sidecar-ask-pane"]')!.getAttribute(
        'data-dock-position',
      ),
      'right',
    )
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }
})

// ---------------------------------------------------------------------------
// 2. SidecarAskPane tests
// ---------------------------------------------------------------------------

test('SidecarAskPane supports rolling thread history switching, 202 + getSidecarEvents streaming, cancel, promote, and 409 FAST_ASK_DISABLED', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)

  const existingThread: SidecarThreadDto = {
    id: 'sc_hist_1',
    title: '之前的排查笔记',
    modelLabel: 'fast-local',
    viewport: { workspace: 'metis' },
    promotedWorkId: null,
    messageCount: 2,
    createdAt: '2026-12-25T10:00:00.000Z',
    updatedAt: '2026-12-25T10:01:00.000Z',
  }
  const existingMessages: SidecarMessageDto[] = [
    {
      seq: 1,
      id: 'scm_h1',
      threadId: 'sc_hist_1',
      role: 'user',
      contentMd: '上次为什么构建慢？',
      meta: {},
      createdAt: '2026-12-25T10:00:00.000Z',
    },
    {
      seq: 2,
      id: 'scm_h2',
      threadId: 'sc_hist_1',
      role: 'assistant',
      contentMd: '缓存未命中导致重新编译。',
      meta: {},
      createdAt: '2026-12-25T10:01:00.000Z',
    },
  ]

  let askMode: 'stream' | 'cancel' | 'disabled' = 'stream'
  let pollBatchIndex = 0
  const cancelCalls: SidecarCancelRequest[] = []
  const promoteCalls: SidecarPromoteRequest[] = []
  const deletedThreadIds: string[] = []
  let openSettingsClicks = 0
  let promotedWorkId: string | null = null

  const streamBatches: SidecarEventDto[][] = [
    [
      {
        seq: 1,
        kind: 'delta',
        threadId: 'sc_live_1',
        turnId: 'sct_live_1',
        messageId: 'scm_a_1',
        delta: '第一段回答，',
        ts: '2026-12-26T00:00:01.000Z',
      },
    ],
    [
      {
        seq: 2,
        kind: 'delta',
        threadId: 'sc_live_1',
        turnId: 'sct_live_1',
        messageId: 'scm_a_1',
        delta: '第二段补充。',
        ts: '2026-12-26T00:00:02.000Z',
      },
      {
        seq: 3,
        kind: 'completed',
        threadId: 'sc_live_1',
        turnId: 'sct_live_1',
        messageId: 'scm_a_1',
        contentMd: '第一段回答，第二段补充。',
        modelLabel: 'engine-reuse',
        ts: '2026-12-26T00:00:03.000Z',
      },
    ],
  ]

  const bridge = createStubBridge({
    listSidecarThreads: async () => ({
      ok: true,
      supported: true,
      data: { ok: true, threads: [existingThread], total: 1 },
    }),
    getSidecarThread: async (_nodeId, query) => {
      const id = typeof query === 'string' ? query : (query.id ?? query.threadId)
      if (id === 'sc_hist_1') {
        return {
          ok: true,
          data: {
            ok: true,
            thread: existingThread,
            messages: existingMessages,
            activeTurnId: null,
          },
        }
      }
      return { ok: false, error: 'not found' }
    },
    deleteSidecarThread: async (_nodeId, query) => {
      const id = typeof query === 'string' ? query : (query.id ?? query.threadId ?? '')
      deletedThreadIds.push(id)
      return { ok: true, data: { ok: true, threadId: id, deleted: true } }
    },
    askSidecar: async (_nodeId, req: SidecarAskRequest) => {
      if (askMode === 'disabled') {
        return {
          ok: false,
          code: 'FAST_ASK_DISABLED',
          error: 'Sidecar Ask is disabled (ask.tier is set to off)',
        }
      }
      pollBatchIndex = 0
      const threadId = askMode === 'cancel' ? 'sc_cancel_1' : 'sc_live_1'
      const turnId = askMode === 'cancel' ? 'sct_cancel_1' : 'sct_live_1'
      const assistantMessageId = askMode === 'cancel' ? 'scm_ac_1' : 'scm_a_1'
      const thread: SidecarThreadDto = {
        id: threadId,
        title: req.question.slice(0, 32),
        modelLabel: 'engine-reuse',
        viewport: req.viewportHint ?? null,
        promotedWorkId: null,
        messageCount: 2,
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      }
      return {
        ok: true,
        data: {
          ok: true,
          accepted: true,
          thread,
          userMessage: {
            seq: 1,
            id: `scm_u_${turnId}`,
            threadId,
            role: 'user',
            contentMd: req.question,
            meta: {},
            createdAt: '2026-12-26T00:00:00.000Z',
          },
          turnId,
          assistantMessageId,
        },
      }
    },
    getSidecarEvents: async (_nodeId, query?: SidecarEventsQuery) => {
      if (askMode === 'cancel') {
        return {
          ok: true,
          supported: true,
          data: {
            ok: true,
            events: [
              {
                seq: 1,
                kind: 'delta',
                threadId: query?.threadId ?? 'sc_cancel_1',
                turnId: query?.turnId ?? 'sct_cancel_1',
                messageId: 'scm_ac_1',
                delta: '正在生成中…',
                ts: '2026-12-26T00:00:01.000Z',
              },
            ],
            latestSeq: 1,
            activeTurnId: query?.turnId ?? 'sct_cancel_1',
          },
        }
      }
      const batch = streamBatches[pollBatchIndex] ?? []
      pollBatchIndex += 1
      const latestSeq = batch.length > 0 ? batch[batch.length - 1]!.seq : (query?.afterSeq ?? 0)
      return {
        ok: true,
        supported: true,
        data: {
          ok: true,
          events: batch,
          latestSeq,
          activeTurnId: pollBatchIndex < streamBatches.length ? 'sct_live_1' : null,
        },
      }
    },
    cancelSidecar: async (_nodeId, req) => {
      cancelCalls.push(req)
      return {
        ok: true,
        data: { ok: true, threadId: req.threadId, turnId: req.turnId, cancelled: true },
      }
    },
    promoteSidecar: async (_nodeId, req: SidecarPromoteRequest) => {
      promoteCalls.push(req)
      const work = makeWorkRecord('wrk_promoted_99', req.title ?? '便签事项', req.projectKey ?? 'metis')
      return {
        ok: true,
        data: {
          ok: true,
          thread: {
            id: req.threadId,
            title: req.title ?? '便签事项',
            modelLabel: 'engine-reuse',
            viewport: { workspace: 'metis' },
            promotedWorkId: work.id,
            messageCount: 2,
            createdAt: '2026-12-26T00:00:00.000Z',
            updatedAt: '2026-12-26T00:00:04.000Z',
          },
          work,
          artifact: {
            id: 'art_1' as never,
            workId: work.id,
            runId: null,
            kind: 'note',
            title: `${work.title} — 便签问答记录`,
            contentHash: 'hash',
            depAnchors: [],
            freshness: 'fresh',
            l1Summary: work.title,
            l2Detail: {},
            createdAt: '2026-12-26T00:00:04.000Z',
          },
        },
      }
    },
  })

  try {
    await act(async () => {
      root.render(
        React.createElement(SidecarAskPane, {
          open: true,
          nodeId: 'local',
          bridge,
          dockPosition: 'bottom',
          userHeightPx: 999, // clamped to 320
          viewportHint: { activeFile: 'renderer/App.tsx', workspace: 'metis' },
          pollIntervalMs: 10,
          eventsWaitMs: 10,
          onClose: () => {},
          onOpenModelSettings: () => {
            openSettingsClicks += 1
          },
          onPromoted: (res) => {
            promotedWorkId = res.work.id
          },
        }),
      )
      await flushMicrotasks()
    })

    const pane = container.querySelector('[data-testid="sidecar-ask-pane"]')!
    assert.ok(pane)
    assert.equal(pane.getAttribute('data-focus-region'), 'sidecar-ask')
    assert.equal(pane.getAttribute('data-dock-position'), 'bottom')
    assert.equal(
      pane.style.getPropertyValue('--sidecar-user-height'),
      '320px',
      'userHeightPx must be clamped to <= 320px',
    )

    // 1. History switcher: open, load existing thread, delete thread
    await act(async () => {
      container.querySelector('[data-testid="sidecar-history-toggle"]')!.click()
    })
    assert.ok(container.querySelector('[data-testid="sidecar-thread-list"]'))
    await act(async () => {
      container.querySelector('[data-testid="sidecar-select-thread-sc_hist_1"]')!.click()
      await flushMicrotasks()
    })
    assert.ok(
      container.querySelector('[data-testid="sidecar-messages"]')!.textContent.includes(
        '缓存未命中导致重新编译',
      ),
    )

    // Delete thread from history
    await act(async () => {
      container.querySelector('[data-testid="sidecar-history-toggle"]')!.click()
    })
    await act(async () => {
      container.querySelector('[data-testid="sidecar-delete-thread-sc_hist_1"]')!.click()
      await flushMicrotasks()
    })
    assert.deepEqual(deletedThreadIds, ['sc_hist_1'])

    // 2. Ask -> 202 Accepted -> streamed deltas -> completed -> 1-click promote
    const input = container.querySelector('[data-testid="sidecar-ask-input"]')!
    await act(async () => {
      setInputValue(input, '总结本次架构改造收益')
    })
    await act(async () => {
      dispatchKey(input, { key: 'Enter' })
      await flushMicrotasks()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60))
      await flushMicrotasks()
    })
    const msgText = container.querySelector('[data-testid="sidecar-messages"]')!.textContent
    assert.ok(msgText.includes('第一段回答，第二段补充。'))

    const promoteBtn = container.querySelector('[data-testid="sidecar-promote-btn"]')!
    await act(async () => {
      promoteBtn.click()
      await flushMicrotasks()
    })
    assert.equal(promoteCalls.length, 1)
    assert.equal(promotedWorkId, 'wrk_promoted_99')
    assert.ok(container.querySelector('[data-testid="sidecar-promoted-banner"]'))

    // 3. New thread + active streaming cancel via 停止 button
    askMode = 'cancel'
    await act(async () => {
      container.querySelector('[data-testid="sidecar-new-thread-btn"]')!.click()
    })
    await act(async () => {
      setInputValue(input, '列出全部依赖关系')
    })
    await act(async () => {
      dispatchKey(input, { key: 'Enter' })
      await flushMicrotasks()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
      await flushMicrotasks()
    })
    const cancelBtn = container.querySelector('[data-testid="sidecar-cancel-btn"]')!
    assert.ok(cancelBtn, '停止 button must be visible during active streaming')
    await act(async () => {
      cancelBtn.click()
      await flushMicrotasks()
    })
    assert.equal(cancelCalls.length, 1)
    assert.equal(cancelCalls[0]!.turnId, 'sct_cancel_1')

    // 4. 409 FAST_ASK_DISABLED honest hint pointing to 设置 → 模型
    askMode = 'disabled'
    await act(async () => {
      container.querySelector('[data-testid="sidecar-new-thread-btn"]')!.click()
    })
    await act(async () => {
      setInputValue(input, '再问一个问题')
    })
    await act(async () => {
      dispatchKey(input, { key: 'Enter' })
      await flushMicrotasks()
    })
    const disabledBanner = container.querySelector(
      '[data-testid="sidecar-fast-ask-disabled"]',
    )!
    assert.ok(disabledBanner, '409 FAST_ASK_DISABLED must show honest notice')
    assert.ok(disabledBanner.textContent.includes('设置 → 模型'))
    await act(async () => {
      container.querySelector('[data-testid="sidecar-open-model-settings"]')!.click()
    })
    assert.equal(openSettingsClicks, 1)
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }
})

// ---------------------------------------------------------------------------
// 3. UndoToast: backward-compat + all 4 shortcut safety guards
// ---------------------------------------------------------------------------

test('UndoToast enforces all 4 safety guards (IME, macOS/non-macOS modifier, editable/CodeMirror/xterm pass-through + hidden keycap, queued clientRequestId undo)', async () => {
  // Pure unit checks for Guard 1 (IME) & Guard 2 (strict platform modifier)
  assert.equal(
    isStrictUndoShortcutEvent(
      { key: 'z', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, isComposing: true, keyCode: 90 },
      true,
    ),
    false,
    'IME isComposing must pass through',
  )
  assert.equal(
    isStrictUndoShortcutEvent(
      { key: 'z', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, keyCode: 229 },
      true,
    ),
    false,
    'IME keyCode 229 must pass through',
  )
  assert.equal(
    isStrictUndoShortcutEvent(
      { key: 'z', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, keyCode: 90 },
      true,
    ),
    true,
    'macOS Meta+Z must match',
  )
  assert.equal(
    isStrictUndoShortcutEvent(
      { key: 'z', metaKey: false, ctrlKey: true, shiftKey: false, altKey: false, isComposing: false, keyCode: 90 },
      true,
    ),
    false,
    'macOS Ctrl+Z must NOT match',
  )
  assert.equal(
    isStrictUndoShortcutEvent(
      { key: 'z', metaKey: true, ctrlKey: true, shiftKey: false, altKey: false, isComposing: false, keyCode: 90 },
      true,
    ),
    false,
    'macOS Meta+Ctrl+Z must NOT match',
  )
  assert.equal(
    isStrictUndoShortcutEvent(
      { key: 'z', metaKey: false, ctrlKey: true, shiftKey: false, altKey: false, isComposing: false, keyCode: 90 },
      false,
    ),
    true,
    'Linux/Windows Ctrl+Z must match',
  )
  assert.equal(
    isStrictUndoShortcutEvent(
      { key: 'z', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, keyCode: 90 },
      false,
    ),
    false,
    'Linux/Windows Meta+Z must NOT match',
  )

  // DOM tests for Guard 3 (editable / contenteditable / .cm-editor / terminal / .xterm) + backward compat
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)

  const suppressedElements: Array<{ label: string; el: MiniElement }> = []
  const inputEl = dom.document.createElement('input')
  const textareaEl = dom.document.createElement('textarea')
  const selectEl = dom.document.createElement('select')
  const contentEditableEl = dom.document.createElement('div')
  contentEditableEl.setAttribute('contenteditable', 'true')
  const cmEditor = dom.document.createElement('div')
  cmEditor.className = 'cm-editor'
  const cmChild = dom.document.createElement('div')
  cmEditor.appendChild(cmChild)
  const termRegion = dom.document.createElement('div')
  termRegion.setAttribute('data-focus-region', 'terminal')
  const termChild = dom.document.createElement('div')
  termRegion.appendChild(termChild)
  const xtermHost = dom.document.createElement('div')
  xtermHost.className = 'xterm'
  const xtermScreen = dom.document.createElement('div')
  xtermHost.appendChild(xtermScreen)

  for (const [label, el] of [
    ['input', inputEl],
    ['textarea', textareaEl],
    ['select', selectEl],
    ['contenteditable', contentEditableEl],
    ['.cm-editor', cmChild],
    ['[data-focus-region="terminal"]', termChild],
    ['.xterm', xtermScreen],
  ] as const) {
    dom.document.body.appendChild(
      el.parentElement && el.parentElement !== dom.document.body
        ? el.parentElement
        : el,
    )
    suppressedElements.push({ label, el })
    assert.equal(
      isUndoShortcutSuppressedElement(el as unknown as EventTarget),
      true,
      `${label} must suppress Mod+Z`,
    )
  }

  let genericUndoCalls = 0
  let legacyUndoSessionId: string | null = null

  try {
    // Generic UndoToastItem on macOS
    await act(async () => {
      root.render(
        React.createElement(UndoToast, {
          toast: {
            id: 'toast-1',
            label: '已记入「验证四重安全守卫」',
            actionLabel: '撤销',
            onUndo: () => {
              genericUndoCalls += 1
            },
          },
          isMac: true,
          onDismiss: () => {},
        }),
      )
    })

    // Non-suppressed focus: keycap hint visible & Meta+Z triggers undo
    assert.ok(container.querySelector('[data-testid="undo-toast-kbd"]'))
    await act(async () => {
      const ev = dispatchKey(dom.window, { key: 'z', metaKey: true })
      assert.equal(ev.defaultPrevented, true)
    })
    assert.equal(genericUndoCalls, 1)

    // Ctrl+Z on macOS must NOT trigger undo
    await act(async () => {
      const ev = dispatchKey(dom.window, { key: 'z', ctrlKey: true })
      assert.equal(ev.defaultPrevented, false)
    })
    assert.equal(genericUndoCalls, 1)

    // Each suppressed element hides keycap hint AND passes through Mod+Z, while button click still works
    for (const { label, el } of suppressedElements) {
      await act(async () => {
        el.focus()
      })
      assert.equal(
        container.querySelector('[data-testid="undo-toast-kbd"]'),
        null,
        `Keycap hint must be hidden when focus is in ${label}`,
      )
      await act(async () => {
        const ev = dispatchKey(el, { key: 'z', metaKey: true })
        assert.equal(
          ev.defaultPrevented,
          false,
          `Mod+Z must NOT be intercepted inside ${label}`,
        )
      })
      assert.equal(genericUndoCalls, 1)
    }

    // Clickable Undo button remains active even while shortcut hint is hidden
    await act(async () => {
      container.querySelector('[data-testid="undo-toast-action-btn"]')!.click()
    })
    assert.equal(genericUndoCalls, 2)

    // Archive-style generic UndoToastItem on non-macOS (Ctrl+Z)
    await act(async () => {
      dom.document.body.focus()
      root.render(
        React.createElement(UndoToast, {
          toast: {
            id: 'archive-1',
            label: '已归档「历史对话标题」',
            actionLabel: '撤销',
            testId: 'archive-undo-toast',
            onUndo: () => {
              legacyUndoSessionId = 'sess_archive_7'
            },
          },
          isMac: false,
          onDismiss: () => {},
        }),
      )
    })
    assert.ok(container.querySelector('[data-testid="archive-undo-toast"]'))
    await act(async () => {
      dispatchKey(dom.window, { key: 'z', ctrlKey: true })
    })
    assert.equal(legacyUndoSessionId, 'sess_archive_7')
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }

  // Guard 4: Queued in-flight clientRequestId undo controller unit verification
  const ctrl = createQueuedCaptureUndoController()
  const remoteCalls: Array<{ nodeId: string; workId: string; skipFriction: boolean }> = []
  let optimisticRemoved = 0
  const stubBridge = createStubBridge({
    performWorkAction: async (nodeId, req) => {
      remoteCalls.push({
        nodeId,
        workId: String(req.workId ?? ''),
        skipFriction: Boolean(req.skipFrictionWithinUndoGrace),
      })
      return { ok: true }
    },
  })

  ctrl.registerPending('fc_race_1', {
    onOptimisticRemove: () => {
      optimisticRemoved += 1
    },
    onPerformRemoteUndo: async ({ nodeId, workId }) => {
      await performFastCaptureUndoAction(stubBridge, nodeId, workId)
    },
  })

  const firstUndo = await ctrl.requestUndo('fc_race_1')
  assert.deepEqual(firstUndo, { status: 'queued' })
  assert.equal(optimisticRemoved, 1)
  assert.equal(remoteCalls.length, 0)

  // Duplicate undo is idempotent
  const duplicateUndo = await ctrl.requestUndo('fc_race_1')
  assert.deepEqual(duplicateUndo, { status: 'already_undone' })
  assert.equal(optimisticRemoved, 1)

  // Once server responds with wrk_ ID, remote undo fires automatically
  const triggered = await ctrl.resolveCreated('fc_race_1', {
    nodeId: 'local',
    workId: 'wrk_race_99' as WorkId,
  })
  assert.equal(triggered, true)
  assert.deepEqual(remoteCalls, [
    { nodeId: 'local', workId: 'wrk_race_99', skipFriction: true },
  ])
})

// ---------------------------------------------------------------------------
// 4. Automated 0-match BANNED_JARGON & CSS guardrail check
// ---------------------------------------------------------------------------

test('QuickSummonBar, SidecarAskPane, UndoToast emit ZERO of all 29 BANNED_JARGON terms and quick-summon.css obeys Calm UI tokens', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)

  const hosts: HostNode[] = [
    makeHost('offline-node', '离线节点', 'offline', [
      { project: 'metis', cwd: '/repo/metis' },
    ]),
    makeHost('local', '本机节点', 'online', [
      { project: 'metis', cwd: '/repo/metis' },
    ]),
  ]
  const bridge = createStubBridge({
    listSidecarThreads: async () => ({
      ok: true,
      supported: true,
      data: { ok: true, threads: [], total: 0 },
    }),
    askSidecar: async () => ({
      ok: false,
      code: 'FAST_ASK_DISABLED',
      error: 'FAST_ASK_DISABLED',
    }),
  })

  const collectedTexts: string[] = []

  try {
    for (const mode of ['capture', 'dispatch', 'ask'] as const) {
      await act(async () => {
        root.render(
          React.createElement(QuickSummonBar, {
            open: true,
            initialMode: mode,
            bridge,
            hosts,
            activeNodeId: mode === 'dispatch' ? 'offline-node' : 'local',
            activeWorkspace: {
              hostId: 'local',
              project: 'metis',
              cwd: '/repo/metis',
            },
            viewportHint: { activeFile: 'src/index.ts', workspace: 'metis' },
            onClose: () => {},
          }),
        )
      })
      collectedTexts.push(container.textContent)
    }

    await act(async () => {
      root.render(
        React.createElement(SidecarAskPane, {
          open: true,
          nodeId: 'local',
          bridge,
          dockPosition: 'bottom',
          viewportHint: { activeFile: 'src/index.ts', workspace: 'metis' },
          onClose: () => {},
          onOpenModelSettings: () => {},
        }),
      )
      await flushMicrotasks()
    })
    collectedTexts.push(container.textContent)

    // Trigger 409 FAST_ASK_DISABLED copy and check it too
    const askInput = container.querySelector('[data-testid="sidecar-ask-input"]')!
    await act(async () => {
      setInputValue(askInput, '测试禁用提示文案')
    })
    await act(async () => {
      dispatchKey(askInput, { key: 'Enter' })
      await flushMicrotasks()
    })
    collectedTexts.push(container.textContent)

    await act(async () => {
      root.render(
        React.createElement(UndoToast, {
          toast: {
            id: 't-jargon',
            label: '已记入「测试事项」',
            onUndo: () => {},
          },
          onDismiss: () => {},
        }),
      )
    })
    collectedTexts.push(container.textContent)

    const combined = collectedTexts.join('\n')
    const leaked = findBannedJargon(combined)
    assert.deepEqual(
      leaked,
      [],
      `Found banned jargon in Phase 4 P4-B surfaces: ${leaked.join(', ')}`,
    )
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }

  // Verify quick-summon.css constraints
  const cssPath = fileURLToPath(
    new URL('../renderer/styles/quick-summon.css', import.meta.url),
  )
  const cssSource = readFileSync(cssPath, 'utf8')
  assert.ok(
    cssSource.includes('clamp(180px, var(--sidecar-user-height, 240px), min(320px, 38vh))'),
    'SidecarAskPane bottom dock height clamp must enforce min(320px, 38vh)',
  )
  assert.ok(
    cssSource.includes('prefers-reduced-motion: reduce'),
    'quick-summon.css must guard transitions/animations with prefers-reduced-motion',
  )
  assert.equal(
    cssSource.includes('999px'),
    false,
    'quick-summon.css must not use 999px pill spam',
  )
  assert.equal(
    /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(cssSource),
    false,
    'quick-summon.css must use OKLCH --metis-* semantic tokens with zero hardcoded hex/rgb/hsl colors',
  )
})

test('P4-C: useDesktopCommands binds chief.quick-summon, sidecar.toggle, chief.toggle-viewport-context, and [ s / ] s sibling subagent stepping', async () => {
  const { createDesktopCommands, findSiblingSubagentSessionId } = await import(
    '../renderer/useDesktopCommands.ts'
  )

  const makeSub = (id: string, parentSessionId: string) =>
    ({
      id,
      title: `Sub ${id}`,
      hostId: 'local',
      hostName: '本机',
      isRemote: false,
      project: 'metis',
      cwd: '/tmp/metis',
      status: 'idle' as const,
      origin: 'subagent' as const,
      parentSessionId,
      unread: false,
      pinned: false,
      archived: false,
      updatedLabel: '刚刚',
      updatedAtMs: 1,
      telemetry: {
        hostName: '本机',
        branch: 'main',
        mcpConnected: 0,
        backgroundJobs: 0,
        tokPerSec: 0,
        cacheHitPct: 0,
        contextPct: 10,
        contextTokens: '1k',
      },
    }) as const

  const subA = makeSub('sub-a', 'parent-1')
  const subB = makeSub('sub-b', 'parent-1')
  const subC = makeSub('sub-c', 'parent-1')
  const other = makeSub('sub-other', 'parent-2')
  const sessions = [subA, subB, subC, other]

  assert.equal(findSiblingSubagentSessionId(sessions, subA, 1), 'sub-b')
  assert.equal(findSiblingSubagentSessionId(sessions, subA, -1), 'sub-c')
  assert.equal(findSiblingSubagentSessionId(sessions, other, 1), null)

  let summonCount = 0
  let sidecarCount = 0
  let viewportCount = 0
  const selectedIds: string[] = []
  const bindingsRef = {
    current: {
      bridge: createStubBridge(),
      snapshot: {
        hosts: [],
        sessions,
        activeSessionId: 'sub-b',
        messagesBySession: {},
        pendingApprovalsBySession: {},
        pendingQuestionsBySession: {},
        gitStatusByCwd: {},
        worktreesByRepo: {},
        mcpServersByNode: {},
        modelCatalogByNode: {},
        providersByNode: {},
        effortByModel: {},
        quotaByNodeSource: {},
        hiddenHostIds: [],
        zoomFactor: 1,
        themePreference: 'dark' as const,
        isLiveMode: false,
        bootStatus: 'ready' as const,
      } as unknown as DesktopSnapshot,
      activeSession: subB,
      activeNodeId: 'local',
      activeWorkspaceId: 'metis',
      primaryTab: 'sessions' as const,
      canvasMode: 'session' as const,
      sidebarOpen: true,
      diffPanelOpen: false,
      terminalOpen: false,
      sidecarOpen: false,
      composerTextareaRef: { current: null },
      setPrimaryTab: () => {},
      onToggleQuickSummon: () => {
        summonCount += 1
      },
      onToggleSidecar: () => {
        sidecarCount += 1
      },
      onToggleViewportContext: () => {
        viewportCount += 1
      },
      setSidebarOpen: () => {},
      setDiffPanelOpen: () => {},
      setInspectorFullWidth: () => {},
      setTerminalOpen: () => {},
      toggleCommandPalette: () => {},
      openSettings: () => {},
      toggleSettings: () => {},
      toggleShortcutSheet: () => {},
      focusNextAttention: () => {},
      onSelectSession: (id: string) => selectedIds.push(id),
      kb: {
        activeRegion: 'stream' as const,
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
        quickSummonOpen: false,
        setQuickSummonOpen: () => {},
        registerQuickSummon: () => () => {},
        nodePeekOpen: false,
        setNodePeekOpen: () => {},
        registerNodePeek: () => () => {},
        registerSidecarClose: () => () => {},
        commands: [],
        registerCommands: () => () => {},
        isMac: true,
      },
    },
  }

  const cmds = createDesktopCommands(bindingsRef as never, {
    hasActiveSession: true,
    hasActiveGitSession: false,
    isActiveWorktreeSession: false,
    hasThemeToggle: false,
  })

  const summonCmd = cmds.find((c) => c.id === 'chief.quick-summon')
  const sidecarCmd = cmds.find((c) => c.id === 'sidecar.toggle')
  const viewportCmd = cmds.find((c) => c.id === 'chief.toggle-viewport-context')
  const prevSubCmd = cmds.find((c) => c.id === 'chord.subagent-prev')
  const nextSubCmd = cmds.find((c) => c.id === 'chord.subagent-next')

  assert.deepEqual(summonCmd?.defaultBindings, ['mod+j'])
  assert.deepEqual(sidecarCmd?.defaultBindings, ['mod+shift+j'])
  assert.deepEqual(viewportCmd?.defaultBindings, ['mod+shift+c'])
  assert.deepEqual(prevSubCmd?.defaultBindings, ['[ s'])
  assert.deepEqual(nextSubCmd?.defaultBindings, ['] s'])

  summonCmd!.run()
  sidecarCmd!.run()
  viewportCmd!.run()
  prevSubCmd!.run()
  nextSubCmd!.run()

  assert.equal(summonCount, 1)
  assert.equal(sidecarCount, 1)
  assert.equal(viewportCount, 1)
  assert.deepEqual(selectedIds, ['sub-a', 'sub-c'])
})

test('P4-C: buildGoalScopedHandoffPrompt formats goal context cleanly with zero banned jargon', async () => {
  const { buildGoalScopedHandoffPrompt } = await import(
    '../renderer/components/ConversationPane.tsx'
  )

  const prompt = buildGoalScopedHandoffPrompt(
    {
      id: 'sess-1',
      title: '完成底栏防碰撞改造',
      hostId: 'local',
      hostName: '本机',
      isRemote: false,
      project: 'metis',
      cwd: '/tmp/metis',
      status: 'idle',
      unread: false,
      pinned: false,
      archived: false,
      updatedLabel: '刚刚',
      updatedAtMs: 1,
      telemetry: {
        hostName: '本机',
        branch: 'main',
        mcpConnected: 0,
        backgroundJobs: 0,
        tokPerSec: 0,
        cacheHitPct: 0,
        contextPct: 86,
        contextTokens: '120k',
      },
    },
    [
      {
        id: 'm1',
        role: 'assistant',
        content: '已完成底栏标签切换样式，待补充窄屏回归验证。',
        timestamp: '10:00',
      },
    ],
    {
      id: 'wrk_handoff_1' as WorkId,
      title: '随手唤起与便签问答集成',
      summary: '保障 960x720 视口零碰撞',
      status: 'active',
      kind: 'task',
      priorityScore: 90,
      livingSpec: '- 保持终端 PTY 不销毁',
      revision: 1,
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    } as unknown as WorkRecordDto,
    '优先核对快捷键焦点归还',
  )

  assert.ok(prompt.includes('目标级交接'))
  assert.ok(prompt.includes('随手唤起与便签问答集成'))
  assert.ok(prompt.includes('已完成底栏标签切换样式'))
  assert.ok(prompt.includes('优先核对快捷键焦点归还'))
  assert.deepEqual(findBannedJargon(prompt), [])
})

// ---------------------------------------------------------------------------
// 5. Phase 4 review regression tests (P1 #1-#6, P2 #1, #2, #4)
// ---------------------------------------------------------------------------

test('P1 #1: KeyboardProvider 9-layer Esc priority lets Layer 2 (history drawer), Layer 3 (QuickSummon), and Layer 5 (nodePeek) strictly preempt Layer 6 (SidecarAskPane)', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const { KeyboardProvider, useRegisterNodePeek } = await import(
    '../renderer/keyboard/context.tsx'
  )
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)

  const bridge = createStubBridge({
    listSidecarThreads: async () => ({
      ok: true,
      supported: true,
      data: { ok: true, threads: [], total: 0 },
    }),
  })

  let peekOpen = true
  let sidecarOpen = true
  let quickSummonOpen = false
  const events: string[] = []

  function NodePeekFixture({ active, onClose }: { active: boolean; onClose: () => void }) {
    useRegisterNodePeek(active, onClose)
    return active
      ? React.createElement('div', { 'data-testid': 'test-node-peek' }, 'Node Peek')
      : null
  }

  const renderTree = async () => {
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          {
            quickSummonOpen,
            onCloseQuickSummon: () => {
              events.push('close-quick-summon')
              quickSummonOpen = false
            },
          },
          React.createElement(NodePeekFixture, {
            active: peekOpen,
            onClose: () => {
              events.push('close-node-peek')
              peekOpen = false
            },
          }),
          React.createElement(SidecarAskPane, {
            open: sidecarOpen,
            nodeId: 'local',
            bridge,
            onClose: () => {
              events.push('close-sidecar')
              sidecarOpen = false
            },
          }),
        ),
      )
      await flushMicrotasks()
    })
  }

  try {
    await renderTree()
    const input = container.querySelector('[data-testid="sidecar-ask-input"]')!
    const historyBtn = container.querySelector('[data-testid="sidecar-history-toggle"]')!

    // 1. Layer 2: history drawer open inside Sidecar closes FIRST on Esc (neither nodePeek nor sidecar closes)
    await act(async () => {
      historyBtn.click()
    })
    assert.ok(container.querySelector('[data-testid="sidecar-thread-list"]'))
    await act(async () => {
      dispatchKey(historyBtn, { key: 'Escape' })
    })
    assert.equal(container.querySelector('[data-testid="sidecar-thread-list"]'), null)
    assert.equal(peekOpen, true, 'Layer 2 history close must not dismiss Layer 5 nodePeek')
    assert.equal(sidecarOpen, true, 'Layer 2 history close must not dismiss Layer 6 sidecar')

    // 2. Layer 3 (QuickSummon) preempts Layer 5 (nodePeek) and Layer 6 (sidecar-ask)
    quickSummonOpen = true
    await renderTree()
    await act(async () => {
      input.focus()
    })
    await act(async () => {
      dispatchKey(input, { key: 'Escape' })
    })
    assert.deepEqual(events, ['close-quick-summon'])
    assert.equal(peekOpen, true)
    assert.equal(sidecarOpen, true)
    await renderTree()

    // 3. Layer 5 (nodePeek) preempts Layer 6 (sidecar-ask) even while focus is inside Sidecar input
    await act(async () => {
      input.focus()
    })
    assert.equal(dom.document.activeElement, input)
    await act(async () => {
      dispatchKey(input, { key: 'Escape' })
    })
    assert.deepEqual(events, ['close-quick-summon', 'close-node-peek'])
    assert.equal(peekOpen, false)
    assert.equal(sidecarOpen, true)
    assert.equal(
      dom.document.activeElement,
      input,
      'Layer 5 nodePeek Esc must NOT prematurely blur Layer 6 sidecar input',
    )
    await renderTree()

    // 4. Layer 6 step 1: once Layer 5 is closed, Esc blurs focused Sidecar input without closing pane
    await act(async () => {
      dispatchKey(input, { key: 'Escape' })
    })
    assert.notEqual(dom.document.activeElement, input)
    assert.equal(sidecarOpen, true)

    // 5. Layer 6 step 2: subsequent Esc closes SidecarAskPane via KeyboardProvider
    await act(async () => {
      dispatchKey(dom.window, { key: 'Escape' })
    })
    assert.equal(sidecarOpen, false)
    assert.deepEqual(events, [
      'close-quick-summon',
      'close-node-peek',
      'close-sidecar',
    ])
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }
})

test('P1 #3 & P2 #1: SidecarAskPane resets cleanly on nodeId switch, starts fresh thread on promoted/pendingAsk-without-threadId, guards stale loadThread races, persists afterSeq without duplicate deltas, and cleans up resize listeners on unmount', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)

  const askCalls: Array<{ nodeId: string; req: SidecarAskRequest }> = []
  const eventQueries: Array<{ nodeId: string; query: SidecarEventsQuery }> = []
  let threadCounter = 0
  let resolveSlowThread:
    | ((val: {
        ok: true
        data: {
          ok: true
          thread: SidecarThreadDto
          messages: SidecarMessageDto[]
          activeTurnId: null
        }
      }) => void)
    | null = null
  let resolveNodeAList:
    | ((val: {
        ok: true
        supported: true
        data: { ok: true; threads: SidecarThreadDto[]; total: number }
      }) => void)
    | null = null
  let holdStreamSecondBatch = true

  const allStreamEvents: SidecarEventDto[] = [
    {
      seq: 1,
      kind: 'delta',
      threadId: 'sc_t1',
      turnId: 'turn_1',
      messageId: 'msg_a1',
      delta: 'ChunkA-',
      ts: '2026-12-26T00:00:01.000Z',
    },
    {
      seq: 2,
      kind: 'delta',
      threadId: 'sc_t1',
      turnId: 'turn_1',
      messageId: 'msg_a1',
      delta: 'ChunkB',
      ts: '2026-12-26T00:00:02.000Z',
    },
    {
      seq: 3,
      kind: 'completed',
      threadId: 'sc_t1',
      turnId: 'turn_1',
      messageId: 'msg_a1',
      ts: '2026-12-26T00:00:03.000Z',
    },
  ]

  const bridge = createStubBridge({
    listSidecarThreads: (nodeId) => {
      if (nodeId === 'node-a-slow') {
        return new Promise((resolve) => {
          resolveNodeAList = resolve as typeof resolveNodeAList
        })
      }
      return Promise.resolve({
        ok: true,
        supported: true,
        data: {
          ok: true,
          threads:
            nodeId === 'node-a'
              ? [
                  {
                    id: 'sc_slow',
                    title: '慢响应历史便签',
                    modelLabel: 'fast',
                    viewport: null,
                    promotedWorkId: null,
                    messageCount: 1,
                    createdAt: '2026-12-26T00:00:00.000Z',
                    updatedAt: '2026-12-26T00:00:00.000Z',
                  },
                ]
              : [],
          total: nodeId === 'node-a' ? 1 : 0,
        },
      })
    },
    getSidecarThread: (_nodeId, query) => {
      const id = typeof query === 'string' ? query : (query.id ?? query.threadId)
      if (id === 'sc_slow') {
        return new Promise((resolve) => {
          resolveSlowThread = resolve as typeof resolveSlowThread
        })
      }
      return Promise.resolve({ ok: false, error: 'not found' })
    },
    askSidecar: async (nodeId, req) => {
      askCalls.push({ nodeId, req })
      threadCounter += 1
      const threadId = req.threadId ?? `sc_t${threadCounter}`
      const turnId = `turn_${threadCounter}`
      const assistantMessageId = `msg_a${threadCounter}`
      return {
        ok: true,
        data: {
          ok: true,
          accepted: true,
          thread: {
            id: threadId,
            title: req.question,
            modelLabel: 'fast',
            viewport: req.viewportHint ?? null,
            promotedWorkId: null,
            messageCount: 2,
            createdAt: '2026-12-26T00:00:00.000Z',
            updatedAt: '2026-12-26T00:00:00.000Z',
          },
          userMessage: {
            seq: 1,
            id: `msg_u_${threadCounter}`,
            threadId,
            role: 'user',
            contentMd: req.question,
            meta: {},
            createdAt: '2026-12-26T00:00:00.000Z',
          },
          turnId,
          assistantMessageId,
        },
      }
    },
    getSidecarEvents: async (nodeId, query) => {
      eventQueries.push({ nodeId, query: query ?? {} })
      if (query?.turnId === 'turn_1') {
        const afterSeq = query.afterSeq ?? 0
        // Simulate SidecarStreamHub replaying everything after afterSeq
        const available = holdStreamSecondBatch
          ? allStreamEvents.slice(0, 1)
          : allStreamEvents
        const events = available.filter((ev) => ev.seq > afterSeq)
        const latestSeq = available[available.length - 1]?.seq ?? afterSeq
        return {
          ok: true,
          supported: true,
          data: {
            ok: true,
            events,
            latestSeq,
            activeTurnId: holdStreamSecondBatch ? 'turn_1' : null,
          },
        }
      }
      return {
        ok: true,
        supported: true,
        data: {
          ok: true,
          events: [
            {
              seq: 1,
              kind: 'completed',
              threadId: query?.threadId ?? '',
              turnId: query?.turnId ?? '',
              messageId: `msg_a${threadCounter}`,
              contentMd: `Reply-${threadCounter}`,
              ts: '2026-12-26T00:00:01.000Z',
            },
          ],
          latestSeq: 1,
          activeTurnId: null,
        },
      }
    },
    promoteSidecar: async (_nodeId, req) => {
      const work = makeWorkRecord('wrk_prom_1', req.title ?? 'Promoted', 'metis')
      return {
        ok: true,
        data: {
          ok: true,
          thread: {
            id: req.threadId,
            title: req.title ?? 'Promoted',
            modelLabel: 'fast',
            viewport: null,
            promotedWorkId: work.id,
            messageCount: 2,
            createdAt: '2026-12-26T00:00:00.000Z',
            updatedAt: '2026-12-26T00:00:05.000Z',
          },
          work,
          artifact: {
            id: 'art_p1' as never,
            workId: work.id,
            runId: null,
            kind: 'note',
            title: 'note',
            contentHash: 'h',
            depAnchors: [],
            freshness: 'fresh',
            l1Summary: 'note',
            l2Detail: {},
            createdAt: '2026-12-26T00:00:05.000Z',
          },
        },
      }
    },
  })

  const heightChanges: number[] = []
  const renderPane = async (props: {
    open: boolean
    nodeId: string
    pendingAsk?: { id: string; question: string; threadId?: string } | null
  }) => {
    await act(async () => {
      root.render(
        React.createElement(SidecarAskPane, {
          open: props.open,
          nodeId: props.nodeId,
          bridge,
          dockPosition: 'bottom',
          userHeightPx: 240,
          onChangeUserHeightPx: (h) => heightChanges.push(h),
          pendingAsk: props.pendingAsk ?? null,
          pollIntervalMs: 15,
          eventsWaitMs: 10,
          onClose: () => {},
        }),
      )
      await flushMicrotasks()
    })
  }

  try {
    // 1. Stream chunk 1, toggle open=false -> open=true (effect restart), resume from afterSeq=1 without duplicating ChunkA-
    await renderPane({ open: true, nodeId: 'node-a' })
    const input = container.querySelector('[data-testid="sidecar-ask-input"]')!
    await act(async () => {
      setInputValue(input, '第一个问题')
    })
    await act(async () => {
      dispatchKey(input, { key: 'Enter' })
      await flushMicrotasks()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
      await flushMicrotasks()
    })
    assert.ok(
      container.querySelector('[data-testid="sidecar-messages"]')!.textContent.includes(
        'ChunkA-',
      ),
    )

    // Restart polling effect via open=false -> open=true
    await renderPane({ open: false, nodeId: 'node-a' })
    holdStreamSecondBatch = false
    await renderPane({ open: true, nodeId: 'node-a' })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40))
      await flushMicrotasks()
    })
    const resumedQueries = eventQueries.filter(
      (q) => q.query.turnId === 'turn_1' && (q.query.afterSeq ?? 0) >= 1,
    )
    assert.ok(
      resumedQueries.length > 0,
      'Resumed stream poll must pass persisted afterSeq >= 1',
    )
    const msgContent = container.querySelector('[data-testid="sidecar-messages"]')!.textContent
    assert.ok(
      msgContent.includes('ChunkA-ChunkB'),
      `Expected non-duplicated ChunkA-ChunkB, got: ${msgContent}`,
    )
    assert.equal(
      msgContent.includes('ChunkA-ChunkA-'),
      false,
      'Delta replay must NEVER duplicate contentMd',
    )

    // 2. Promote active thread -> next ask MUST start a fresh thread (no threadId)
    await act(async () => {
      container.querySelector('[data-testid="sidecar-promote-btn"]')!.click()
      await flushMicrotasks()
    })
    const input2 = container.querySelector('[data-testid="sidecar-ask-input"]')!
    await act(async () => {
      setInputValue(input2, '转化后再提问')
    })
    await act(async () => {
      dispatchKey(input2, { key: 'Enter' })
      await flushMicrotasks()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
      await flushMicrotasks()
    })
    assert.equal(
      askCalls[1]!.req.threadId,
      undefined,
      'Must NEVER append to an already-promoted thread',
    )

    // 3. Fresh QuickSummon pendingAsk without threadId starts a fresh thread (does not append to active sc_t2)
    await renderPane({
      open: true,
      nodeId: 'node-a',
      pendingAsk: { id: 'qa_fresh_1', question: '随手问的新主题' },
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
      await flushMicrotasks()
    })
    assert.equal(
      askCalls[2]!.req.threadId,
      undefined,
      'pendingAsk without threadId must start a fresh thread',
    )

    // 4. Stale loadThread response ignored after handleNewThread()
    await act(async () => {
      container.querySelector('[data-testid="sidecar-history-toggle"]')!.click()
    })
    await act(async () => {
      container.querySelector('[data-testid="sidecar-select-thread-sc_slow"]')!.click()
    })
    await act(async () => {
      container.querySelector('[data-testid="sidecar-new-thread-btn"]')!.click()
    })
    await act(async () => {
      resolveSlowThread?.({
        ok: true,
        data: {
          ok: true,
          thread: {
            id: 'sc_slow',
            title: '慢响应历史便签',
            modelLabel: 'fast',
            viewport: null,
            promotedWorkId: null,
            messageCount: 1,
            createdAt: '2026-12-26T00:00:00.000Z',
            updatedAt: '2026-12-26T00:00:00.000Z',
          },
          messages: [
            {
              seq: 1,
              id: 'scm_stale',
              threadId: 'sc_slow',
              role: 'assistant',
              contentMd: 'STALE_THREAD_PAYLOAD',
              meta: {},
              createdAt: '2026-12-26T00:00:00.000Z',
            },
          ],
          activeTurnId: null,
        },
      })
      await flushMicrotasks()
    })
    assert.equal(
      container.querySelector('[data-testid="sidecar-messages"]')!.textContent.includes(
        'STALE_THREAD_PAYLOAD',
      ),
      false,
      'Stale loadThread response must not overwrite handleNewThread()',
    )

    // 5. Switching nodeId resets thread/messages and ignores slow listSidecarThreads from previous node
    await renderPane({ open: true, nodeId: 'node-a-slow' })
    await renderPane({ open: true, nodeId: 'node-b' })
    await act(async () => {
      resolveNodeAList?.({
        ok: true,
        supported: true,
        data: {
          ok: true,
          threads: [
            {
              id: 'sc_wrong_node',
              title: 'WRONG_NODE_THREAD',
              modelLabel: 'fast',
              viewport: null,
              promotedWorkId: null,
              messageCount: 1,
              createdAt: '2026-12-26T00:00:00.000Z',
              updatedAt: '2026-12-26T00:00:00.000Z',
            },
          ],
          total: 1,
        },
      })
      await flushMicrotasks()
    })
    await act(async () => {
      container.querySelector('[data-testid="sidecar-history-toggle"]')!.click()
    })
    assert.equal(
      container.textContent.includes('WRONG_NODE_THREAD'),
      false,
      'Stale refreshThreads from previous node must not contaminate new node',
    )

    // 6. P2 #1: Vertical resize window listeners are cleaned up on unmount mid-drag
    const resizeHandle = container.querySelector('.sidecar-resize-handle')!
    await act(async () => {
      const downEv = new MiniEvent('mousedown', { bubbles: true, cancelable: true })
      ;(downEv as unknown as { clientY: number }).clientY = 500
      resizeHandle.dispatchEvent(downEv)
    })
    await act(async () => {
      root.unmount()
    })
    const beforeMoveCount = heightChanges.length
    const moveEv = new MiniEvent('mousemove', { bubbles: true })
    ;(moveEv as unknown as { clientY: number }).clientY = 460
    dom.window.dispatchEvent(moveEv)
    assert.equal(
      heightChanges.length,
      beforeMoveCount,
      'Resize window mousemove listener must be removed on unmount',
    )
  } finally {
    dom.restore()
  }
})

test('P1 #4 & P1 #6: sharedBottomDock Mod+4/Ctrl+` switches inactive terminal tab instead of focusing hidden DOM, and session.goal-handoff gates on session canvas + online host', async () => {
  const { createDesktopCommands } = await import(
    '../renderer/useDesktopCommands.ts'
  )

  const activatedTabs: Array<'terminal' | 'sidecar'> = []
  const focusedRegions: string[] = []
  const terminalToggles: boolean[] = []

  const mainSession = {
    id: 's-main',
    title: '主会话',
    hostId: 'node-1',
    hostName: '节点一',
    isRemote: false,
    project: 'metis',
    cwd: '/repo/metis',
    status: 'idle' as const,
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: '刚刚',
    updatedAtMs: 1,
    telemetry: {
      hostName: '节点一',
      branch: 'main',
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 85,
      contextTokens: '120k',
    },
  }

  const ref = {
    current: {
      bridge: createStubBridge(),
      snapshot: {
        hosts: [makeHost('node-1', '节点一', 'online', [{ project: 'metis', cwd: '/repo/metis' }])],
        sessions: [mainSession],
        activeSessionId: 's-main',
        messagesBySession: {},
        pendingApprovalsBySession: {},
        pendingQuestionsBySession: {},
        gitStatusByCwd: {},
        worktreesByRepo: {},
        mcpServersByNode: {},
        modelCatalogByNode: {},
        providersByNode: {},
        effortByModel: {},
        quotaByNodeSource: {},
        hiddenHostIds: [],
        zoomFactor: 1,
        themePreference: 'dark' as const,
        isLiveMode: false,
        bootStatus: 'ready' as const,
      } as unknown as DesktopSnapshot,
      activeSession: mainSession,
      activeNodeId: 'node-1',
      activeWorkspaceId: 'metis',
      primaryTab: 'sessions' as const,
      canvasMode: 'session' as 'session' | 'work_ledger',
      sidebarOpen: true,
      diffPanelOpen: false,
      terminalOpen: true,
      sidecarOpen: true,
      sharedBottomDock: true,
      bottomDockActiveTab: 'sidecar' as 'terminal' | 'sidecar',
      onActivateBottomDockTab: (tab: 'terminal' | 'sidecar') => {
        activatedTabs.push(tab)
        ref.current.bottomDockActiveTab = tab
      },
      composerTextareaRef: { current: null },
      setPrimaryTab: () => {},
      setSidebarOpen: () => {},
      setDiffPanelOpen: () => {},
      setInspectorFullWidth: () => {},
      setTerminalOpen: (next: boolean | ((v: boolean) => boolean)) => {
        const val = typeof next === 'function' ? next(ref.current.terminalOpen) : next
        terminalToggles.push(val)
        ref.current.terminalOpen = val
      },
      toggleCommandPalette: () => {},
      openSettings: () => {},
      toggleSettings: () => {},
      toggleShortcutSheet: () => {},
      focusNextAttention: () => {},
      kb: {
        activeRegion: 'sidecar-ask' as 'sidecar-ask' | 'terminal' | 'stream',
        focusRegion: (r: string) => {
          focusedRegions.push(r)
          ref.current.kb.activeRegion = r as 'sidecar-ask' | 'terminal' | 'stream'
        },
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
        quickSummonOpen: false,
        setQuickSummonOpen: () => {},
        registerQuickSummon: () => () => {},
        nodePeekOpen: false,
        setNodePeekOpen: () => {},
        registerNodePeek: () => () => {},
        registerSidecarClose: () => () => {},
        commands: [],
        registerCommands: () => () => {},
        isMac: true,
      },
    },
  }

  const prevRaf = globalThis.requestAnimationFrame
  ;(globalThis as unknown as { requestAnimationFrame: (cb: () => void) => number }).requestAnimationFrame =
    (cb) => {
      cb()
      return 1
    }

  try {
    const cmds = createDesktopCommands(ref as never, {
      hasActiveSession: true,
      hasActiveGitSession: false,
      isActiveWorktreeSession: false,
      hasThemeToggle: false,
    })

    // P1 #4: Mod+4 / Ctrl+` when terminal is open on inactive shared bottom-dock tab activates terminal tab & focuses it
    const termCmd = cmds.find((c) => c.id === 'nav.toggle-terminal')!
    termCmd.run()
    assert.deepEqual(activatedTabs, ['terminal'])
    assert.deepEqual(focusedRegions, ['terminal'])
    assert.deepEqual(terminalToggles, [], 'Switching to inactive terminal tab must NOT close terminal')

    // Subsequent Mod+4 while terminal tab is active and focused closes terminal
    termCmd.run()
    assert.deepEqual(terminalToggles, [false])

    // P1 #6: session.goal-handoff gated on canvasMode === 'session' AND host online
    const handoffCmd = cmds.find((c) => c.id === 'session.goal-handoff')!
    assert.equal(handoffCmd.when?.({} as never), true, 'Online session canvas must allow goal-handoff')

    ref.current.canvasMode = 'work_ledger'
    assert.equal(
      handoffCmd.when?.({} as never),
      false,
      'Non-session canvas must block goal-handoff in Mod+K',
    )

    ref.current.canvasMode = 'session'
    ;(ref.current.snapshot as unknown as { hosts: HostNode[] }).hosts = [
      makeHost('node-1', '节点一', 'offline', [{ project: 'metis', cwd: '/repo/metis' }]),
    ]
    assert.equal(
      handoffCmd.when?.({} as never),
      false,
      'Offline host must block goal-handoff in Mod+K',
    )
  } finally {
    ;(globalThis as unknown as { requestAnimationFrame: typeof prevRaf }).requestAnimationFrame =
      prevRaf
  }
})

test('P1 #5, P2 #1, P2 #4: UndoToast handles real-Chromium focusout relatedTarget, ignores defaultPrevented/repeat Mod+Z, supports dismiss/bounded eviction, and QuickSummonBar triggers onCaptureUndone / skips onCaptured on queued undo', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)

  const inputEl = dom.document.createElement('input')
  const textareaEl = dom.document.createElement('textarea')
  dom.document.body.appendChild(inputEl)
  dom.document.body.appendChild(textareaEl)

  let undoCount = 0

  try {
    await act(async () => {
      root.render(
        React.createElement(UndoToast, {
          toast: {
            id: 'toast-focusout',
            label: '已记入「测试项」',
            onUndo: () => {
              undoCount += 1
            },
          },
          isMac: true,
          onDismiss: () => {},
        }),
      )
    })

    // Focus input -> keycap hidden
    await act(async () => {
      inputEl.focus()
    })
    assert.equal(container.querySelector('[data-testid="undo-toast-kbd"]'), null)

    // Simulate real Chromium focusout: document.activeElement is STILL inputEl,
    // while focusout.relatedTarget is null (blurred onto neutral canvas)
    await act(async () => {
      assert.equal(dom.document.activeElement, inputEl)
      inputEl.dispatchEvent(
        new MiniEvent('focusout', { bubbles: true, relatedTarget: null }),
      )
      await flushMicrotasks()
    })
    assert.ok(
      container.querySelector('[data-testid="undo-toast-kbd"]'),
      'Real-Chromium focusout with relatedTarget=null must restore Mod+Z keycap',
    )

    // Focusout transitioning to another editable element (relatedTarget = textarea) keeps keycap hidden
    await act(async () => {
      inputEl.dispatchEvent(
        new MiniEvent('focusout', { bubbles: true, relatedTarget: textareaEl }),
      )
      await flushMicrotasks()
    })
    assert.equal(
      container.querySelector('[data-testid="undo-toast-kbd"]'),
      null,
      'focusout into textarea must keep keycap suppressed',
    )

    // Restore neutral focus and test P2 #4: defaultPrevented & repeat guards
    await act(async () => {
      dom.document.body.focus()
    })
    await act(async () => {
      const repeatEv = new MiniKeyboardEvent('keydown', {
        key: 'z',
        metaKey: true,
        repeat: true,
      })
      dom.window.dispatchEvent(repeatEv)
      assert.equal(repeatEv.defaultPrevented, false)
    })
    assert.equal(undoCount, 0, 'Repeated Mod+Z keydown must be ignored')

    await act(async () => {
      const preventedEv = new MiniKeyboardEvent('keydown', {
        key: 'z',
        metaKey: true,
      })
      preventedEv.preventDefault()
      dom.window.dispatchEvent(preventedEv)
    })
    assert.equal(undoCount, 0, 'Already defaultPrevented Mod+Z must be ignored')

    // P2 #1: QueuedCaptureUndoController dismiss + bounded eviction
    const ctrl = createQueuedCaptureUndoController(2)
    let queuedRemoteFired = 0
    ctrl.registerPending('req_1', { onPerformRemoteUndo: () => {} })
    ctrl.registerPending('req_2', {
      onPerformRemoteUndo: () => {
        queuedRemoteFired += 1
      },
    })
    // Queue req_2, then dismiss both req_1 and req_2
    await ctrl.requestUndo('req_2')
    ctrl.dismiss('req_1')
    ctrl.dismiss('req_2')
    assert.equal(ctrl.hasPending('req_1'), false, 'dismiss must evict non-queued entry')
    assert.equal(
      ctrl.hasPending('req_2'),
      true,
      'dismiss must NOT drop an in-flight queued undo',
    )
    // Add two more entries -> capacity=2 evicts non-queued req_3 before queued req_2
    ctrl.registerPending('req_3', { onPerformRemoteUndo: () => {} })
    ctrl.registerPending('req_4', { onPerformRemoteUndo: () => {} })
    assert.equal(ctrl.hasPending('req_2'), true)
    assert.equal(ctrl.hasPending('req_3'), false)
    assert.equal(ctrl.hasPending('req_4'), true)
    await ctrl.resolveCreated('req_2', { nodeId: 'local', workId: 'wrk_2' as WorkId })
    assert.equal(queuedRemoteFired, 1)

    // P1 #5: QuickSummonBar skips onCaptured when queued undo executes and calls onCaptureUndone / onCaptureUndoError
    let resolveCreate:
      | ((res: {
          ok: true
          result: {
            ok: true
            outcome: 'created'
            work: WorkRecordDto
            card: never
            verdict: never
            stage1Matches: []
          }
        }) => void)
      | null = null
    let remoteUndoOk = true
    const capturedIds: string[] = []
    const undoneIds: string[] = []
    const undoErrors: string[] = []
    const emitted: Array<{ id: string; onUndo: () => void }> = []
    const barUndoCtrl = createQueuedCaptureUndoController()
    const hosts = [makeHost('local', '本机', 'online', [{ project: 'metis', cwd: '/repo/metis' }])]
    const bridge = createStubBridge({
      createWork: () =>
        new Promise((resolve) => {
          resolveCreate = resolve as typeof resolveCreate
        }),
      performWorkAction: async () => ({ ok: remoteUndoOk }),
    })

    await act(async () => {
      root.render(
        React.createElement(QuickSummonBar, {
          open: true,
          bridge,
          hosts,
          activeNodeId: 'local',
          captureUndoController: barUndoCtrl,
          createClientRequestId: () => 'fc_undo_refresh',
          onClose: () => {},
          onEmitUndoToast: (item) => emitted.push(item),
          onCaptured: (p) => capturedIds.push(p.clientRequestId),
          onCaptureUndone: (p) => undoneIds.push(p.clientRequestId),
          onCaptureUndoError: (p) => undoErrors.push(p.error),
        }),
      )
    })

    const qsInput = container.querySelector('[data-testid="quick-summon-input"]')!
    await act(async () => {
      setInputValue(qsInput, '触发排队撤销刷新')
      dispatchKey(qsInput, { key: 'Enter' })
    })
    await act(async () => {
      emitted[0]!.onUndo()
      await flushMicrotasks()
    })
    await act(async () => {
      resolveCreate?.({
        ok: true,
        result: {
          ok: true,
          outcome: 'created',
          work: makeWorkRecord('wrk_q1', '触发排队撤销刷新', 'metis'),
          card: {} as never,
          verdict: {} as never,
          stage1Matches: [],
        },
      })
      await flushMicrotasks(10)
    })
    assert.deepEqual(
      capturedIds,
      [],
      'onCaptured must be skipped when queued undo already executed',
    )
    assert.deepEqual(undoneIds, ['fc_undo_refresh'])
    assert.deepEqual(undoErrors, [])

    // Remote undo failure surfaces onCaptureUndoError
    remoteUndoOk = false
    await act(async () => {
      root.render(
        React.createElement(QuickSummonBar, {
          open: true,
          bridge,
          hosts,
          activeNodeId: 'local',
          captureUndoController: barUndoCtrl,
          createClientRequestId: () => 'fc_undo_fail',
          onClose: () => {},
          onEmitUndoToast: (item) => emitted.push(item),
          onCaptured: (p) => capturedIds.push(p.clientRequestId),
          onCaptureUndone: (p) => undoneIds.push(p.clientRequestId),
          onCaptureUndoError: (p) => undoErrors.push(p.error),
        }),
      )
    })
    const qsInput2 = container.querySelector('[data-testid="quick-summon-input"]')!
    await act(async () => {
      setInputValue(qsInput2, '远端撤销失败场景')
      dispatchKey(qsInput2, { key: 'Enter' })
    })
    await act(async () => {
      emitted[1]!.onUndo()
      await flushMicrotasks()
    })
    await act(async () => {
      resolveCreate?.({
        ok: true,
        result: {
          ok: true,
          outcome: 'created',
          work: makeWorkRecord('wrk_q2', '远端撤销失败场景', 'metis'),
          card: {} as never,
          verdict: {} as never,
          stage1Matches: [],
        },
      })
      await flushMicrotasks(10)
    })
    assert.equal(undoErrors.length, 1)
    assert.deepEqual(findBannedJargon(undoErrors[0]!), [])
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }
})

test('P2 #2: QuickSummonBar preserves user mode within 60 s TTL, skips focus restore on ask submit, and registers Mod+1/2/3 commands for ShortcutSheet', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const { KeyboardProvider } = await import('../renderer/keyboard/context.tsx')
  const { ShortcutSheet } = await import('../renderer/components/ShortcutSheet.tsx')
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)

  const priorBtn = dom.document.createElement('button')
  priorBtn.textContent = 'Prior'
  dom.document.body.appendChild(priorBtn)
  priorBtn.focus()

  let clock = 50_000
  const hosts = [makeHost('local', '本机', 'online', [{ project: 'metis', cwd: '/repo/metis' }])]
  const bridge = createStubBridge()
  const closeCalls: Array<{ skipRestoreFocus?: boolean } | undefined> = []
  const askSubmits: string[] = []
  let openState = true
  let initialModeProp: 'capture' | 'dispatch' | 'ask' | undefined = undefined
  let sheetOpen = false

  const renderTree = async () => {
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(QuickSummonBar, {
            open: openState,
            initialMode: initialModeProp,
            bridge,
            hosts,
            activeNodeId: 'local',
            nowMs: () => clock,
            isMac: true,
            onClose: (opts) => {
              closeCalls.push(opts)
              openState = false
            },
            onSubmitAsk: (p) => {
              askSubmits.push(p.question)
            },
          }),
          React.createElement(ShortcutSheet, {
            open: sheetOpen,
            onClose: () => {
              sheetOpen = false
            },
          }),
        ),
      )
      await flushMicrotasks()
    })
  }

  try {
    await renderTree()
    const input = container.querySelector('[data-testid="quick-summon-input"]')!
    // Switch mode to dispatch and type draft
    await act(async () => {
      dispatchKey(input, { key: '2', metaKey: true })
      setInputValue(input, '保留模式草稿')
    })
    assert.equal(
      container.querySelector('[data-testid="quick-summon-bar"]')!.getAttribute('data-mode'),
      'dispatch',
    )

    // Esc close and reopen within 60 s without explicit initialMode -> mode AND draft preserved
    await act(async () => {
      dispatchKey(input, { key: 'Escape' })
    })
    await renderTree()
    clock += 20_000
    openState = true
    await renderTree()
    assert.equal(
      container.querySelector('[data-testid="quick-summon-bar"]')!.getAttribute('data-mode'),
      'dispatch',
      'User mode must be preserved within 60 s draft TTL when reopened without explicit mode override',
    )
    assert.equal(
      container.querySelector('[data-testid="quick-summon-input"]')!.value,
      '保留模式草稿',
    )

    // Explicit initialMode override (e.g. + 记一笔) overrides preserved mode
    openState = false
    await renderTree()
    initialModeProp = 'capture'
    openState = true
    await renderTree()
    assert.equal(
      container.querySelector('[data-testid="quick-summon-bar"]')!.getAttribute('data-mode'),
      'capture',
    )

    // Verify ShortcutSheet lists registered QuickSummon Mod+1/2/3 commands
    sheetOpen = true
    await renderTree()
    const sheetText = container.querySelector('.shortcut-sheet')!.textContent
    assert.ok(sheetText.includes('随手唤起：记一笔'))
    assert.ok(sheetText.includes('随手唤起：派后台'))
    assert.ok(sheetText.includes('随手唤起：随便问'))
    sheetOpen = false
    await renderTree()

    // Ask submit passes { skipRestoreFocus: true } so focus is not stolen back from SidecarAskPane
    const askInput = container.querySelector('[data-testid="quick-summon-input"]')!
    await act(async () => {
      dispatchKey(askInput, { key: '3', metaKey: true })
      setInputValue(askInput, '直接转便签问答')
      dispatchKey(askInput, { key: 'Enter' })
    })
    assert.deepEqual(askSubmits, ['直接转便签问答'])
    assert.deepEqual(closeCalls[closeCalls.length - 1], { skipRestoreFocus: true })
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }
})

test('P1 #6: executeGoalScopedHandoff aborts with warning toast and NEVER clobbers draft when createSession fails or throws', async () => {
  const { executeGoalScopedHandoff } = await import('../renderer/App.tsx')

  const sourceSession = {
    id: 's-old',
    title: '旧会话',
    hostId: 'node-1',
    hostName: '本机',
    isRemote: false,
    project: 'metis',
    cwd: '/repo/metis',
    status: 'idle' as const,
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: '刚刚',
    updatedAtMs: 1,
    telemetry: {
      hostName: '本机',
      branch: 'main',
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 88,
      contextTokens: '120k',
    },
  }

  const req = {
    sourceSession,
    linkedWork: null,
    handoffPrompt: '目标级交接正文',
  }

  // Case 1: createSession returns null -> failure toast, draft untouched
  const drafts1: string[] = []
  const failures1: string[] = []
  const ok1 = await executeGoalScopedHandoff({
    req,
    bridge: { createSession: async () => null },
    onPreparedDraft: (p) => drafts1.push(p),
    onSuccess: () => {},
    onFailure: (msg) => failures1.push(msg),
  })
  assert.equal(ok1, false)
  assert.deepEqual(drafts1, [], 'Must NOT overwrite draft when createSession returns null')
  assert.equal(failures1.length, 1)
  assert.deepEqual(findBannedJargon(failures1[0]!), [])

  // Case 2: createSession rejects -> failure toast, draft untouched
  const drafts2: string[] = []
  const failures2: string[] = []
  const ok2 = await executeGoalScopedHandoff({
    req,
    bridge: {
      createSession: async () => {
        throw new Error('节点已断开')
      },
    },
    onPreparedDraft: (p) => drafts2.push(p),
    onSuccess: () => {},
    onFailure: (msg) => failures2.push(msg),
  })
  assert.equal(ok2, false)
  assert.deepEqual(drafts2, [], 'Must NOT overwrite draft when createSession throws')
  assert.ok(failures2[0]!.includes('节点已断开'))

  // Case 3: createSession succeeds -> sets draft & focuses composer
  const drafts3: string[] = []
  const successes3: string[] = []
  let focused = 0
  const ok3 = await executeGoalScopedHandoff({
    req,
    bridge: {
      createSession: async () => ({ ...sourceSession, id: 'draft:new-1', isDraft: true }),
    },
    onPreparedDraft: (p) => drafts3.push(p),
    onFocusComposer: () => {
      focused += 1
    },
    onSuccess: (msg) => successes3.push(msg),
    onFailure: () => {
      assert.fail('Should not fail when session creation succeeds')
    },
  })
  assert.equal(ok3, true)
  assert.deepEqual(drafts3, ['目标级交接正文'])
  assert.equal(focused, 1)
  assert.equal(successes3.length, 1)
})

// ---------------------------------------------------------------------------
// QuickSummonBar / SidecarAskPane image attachments (reuse composer pipeline)
// ---------------------------------------------------------------------------

const INPUT_IMAGE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

test('Input image helpers reuse the composer media pipeline and validate persisted sidecar attachments', async () => {
  const {
    extractImageFilesFromClipboard,
    composerAttachmentsToPromptImages,
    parseMessageImageAttachments,
    MessageImageAttachments,
  } = await import('../renderer/components/InputImageAttachments.tsx')

  const pngFile = new File(
    [Buffer.from(INPUT_IMAGE_PNG_BASE64, 'base64')],
    'shot.png',
    { type: 'image/png' },
  )
  const textFile = new File(['hello'], 'notes.txt', { type: 'text/plain' })

  const pasted = extractImageFilesFromClipboard({
    items: [
      { kind: 'file', getAsFile: () => pngFile },
      { kind: 'file', getAsFile: () => textFile },
      { kind: 'string', getAsFile: () => null },
    ],
    files: [pngFile, textFile],
  })
  assert.equal(pasted.length, 1, 'clipboard extraction must keep only image files')
  assert.equal(pasted[0]!.name, 'shot.png')
  assert.equal(
    extractImageFilesFromClipboard({
      items: [{ kind: 'file', getAsFile: () => textFile }],
    }).length,
    0,
  )

  const mapped = composerAttachmentsToPromptImages([
    {
      id: 'img-1',
      kind: 'image',
      label: 'shot.png',
      fileName: 'shot.png',
      mediaType: 'image/png',
      dataBase64: INPUT_IMAGE_PNG_BASE64,
      previewUrl: `data:image/png;base64,${INPUT_IMAGE_PNG_BASE64}`,
    },
    {
      id: 'file-1',
      kind: 'uploaded_file',
      label: 'notes.txt',
      fileName: 'notes.txt',
      mediaType: 'text/plain',
      dataBase64: 'aGVsbG8=',
    },
    {
      id: 'img-empty',
      kind: 'image',
      label: 'empty.png',
      mediaType: 'image/png',
    },
  ])
  assert.deepEqual(mapped, [
    {
      type: 'image',
      mediaType: 'image/png',
      data: INPUT_IMAGE_PNG_BASE64,
      name: 'shot.png',
    },
  ])

  const parsed = parseMessageImageAttachments({
    attachments: [
      {
        type: 'image',
        mediaType: 'image/png',
        data: INPUT_IMAGE_PNG_BASE64,
        name: 'dot.png',
      },
      { type: 'image', mediaType: 'image/svg+xml', data: 'AAAA' },
      { type: 'file', mediaType: 'text/plain', data: 'aGVsbG8=' },
    ],
  })
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0]!.name, 'dot.png')

  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)
  try {
    await act(async () => {
      root.render(
        React.createElement(MessageImageAttachments, {
          meta: {
            attachments: [
              {
                type: 'image',
                mediaType: 'image/png',
                data: INPUT_IMAGE_PNG_BASE64,
                name: 'dot.png',
              },
            ],
          },
          testId: 'msg-images',
        }),
      )
    })
    const tray = container.querySelector('[data-testid="msg-images"]')
    assert.ok(tray, 'valid persisted attachments must render a thumbnail tray')
    const img = container.querySelector('img')
    assert.ok(img)
    assert.equal(img.getAttribute('alt'), 'dot.png')
    assert.ok(
      img.getAttribute('src')?.startsWith('data:image/png;base64,'),
      'thumbnail must use a safe raster data URL',
    )

    await act(async () => {
      root.render(
        React.createElement(MessageImageAttachments, {
          meta: {
            attachments: [
              { type: 'image', mediaType: 'image/png', data: 'bad!!' },
            ],
          },
          testId: 'msg-images',
        }),
      )
    })
    assert.equal(
      container.querySelector('[data-testid="msg-images"]'),
      null,
      'malformed persisted image meta must be dropped',
    )
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }
})

test('QuickSummonBar accepts image attachments in capture (media artifact), dispatch, and ask modes, plus capability-gated isolation & planFirst', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)

  const dispatchCalls: Array<{ nodeId: string; req: WorkDispatchRequest }> = []
  const captureActionCalls: Array<{ nodeId: string; req: unknown }> = []
  const askPayloads: unknown[] = []
  const bridge = createStubBridge({
    createWork: async (_nodeId, req) => ({
      ok: true,
      result: {
        ok: true,
        outcome: 'created',
        work: makeWorkRecord('wrk_cap_img_1', req.title, req.projectKey ?? null),
        card: {} as never,
        verdict: { decision: 'distinct', reason: 'fast_capture' },
        stage1Matches: [],
      },
    }),
    performWorkAction: async (nodeId, req) => {
      captureActionCalls.push({ nodeId, req })
      return { ok: true }
    },
    dispatchWork: async (nodeId, req) => {
      dispatchCalls.push({ nodeId, req })
      return {
        ok: true,
        data: {
          ok: true,
          work: makeWorkRecord('wrk_img_1', req.title, req.projectKey ?? null),
          run: {
            id: 'run_img_1',
            workId: 'wrk_img_1' as WorkId,
            kind: 'execute',
            executorId: 'sess_img_1',
            status: 'running',
            inputsDelivered: 1,
            inputsRead: 0,
            spawnsUsed: 0,
            contextWatermark: 0,
            summary: req.title,
            startedAt: '2026-12-26T00:00:00.000Z',
            endedAt: null,
          },
          sessionId: 'sess_img_1',
          cwd: req.cwd,
        },
      }
    },
  })

  const hosts: HostNode[] = [
    makeHost('local', '本机工作站', 'online', [
      { project: 'metis', cwd: '/repo/metis' },
    ]),
  ]

  async function selectImage(file: File): Promise<void> {
    const attachInput = container.querySelector(
      '[data-testid="quick-summon-attach-image-btn-input"]',
    )!
    assert.ok(attachInput, 'hidden image file input must render')
    await act(async () => {
      ;(attachInput as unknown as { files: File[] }).files = [file]
      attachInput.dispatchEvent(
        new MiniEvent('change', { bubbles: true, cancelable: true }),
      )
      await flushMicrotasks(10)
      await new Promise((r) => setTimeout(r, 0))
      await flushMicrotasks(10)
    })
  }

  try {
    await act(async () => {
      root.render(
        React.createElement(QuickSummonBar, {
          open: true,
          bridge,
          hosts,
          activeNodeId: 'local',
          activeWorkspace: {
            hostId: 'local',
            project: 'metis',
            cwd: '/repo/metis',
          },
          onClose: () => {},
          onSubmitAsk: (payload) => {
            askPayloads.push(payload)
          },
        }),
      )
    })

    const bar = container.querySelector('[data-testid="quick-summon-bar"]')!
    const attachInput = container.querySelector(
      '[data-testid="quick-summon-attach-image-btn-input"]',
    )
    assert.ok(attachInput, 'hidden image file input must render')
    assert.equal(
      attachInput.getAttribute('accept'),
      'image/png,image/jpeg,image/webp,image/gif',
    )
    assert.ok(
      container.querySelector('[data-testid="quick-summon-attach-image-btn"]'),
      'QuickSummonBar must expose an image attach button',
    )

    const pngFile = new File(
      [Buffer.from(INPUT_IMAGE_PNG_BASE64, 'base64')],
      'shot.png',
      { type: 'image/png' },
    )
    await selectImage(pngFile)

    const tray = container.querySelector('[data-testid="quick-summon-image-tray"]')
    assert.ok(tray, 'selected image must appear in the attachment tray')
    const thumb = (tray as unknown as MiniElement).querySelector('img')
    assert.ok(thumb)
    assert.ok(thumb.getAttribute('src')?.startsWith('data:image/png;base64,'))

    let input = container.querySelector('[data-testid="quick-summon-input"]')!
    await act(async () => {
      setInputValue(input, '按截图修复问题')
    })
    let submitBtn = container.querySelector(
      '[data-testid="quick-summon-submit-btn"]',
    )!
    assert.equal(bar.getAttribute('data-mode'), 'capture')
    assert.equal(
      submitBtn.disabled,
      false,
      'capture mode now allows submitting with image attachments as media artifacts',
    )
    assert.equal(
      container.querySelector('[data-testid="quick-summon-image-mode-hint"]'),
      null,
      'capture mode no longer shows image block hint',
    )

    // Submit in capture mode -> creates work and attaches media artifact
    await act(async () => {
      submitBtn.click()
      await flushMicrotasks(15)
    })
    assert.equal(captureActionCalls.length, 1)
    assert.equal((captureActionCalls[0]!.req as { action: string }).action, 'add_artifact')
    assert.equal(
      (captureActionCalls[0]!.req as { artifact: { kind: string } }).artifact.kind,
      'media',
    )

    // Re-attach image and switch to dispatch: verify isolation toggle is hidden on non-git folder & planFirst forwards cleanly
    await selectImage(pngFile)
    input = container.querySelector('[data-testid="quick-summon-input"]')!
    await act(async () => {
      setInputValue(input, '按截图修复问题')
      dispatchKey(input, { key: '2', ctrlKey: true })
    })
    assert.equal(
      container.querySelector('[data-testid="quick-summon-bar"]')!.getAttribute('data-mode'),
      'dispatch',
    )
    assert.equal(
      container.querySelector('[data-testid="quick-summon-worktree-toggle"]'),
      null,
      'QuickSummonBar must not render isolated checkout toggle',
    )
    const startPlanBtn = container.querySelector(
      '[data-testid="quick-summon-start-mode-plan"]',
    )!
    assert.ok(startPlanBtn, 'dispatch mode must expose 先出方案 start-mode radio')
    assert.equal(startPlanBtn.getAttribute('aria-checked'), 'true')
    submitBtn = container.querySelector(
      '[data-testid="quick-summon-submit-btn"]',
    )!
    assert.equal(submitBtn.disabled, false)
    await act(async () => {
      submitBtn.click()
      await flushMicrotasks(10)
    })
    assert.equal(dispatchCalls.length, 1)
    const sent = dispatchCalls[0]!
    assert.equal(sent.nodeId, 'local')
    assert.equal(sent.req.prompt, '按截图修复问题')
    assert.equal(sent.req.roleId, 'planner')
    assert.equal(sent.req.isolation, 'in_place')
    assert.equal(sent.req.planFirst, true)
    assert.deepEqual(sent.req.attachments, [
      {
        type: 'image',
        mediaType: 'image/png',
        data: INPUT_IMAGE_PNG_BASE64,
        name: 'shot.png',
      },
    ])
    assert.equal(
      container.querySelector('[data-testid="quick-summon-image-tray"]'),
      null,
      'successful dispatch must clear attachments',
    )

    // Attach again in ask mode and verify the handoff payload carries images.
    await selectImage(pngFile)
    input = container.querySelector('[data-testid="quick-summon-input"]')!
    input.focus()
    await act(async () => {
      dispatchKey(input, { key: '3', ctrlKey: true })
    })
    input = container.querySelector('[data-testid="quick-summon-input"]')!
    await act(async () => {
      setInputValue(input, '这张图是什么？')
      await flushMicrotasks()
    })
    assert.equal(
      container.querySelector('[data-testid="quick-summon-bar"]')!.getAttribute('data-mode'),
      'ask',
    )
    const askBtn = container.querySelector(
      '[data-testid="quick-summon-submit-btn"]',
    )!
    assert.ok(
      container.querySelector('[data-testid="quick-summon-image-tray"]'),
      'second attachment should appear before ask submit',
    )
    assert.equal(input.value, '这张图是什么？')
    assert.equal(askBtn.disabled, false)
    await act(async () => {
      askBtn.click()
      await flushMicrotasks(10)
    })
    assert.equal(askPayloads.length, 1)
    const askSent = askPayloads[0] as {
      question: string
      attachments?: Array<{ mediaType?: string; data?: string }>
    }
    assert.equal(askSent.question, '这张图是什么？')
    assert.equal(askSent.attachments?.[0]?.mediaType, 'image/png')
    assert.equal(askSent.attachments?.[0]?.data, INPUT_IMAGE_PNG_BASE64)
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }
})

test('SidecarAskPane forwards pendingAsk image attachments and renders persisted user image thumbnails', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)

  const askCalls: SidecarAskRequest[] = []
  const attachment = {
    type: 'image' as const,
    mediaType: 'image/png',
    data: INPUT_IMAGE_PNG_BASE64,
    name: 'dot.png',
  }
  const bridge = createStubBridge({
    askSidecar: async (_nodeId, req: SidecarAskRequest) => {
      askCalls.push(req)
      return {
        ok: true,
        data: {
          ok: true,
          accepted: true,
          thread: {
            id: 'sc_img_1',
            title: '识别图片',
            modelLabel: 'mock-vision',
            viewport: null,
            promotedWorkId: null,
            messageCount: 2,
            createdAt: '2026-12-26T00:00:00.000Z',
            updatedAt: '2026-12-26T00:00:02.000Z',
          },
          userMessage: {
            seq: 1,
            id: 'scm_u_img_1',
            threadId: 'sc_img_1',
            role: 'user',
            contentMd: req.question,
            meta: req.attachments
              ? { attachments: req.attachments }
              : {},
            createdAt: '2026-12-26T00:00:00.000Z',
          },
          turnId: 'sct_img_1',
          assistantMessageId: 'scm_a_img_1',
        },
      }
    },
    getSidecarEvents: async () => ({
      ok: true,
      supported: true,
      data: {
        ok: true,
        events: [
          {
            seq: 1,
            kind: 'completed',
            threadId: 'sc_img_1',
            turnId: 'sct_img_1',
            messageId: 'scm_a_img_1',
            contentMd: '图中是一个单像素点。',
            ts: '2026-12-26T00:00:02.000Z',
          },
        ],
        latestSeq: 1,
        activeTurnId: null,
      },
    }),
  })

  try {
    await act(async () => {
      root.render(
        React.createElement(SidecarAskPane, {
          open: true,
          nodeId: 'local',
          bridge,
          pendingAsk: {
            id: 'ask_img_1',
            question: '这张图是什么？',
            attachments: [attachment],
            includeViewport: false,
          },
          pollIntervalMs: 10,
          eventsWaitMs: 10,
          onPendingAskConsumed: () => {},
          onClose: () => {},
        }),
      )
      await flushMicrotasks(10)
    })

    assert.equal(askCalls.length, 1)
    assert.deepEqual(askCalls[0]!.attachments, [attachment])

    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
      await flushMicrotasks(10)
    })

    const pane = container.querySelector('[data-testid="sidecar-ask-pane"]')!
    assert.ok(
      pane.querySelector('[data-testid="sidecar-attach-image-btn"]'),
      'SidecarAskPane must expose an image attach button',
    )
    const userMsg = container.querySelector('[data-testid="sidecar-msg-user"]')!
    assert.ok(userMsg)
    const images = userMsg.querySelector(
      '[data-testid="sidecar-msg-images-scm_u_img_1"]',
    )
    assert.ok(images, 'persisted user image attachments must render in the sidecar transcript')
    const thumb = images.querySelector('img')
    assert.ok(thumb)
    assert.equal(thumb.getAttribute('alt'), 'dot.png')
    assert.ok(
      thumb.getAttribute('src')?.startsWith('data:image/png;base64,'),
    )
    assert.ok(
      pane.textContent?.includes('图中是一个单像素点。'),
      'assistant answer should render after streamed completion',
    )
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }
})

test('P1-5: QuickSummonBar capture mode surfaces honest onCaptureError when image attachment persistence fails', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as HTMLElement)

  const captureErrors: Array<{ error: string }> = []
  const capturedWorks: WorkRecordDto[] = []
  const bridge = createStubBridge({
    createWork: async (_nodeId, req) => ({
      ok: true,
      result: {
        ok: true,
        outcome: 'created',
        work: makeWorkRecord('wrk_cap_fail_img', req.title, req.projectKey ?? null),
        card: {} as never,
        verdict: { decision: 'distinct', reason: 'fast_capture' },
        stage1Matches: [],
      },
    }),
    performWorkAction: async () => ({
      ok: false,
      error: 'storage quota exceeded',
    }),
  })

  const hosts: HostNode[] = [
    makeHost('local', '本机工作站', 'online', [
      { project: 'metis', cwd: '/repo/metis' },
    ]),
  ]

  try {
    await act(async () => {
      root.render(
        React.createElement(QuickSummonBar, {
          open: true,
          bridge,
          hosts,
          activeNodeId: 'local',
          activeWorkspace: {
            hostId: 'local',
            project: 'metis',
            cwd: '/repo/metis',
          },
          onClose: () => {},
          onCaptured: ({ work }) => {
            capturedWorks.push(work)
          },
          onCaptureError: ({ error }) => {
            captureErrors.push({ error })
          },
        }),
      )
      await flushMicrotasks(6)
    })

    // Attach 1 PNG image
    const attachInput = container.querySelector(
      '[data-testid="quick-summon-attach-image-btn-input"]',
    )!
    const pngFile = new File(
      [Buffer.from(INPUT_IMAGE_PNG_BASE64, 'base64')],
      'fail.png',
      { type: 'image/png' },
    )
    await act(async () => {
      ;(attachInput as unknown as { files: File[] }).files = [pngFile]
      attachInput.dispatchEvent(
        new MiniEvent('change', { bubbles: true, cancelable: true }),
      )
      await flushMicrotasks(10)
      await new Promise((r) => setTimeout(r, 0))
      await flushMicrotasks(10)
    })

    // Type title and submit in capture mode
    const input = container.querySelector('[data-testid="quick-summon-input"]')!
    await act(async () => {
      setInputValue(input, '带失败图片的随手记')
      await flushMicrotasks(4)
    })
    const submitBtn = container.querySelector(
      '[data-testid="quick-summon-submit-btn"]',
    )!
    await act(async () => {
      submitBtn.click()
      await flushMicrotasks(12)
      await new Promise((r) => setTimeout(r, 0))
      await flushMicrotasks(12)
    })

    assert.equal(capturedWorks.length, 1, 'created work must still invoke onCaptured')
    assert.equal(
      captureErrors.length,
      1,
      'failed add_artifact must invoke onCaptureError instead of silently dropping image',
    )
    assert.ok(
      captureErrors[0]!.error.includes('1 张图片附件保存失败'),
      `expected honest attachment failure message, got: ${captureErrors[0]!.error}`,
    )
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }
})

test('Stream C: QuickSummonBar 2-option start mode sends explorer/planFirst:false/in_place for 只读调研 and zero isolation toggle on git repos', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const { QuickSummonBar } = await import(
    '../renderer/components/QuickSummonBar.tsx'
  )

  const dispatchCalls: Array<{ nodeId: string; req: WorkDispatchRequest }> = []
  const hosts: HostNode[] = [
    {
      id: 'local',
      name: 'Local',
      isLocal: true,
      status: 'online',
      endpoint: 'local',
      projects: ['metis'],
      workspaceEntries: [
        {
          id: 'ws-metis',
          project: 'metis',
          cwd: '/repo/metis',
          isGitRepo: true,
          branch: 'main',
        },
      ],
      pendingCount: 0,
      runningCount: 0,
    },
  ]
  const bridge = createStubBridge({
    dispatchWork: async (nodeId, req) => {
      dispatchCalls.push({ nodeId, req })
      return {
        ok: true,
        data: {
          ok: true,
          work: {
            id: 'wrk_research_1' as WorkId,
            title: req.title,
            summary: req.prompt ?? req.title,
            livingSpec: '',
            status: 'active',
            cadence: 'once',
            cadenceState: {},
            autonomy: 'observe',
            prototypeMode: false,
            workspaceMountId: null,
            projectKey: 'metis',
            acceptance: [],
            anchors: [],
            traits: { researchOnly: true },
            priorityScore: 50,
            ttlAt: null,
            revision: 1,
            createdAt: '2026-12-27T00:00:00Z',
            updatedAt: '2026-12-27T00:00:00Z',
          },
          run: {
            id: 'run_res_1',
            workId: 'wrk_research_1' as WorkId,
            kind: 'ask',
            executorId: 'ses-res-1',
            status: 'running',
            inputsDelivered: 1,
            inputsRead: 0,
            spawnsUsed: 0,
            contextWatermark: 0,
            summary: req.title,
            stage: 'active',
            startedAt: '2026-12-27T00:00:00Z',
            endedAt: null,
          },
          sessionId: 'ses-res-1',
          cwd: '/repo/metis',
        },
      }
    },
  })

  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  try {
    await act(async () => {
      root.render(
        React.createElement(QuickSummonBar, {
          open: true,
          initialMode: 'dispatch',
          bridge,
          hosts,
          activeNodeId: 'local',
          isMac: false,
          onClose: () => {},
        }),
      )
    })

    // Even on a git repo, QuickSummonBar must NOT expose createWorktree or orchestrator direct execute
    assert.equal(
      container.querySelector('[data-testid="quick-summon-worktree-toggle"]'),
      null,
    )
    assert.equal(
      container.querySelector('[data-testid="quick-summon-role-select"]'),
      null,
    )
    const footerHint = container.querySelector('.qs-footer-hint')?.textContent ?? ''
    assert.ok(footerHint.includes('Ctrl+1/2/3'))
    assert.ok(!footerHint.includes('Tab'))

    // Select 只读调研 radio
    const researchRadio = container.querySelector(
      '[data-testid="quick-summon-start-mode-research"]',
    )!
    assert.ok(researchRadio)
    await act(async () => {
      researchRadio.click()
    })
    assert.equal(researchRadio.getAttribute('aria-checked'), 'true')

    const input = container.querySelector('[data-testid="quick-summon-input"]')!
    await act(async () => {
      setInputValue(input, '调研认证模块的鉴权链路')
    })
    const submitBtn = container.querySelector(
      '[data-testid="quick-summon-submit-btn"]',
    )!
    await act(async () => {
      submitBtn.click()
      await flushMicrotasks()
    })

    assert.equal(dispatchCalls.length, 1)
    assert.equal(dispatchCalls[0]!.req.roleId, 'explorer')
    assert.equal(dispatchCalls[0]!.req.planFirst, false)
    assert.equal(dispatchCalls[0]!.req.isolation, 'in_place')
    assert.equal(dispatchCalls[0]!.req.createWorktree, undefined)
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }
})

test('Stream C: ThreadHeader renders 4-layer Work breadcrumb on drafts (0ms unbind) and role badges in sibling switcher', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const { MetisBridgeContext } = await import('../renderer/bridge/context.tsx')
  const { KeyboardProvider } = await import('../renderer/keyboard/context.tsx')
  const { ThreadHeader } = await import(
    '../renderer/components/ThreadHeader.tsx'
  )

  const work: WorkRecordDto = {
    id: 'wrk_draft_1' as WorkId,
    title: '认证链路重构',
    summary: '梳理鉴权入口',
    livingSpec: '## 方案\n统一 token 校验',
    status: 'shaping',
    cadence: 'once',
    cadenceState: {},
    autonomy: 'observe',
    prototypeMode: false,
    workspaceMountId: null,
    projectKey: 'metis',
    acceptance: ['单测通过'],
    anchors: [],
    traits: {},
    priorityScore: 60,
    ttlAt: null,
    revision: 2,
    createdAt: '2026-12-27T00:00:00Z',
    updatedAt: '2026-12-27T00:00:00Z',
  }

  let unboundCalls = 0
  const draftSession = {
    id: 'draft:local:ws-metis',
    isDraft: true,
    pendingWorkId: work.id,
    title: '新会话',
    hostId: 'local',
    hostName: 'Local',
    isRemote: false,
    project: 'metis',
    cwd: '/repo/metis',
    branch: 'main',
    status: 'idle' as const,
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: '草稿',
    roleId: 'planner',
    telemetry: {
      hostName: 'Local',
      branch: 'main',
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: '',
    },
  }
  const peerPlannerSession = {
    ...draftSession,
    id: 'ses-peer-plan',
    isDraft: false,
    pendingWorkId: undefined,
    workId: work.id,
    title: '立项规划会话',
    roleId: 'planner',
  }
  const peerSession = {
    ...draftSession,
    id: 'ses-peer-orch',
    isDraft: false,
    pendingWorkId: undefined,
    workId: work.id,
    title: '执行主会话',
    roleId: 'orchestrator',
  }
  const snapshot = {
    fixture: 'normal',
    isLiveMode: false,
    zoomFactor: 1,
    themePreference: 'light',
    defaultDensity: 'standard',
    hiddenHostIds: [],
    effortByModel: {},
    modelCatalogByNode: {},
    providersByNode: {},
    mcpServersByNode: {},
    mcpCatalogByNode: {},
    externalEnginesByNode: {},
    quotaByNodeSource: {},
    hosts: [
      {
        id: 'local',
        name: 'Local',
        isLocal: true,
        status: 'online',
        endpoint: 'local',
        projects: ['metis'],
        pendingCount: 0,
        runningCount: 0,
      },
    ],
    sessions: [peerPlannerSession, peerSession],
    draftSession,
    activeSessionId: draftSession.id,
    activeWorkspace: { hostId: 'local', project: 'metis', cwd: '/repo/metis' },
    messagesBySession: {},
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
    queuedMessagesBySession: {},
    workItems: [],
    workByNode: {
      local: {
        status: 'ready',
        works: [work],
        bridge: {
          ok: true,
          nodes: [],
          clusters: [],
          feed: [],
          pendingInteractions: [],
          sessionBindings: {
            [peerPlannerSession.id]: work.id,
            [peerSession.id]: work.id,
          },
          telemetry: {
            runningSessions: 0,
            pendingApprovals: 0,
            pendingQuestions: 0,
            activeWorks: 1,
            reviewWorks: 0,
            blockedWorks: 0,
          },
        },
      },
    },
    identityFingerprint: 'fp',
    hubUrl: '',
    hubConnected: false,
    directNodes: [],
    settingsByNode: {},
    terminals: [],
    gitStatusByCwd: {},
    worktreesByRepo: {},
  } as unknown as DesktopSnapshot

  const bridge = createStubBridge({})
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  try {
    const { TopBar } = await import('../renderer/components/TopBar.tsx')
    let detachedDraftId: string | null = null
    let selectedSiblingId: string | null = null
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge, snapshot, mode: 'mock' } },
          React.createElement(
            KeyboardProvider,
            null,
            React.createElement(TopBar, {
              snapshot,
              activeSession: draftSession,
              activeNodeId: 'local',
              canvasMode: 'session',
              sidebarOpen: true,
              diffPanelOpen: false,
              terminalOpen: false,
              onToggleSidebar: () => {},
              onToggleDiffPanel: () => {},
              onToggleTerminal: () => {},
              onOpenCommandPalette: () => {},
              onSelectAttentionSession: () => {},
              onSelectSession: (sid) => {
                selectedSiblingId = sid
              },
              onDetachDraftWork: (sid) => {
                detachedDraftId = sid
              },
            }),
          ),
        ),
      )
    })

    // Draft session MUST render the linked work breadcrumb & unbind [×] button in global TopBar
    const workBtn = container.querySelector('[data-testid="topbar-crumb-work"]')
    assert.ok(workBtn, 'draft session bound to pendingWorkId must show Work breadcrumb in TopBar')
    assert.ok(workBtn.textContent?.includes('认证链路重构'))
    const unbindBtn = container.querySelector('[data-testid="topbar-crumb-detach-work"]')!
    assert.ok(unbindBtn, 'draft Work breadcrumb must expose 0ms unbind [×]')
    await act(async () => {
      unbindBtn.click()
    })
    assert.equal(detachedDraftId, draftSession.id)

    // Re-render on materialized session to verify sibling switcher popover in TopBar › separator
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge, snapshot, mode: 'mock' } },
          React.createElement(
            KeyboardProvider,
            null,
            React.createElement(TopBar, {
              snapshot,
              activeSession: peerPlannerSession,
              activeNodeId: 'local',
              canvasMode: 'session',
              sidebarOpen: true,
              diffPanelOpen: false,
              terminalOpen: false,
              onToggleSidebar: () => {},
              onToggleDiffPanel: () => {},
              onToggleTerminal: () => {},
              onOpenCommandPalette: () => {},
              onSelectAttentionSession: () => {},
              onSelectSession: (sid) => {
                selectedSiblingId = sid
              },
            }),
          ),
        ),
      )
    })
    const switcherTrigger = container.querySelector(
      '[data-testid="topbar-crumb-sep-session"]',
    )
    assert.ok(switcherTrigger, 'TopBar must render › session sibling switcher trigger')
    await act(async () => {
      switcherTrigger.click()
    })
    const popoverText = dom.document.body.textContent ?? ''
    assert.ok(popoverText.includes('任务编排'), 'sibling session switcher must display role badge')
    assert.ok(popoverText.includes('架构规划'), 'sibling session switcher must display planner role badge')
    void selectedSiblingId
    void unboundCalls
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }
})

test('Stream C: ConversationPane renders WorkStageBar on draft pendingWorkId and single-line thread-stage-ready-banner with Git isolation + handoff + dismiss', async () => {
  const dom = installMiniDom()
  const { createRoot } = await import('react-dom/client')
  const { MetisBridgeContext } = await import('../renderer/bridge/context.tsx')
  const { KeyboardProvider } = await import('../renderer/keyboard/context.tsx')
  const { ConversationPane } = await import(
    '../renderer/components/ConversationPane.tsx'
  )

  const work: WorkRecordDto = {
    id: 'wrk_ready_banner_1' as WorkId,
    title: '阶段交接与上下文胶囊',
    summary: '实现执行上下文注入与交接条',
    livingSpec: '## 方案\n执行上下文注入',
    status: 'shaping',
    cadence: 'once',
    cadenceState: {},
    autonomy: 'observe',
    prototypeMode: false,
    workspaceMountId: null,
    projectKey: 'metis',
    acceptance: ['零 XML 泄漏'],
    anchors: [],
    traits: {},
    stageReady: {
      fromStage: 'shaping',
      targetStage: 'ready',
      summary: '方案与验收清单已定稿，可移交编排执行',
      originRoleId: 'planner',
      sessionId: 'ses-planner-1',
      emittedAt: '2026-12-27T11:30:00Z',
    },
    priorityScore: 70,
    ttlAt: null,
    revision: 3,
    createdAt: '2026-12-27T00:00:00Z',
    updatedAt: '2026-12-27T11:30:00Z',
  }

  const draftSession = {
    id: 'draft:local:ws-metis',
    isDraft: true,
    pendingWorkId: work.id,
    title: '新会话',
    hostId: 'local',
    hostName: 'Local',
    isRemote: false,
    project: 'metis',
    cwd: '/repo/metis',
    branch: 'main',
    status: 'idle' as const,
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: '草稿',
    roleId: 'planner',
    telemetry: {
      hostName: 'Local',
      branch: 'main',
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: '',
    },
  }

  const handoffCalls: Array<{
    workId: string
    cwd?: string | null
    opts?: Record<string, unknown>
  }> = []
  let clearedPendingSessionId: string | null = null

  const snapshot = {
    fixture: 'normal',
    isLiveMode: false,
    zoomFactor: 1,
    themePreference: 'light',
    defaultDensity: 'standard',
    hiddenHostIds: [],
    effortByModel: {},
    modelCatalogByNode: {},
    providersByNode: {},
    mcpServersByNode: {},
    mcpCatalogByNode: {},
    externalEnginesByNode: {},
    quotaByNodeSource: {},
    hosts: [
      {
        id: 'local',
        name: 'Local',
        isLocal: true,
        status: 'online',
        endpoint: 'local',
        projects: ['metis'],
        pendingCount: 0,
        runningCount: 0,
      },
    ],
    sessions: [],
    draftSession,
    activeSessionId: draftSession.id,
    activeWorkspace: { hostId: 'local', project: 'metis', cwd: '/repo/metis' },
    messagesBySession: { [draftSession.id]: [] },
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
    queuedMessagesBySession: {},
    workItems: [],
    workByNode: {
      local: {
        status: 'ready',
        works: [work],
        bridge: {
          ok: true,
          nodes: [],
          clusters: [],
          feed: [],
          pendingInteractions: [],
          sessionBindings: {},
          telemetry: {
            runningSessions: 0,
            pendingApprovals: 0,
            pendingQuestions: 0,
            activeWorks: 0,
            reviewWorks: 0,
            blockedWorks: 0,
          },
        },
      },
    },
    identityFingerprint: 'fp',
    hubUrl: '',
    hubConnected: false,
    directNodes: [],
    settingsByNode: {},
    terminals: [],
    gitStatusByCwd: {
      'local::/repo/metis': {
        cwd: '/repo/metis',
        pathExists: true,
        isGitRepo: true,
        repoRoot: '/repo/metis',
        isWorktree: false,
        branch: 'main',
        detached: false,
        refreshedAt: Date.now(),
      },
    },
    worktreesByRepo: {},
  } as unknown as DesktopSnapshot

  const bridge = createStubBridge({
    setDraftPendingWorkId: (sid, wid) => {
      if (wid === null) clearedPendingSessionId = sid
    },
  })

  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const root = createRoot(container as unknown as Element)
  try {
    await act(async () => {
      root.render(
        React.createElement(
          MetisBridgeContext.Provider,
          { value: { bridge, snapshot, mode: 'mock' } },
          React.createElement(
            KeyboardProvider,
            null,
            React.createElement(ConversationPane, {
              snapshot,
              session: draftSession,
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
              onHandoffWorkDispatch: (w, cwd, opts) => {
                handoffCalls.push({
                  workId: w.id,
                  cwd,
                  opts: opts as Record<string, unknown>,
                })
              },
            }),
          ),
        ),
      )
    })

    // WorkStageBar renders on draft session bound to pendingWorkId
    assert.ok(
      container.querySelector('[data-testid="work-stage-bar-thread"]'),
      'draft session with pendingWorkId must render WorkStageBar(variant="thread")',
    )
    void clearedPendingSessionId

    // Single-line stage_ready banner renders with summary, Git isolation toggle, handoff button & dismiss button
    const banner = container.querySelector('[data-testid="thread-stage-ready-banner"]')!
    assert.ok(banner, 'stageReady hint must render thread-stage-ready-banner above composer')
    assert.ok(banner.textContent?.includes('方案与验收清单已定稿，可移交编排执行'))

    const isolateChip = container.querySelector(
      '[data-testid="thread-stage-ready-isolate-toggle"]',
    )!
    assert.ok(isolateChip, 'git workspace must expose default-checked 隔离分支 toggle on stage-ready banner')
    assert.equal(isolateChip.getAttribute('aria-pressed'), 'true')
    await act(async () => {
      isolateChip.click()
    })
    assert.equal(isolateChip.getAttribute('aria-pressed'), 'false')
    await act(async () => {
      isolateChip.click()
    })
    assert.equal(isolateChip.getAttribute('aria-pressed'), 'true')

    const handoffBtn = container.querySelector(
      '[data-testid="thread-stage-ready-handoff-btn"]',
    )!
    await act(async () => {
      handoffBtn.click()
    })
    assert.equal(handoffCalls.length, 1)
    assert.equal(handoffCalls[0]!.workId, work.id)
    assert.equal(handoffCalls[0]!.opts?.roleId, 'orchestrator')
    assert.equal(handoffCalls[0]!.opts?.isolation, 'isolated')
    assert.equal(handoffCalls[0]!.opts?.createWorktree, true)
    assert.equal(
      handoffCalls[0]!.opts?.handoffSummary,
      '方案与验收清单已定稿，可移交编排执行',
    )

    // Dismiss button hides banner for current emittedAt
    const dismissBtn = container.querySelector(
      '[data-testid="thread-stage-ready-dismiss-btn"]',
    )!
    await act(async () => {
      dismissBtn.click()
    })
    assert.equal(
      container.querySelector('[data-testid="thread-stage-ready-banner"]'),
      null,
    )

    // Regression (Major #3): thread-stage-ready-banner MUST NEVER render in review, done,
    // or active states, nor when targetStage is 'review', even if a stale stageReady exists!
    const staleStates: Array<{
      readonly status: WorkRecordDto['status']
      readonly targetStage: WorkRecordDto['status']
    }> = [
      { status: 'review', targetStage: 'review' },
      { status: 'done', targetStage: 'active' },
      { status: 'active', targetStage: 'review' },
      { status: 'shaping', targetStage: 'review' },
    ]
    for (const [idx, caseSpec] of staleStates.entries()) {
      const staleWork: WorkRecordDto = {
        ...work,
        status: caseSpec.status,
        stageReady: {
          fromStage: caseSpec.status,
          targetStage: caseSpec.targetStage,
          summary: `Stale banner check #${idx}`,
          originRoleId: 'orchestrator',
          sessionId: draftSession.id,
          emittedAt: `2026-12-27T11:0${idx}:00.000Z`,
        },
      }
      const staleSnapshot = {
        ...snapshot,
        workByNode: {
          ...snapshot.workByNode,
          local: {
            ...snapshot.workByNode.local!,
            works: [staleWork],
          },
        },
      } as unknown as DesktopSnapshot
      await act(async () => {
        root.render(
          React.createElement(
            MetisBridgeContext.Provider,
            { value: { bridge, snapshot: staleSnapshot, mode: 'mock' } },
            React.createElement(
              KeyboardProvider,
              null,
              React.createElement(ConversationPane, {
                snapshot: staleSnapshot,
                session: draftSession,
                activeWorkspace: staleSnapshot.activeWorkspace,
                sidebarOpen: true,
                onRenameSession: () => {},
                onToggleArchiveSession: () => {},
                onCreateSession: () => {},
                onSendPrompt: () => {},
                onStopRun: () => {},
                onResolveApproval: async () => true,
                onAnswerQuestion: async () => true,
                onReconnectHost: () => {},
                onHandoffWorkDispatch: (w, cwd, opts) => {
                  handoffCalls.push({
                    workId: w.id,
                    cwd,
                    opts: opts as Record<string, unknown>,
                  })
                },
              }),
            ),
          ),
        )
      })
      assert.equal(
        container.querySelector('[data-testid="thread-stage-ready-banner"]'),
        null,
        `thread-stage-ready-banner must be hidden when status=${caseSpec.status} targetStage=${caseSpec.targetStage}`,
      )
    }
  } finally {
    await act(async () => {
      root.unmount()
    })
    dom.restore()
  }
})
