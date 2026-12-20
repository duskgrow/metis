import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  defaultKeymap,
  history,
  historyKeymap,
  insertNewline,
} from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import {
  Annotation,
  Compartment,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  type Extension,
  type Range,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  keymap,
  placeholder as cmPlaceholder,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import {
  buildSafeImageDataUrl,
  extractClipboardFiles,
} from "../bridge/media-attachments";
import {
  collapseRangeToPastedNode,
  createPastedTextNode,
  createSentinelToken,
  detectEditorTrigger,
  expandPastedNodeInDocument,
  findSentinelTokens,
  normalizeLineEndings,
  shouldAutoCollapsePaste,
  type ComposerDocument,
  type ComposerEditorTrigger,
  type ComposerInlineNode,
} from "./composer-document";

export interface MarkdownComposerRange {
  readonly from: number;
  readonly to: number;
}

export interface MarkdownComposerSelectionInfo {
  readonly from: number;
  readonly to: number;
  readonly trigger: ComposerEditorTrigger | null;
}

export interface MarkdownComposerSubmitMeta {
  readonly modKey: boolean;
  readonly altKey: boolean;
}

export interface MarkdownComposerProps {
  readonly value: ComposerDocument;
  readonly onChange: (doc: ComposerDocument) => void;
  readonly onSubmit: (meta: MarkdownComposerSubmitMeta) => void;
  readonly onEscape?: () => void;
  readonly onKeyDown?: (event: KeyboardEvent) => boolean | void;
  readonly onSelectionChange?: (selection: MarkdownComposerSelectionInfo) => void;
  readonly onCompositionChange?: (composing: boolean) => void;
  readonly onPasteFiles?: (
    files: readonly File[],
    cursorPos: number,
  ) => void | Promise<void>;
  readonly onAutoCollapsedPaste?: (
    node: Extract<ComposerInlineNode, { kind: "pasted_text" }>,
  ) => void;
  readonly onInspectNode?: (
    node: ComposerInlineNode,
    anchorRect: DOMRect,
  ) => void;
  readonly onExpandPastedNode?: (nodeId: string) => void;
  readonly onRemoveNode?: (nodeId: string) => void;
  readonly onFocus?: () => void;
  readonly onBlur?: () => void;
  readonly onContentDOMChange?: (el: HTMLElement | null) => void;
  readonly pasteCollapseEnabled?: boolean;
  readonly spellCheck?: boolean;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly ariaLabel?: string;
  readonly dataTestId?: string;
  readonly className?: string;
  readonly createNodeId?: (prefix: string) => string;
}

export interface MarkdownComposerHandle {
  focus(): void;
  blur(): void;
  isComposing(): boolean;
  getCursorOffset(): number;
  getSelectionRange(): MarkdownComposerRange;
  insertInlineNode(
    node: ComposerInlineNode,
    replaceRange?: MarkdownComposerRange,
  ): void;
  insertText(text: string, replaceRange?: MarkdownComposerRange): void;
  expandPastedNode(nodeId: string): boolean;
  collapseSelectionToPaste(): Extract<
    ComposerInlineNode,
    { kind: "pasted_text" }
  > | null;
  removeInlineNode(nodeId: string): boolean;
  setDocument(doc: ComposerDocument, cursorOffset?: number): void;
  getDocument(): ComposerDocument;
  getContentDOM(): HTMLElement | null;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const SHIFT_PASTE_WINDOW_MS = 250;
const MAX_UNDO_ARCHIVE_SIZE = 128;

const externalSyncAnnotation = Annotation.define<boolean>();

export const setInlineNodesEffect = StateEffect.define<
  Readonly<Record<string, ComposerInlineNode>>
>();
const setWidgetsDisabledEffect = StateEffect.define<boolean>();

export const inlineNodesField = StateField.define<
  Readonly<Record<string, ComposerInlineNode>>
>({
  create() {
    return {};
  },
  update(value, tr) {
    let next = value;
    for (const effect of tr.effects) {
      if (effect.is(setInlineNodesEffect)) {
        next = effect.value;
      }
    }
    return next;
  },
});

const widgetsDisabledField = StateField.define<boolean>({
  create() {
    return false;
  },
  update(value, tr) {
    let next = value;
    for (const effect of tr.effects) {
      if (effect.is(setWidgetsDisabledEffect)) {
        next = effect.value;
      }
    }
    return next;
  },
});

interface InlineWidgetActionBridge {
  onInspect: (node: ComposerInlineNode, anchorRect: DOMRect) => void;
  onExpand: (nodeId: string) => void;
  onRemove: (nodeId: string) => void;
}

interface CallbackBag {
  onChange: (doc: ComposerDocument) => void;
  onSubmit: (meta: MarkdownComposerSubmitMeta) => void;
  onEscape?: () => void;
  onKeyDown?: (event: KeyboardEvent) => boolean | void;
  onSelectionChange?: (selection: MarkdownComposerSelectionInfo) => void;
  onCompositionChange?: (composing: boolean) => void;
  onPasteFiles?: (
    files: readonly File[],
    cursorPos: number,
  ) => void | Promise<void>;
  onAutoCollapsedPaste?: (
    node: Extract<ComposerInlineNode, { kind: "pasted_text" }>,
  ) => void;
  onInspectNode?: (node: ComposerInlineNode, anchorRect: DOMRect) => void;
  onExpandPastedNode?: (nodeId: string) => void;
  onRemoveNode?: (nodeId: string) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onContentDOMChange?: (el: HTMLElement | null) => void;
  pasteCollapseEnabled: boolean;
  disabled: boolean;
  readOnly: boolean;
  createNodeId: (prefix: string) => string;
}

function defaultCreateNodeId(prefix: string, seq: number): string {
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "") || "node";
  const rand = Math.random().toString(36).slice(2, 6);
  return `${safePrefix}-${Date.now().toString(36)}-${seq}-${rand}`;
}

function formatLineRangeLabel(startLine?: number, endLine?: number): string {
  if (startLine === undefined || !Number.isFinite(startLine)) return "";
  const s = Math.trunc(startLine);
  if (
    endLine !== undefined &&
    Number.isFinite(endLine) &&
    Math.trunc(endLine) !== s
  ) {
    return `:L${s}-${Math.trunc(endLine)}`;
  }
  return `:L${s}`;
}

function createSvgIcon(
  kind: ComposerInlineNode["kind"] | "close" | "code",
  className: string,
  size = 12,
): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.9");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", className);

  const addPath = (d: string) => {
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  };
  const addRect = (x: string, y: string, w: string, h: string, rx: string) => {
    const r = document.createElementNS(SVG_NS, "rect");
    r.setAttribute("x", x);
    r.setAttribute("y", y);
    r.setAttribute("width", w);
    r.setAttribute("height", h);
    r.setAttribute("rx", rx);
    svg.appendChild(r);
  };

  switch (kind) {
    case "close":
      addPath("M18 6 6 18");
      addPath("m6 6 12 12");
      break;
    case "pasted_text":
      addRect("8", "2", "8", "4", "1");
      addPath("M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2");
      addPath("M9 12h6");
      addPath("M9 16h6");
      break;
    case "image":
      addRect("3", "3", "18", "18", "2");
      addPath("m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21");
      addPath("M9 9h.01");
      break;
    case "code":
      addPath("m18 16 4-4-4-4");
      addPath("m6 8-4 4 4 4");
      addPath("m14.5 4-5 16");
      break;
    case "diff_snippet":
      addPath("M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z");
      addPath("M14 2v4a2 2 0 0 0 2 2h4");
      addPath("M9 13h6");
      addPath("M12 10v6");
      addPath("M9 18h6");
      break;
    case "quote":
      addPath("M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z");
      addPath("M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z");
      break;
    case "directory":
      addPath("M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z");
      break;
    case "file_ref":
    default:
      addPath("M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z");
      addPath("M14 2v4a2 2 0 0 0 2 2h4");
      addPath("M10 13H8");
      addPath("M16 17H8");
      addPath("M16 13h-2");
      break;
  }

  return svg;
}

function inlineNodesVisuallyEqual(
  a: ComposerInlineNode,
  b: ComposerInlineNode,
): boolean {
  if (a.id !== b.id || a.kind !== b.kind) return false;
  switch (a.kind) {
    case "pasted_text":
      return (
        b.kind === "pasted_text" &&
        a.label === b.label &&
        a.lineCount === b.lineCount &&
        a.text === b.text
      );
    case "image":
      return (
        b.kind === "image" &&
        a.name === b.name &&
        a.mimeType === b.mimeType &&
        a.previewUrl === b.previewUrl &&
        a.dataBase64 === b.dataBase64 &&
        a.sizeBytes === b.sizeBytes &&
        a.width === b.width &&
        a.height === b.height
      );
    case "file_ref":
      return (
        b.kind === "file_ref" &&
        a.path === b.path &&
        a.label === b.label &&
        a.startLine === b.startLine &&
        a.endLine === b.endLine &&
        a.snippet === b.snippet
      );
    case "quote":
      return (
        b.kind === "quote" &&
        a.label === b.label &&
        a.source === b.source &&
        a.text === b.text
      );
    case "diff_snippet":
      return (
        b.kind === "diff_snippet" &&
        a.path === b.path &&
        a.label === b.label &&
        a.startLine === b.startLine &&
        a.endLine === b.endLine &&
        a.text === b.text
      );
    case "directory":
      return (
        b.kind === "directory" && a.path === b.path && a.label === b.label
      );
  }
}

function inlineNodeMapsEqual(
  a: Readonly<Record<string, ComposerInlineNode>>,
  b: Readonly<Record<string, ComposerInlineNode>>,
): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const aNode = a[key];
    const bNode = b[key];
    if (!aNode || !bNode || !inlineNodesVisuallyEqual(aNode, bNode)) {
      return false;
    }
  }
  return true;
}

function resolveInlineWidgetLabel(node: ComposerInlineNode): string {
  switch (node.kind) {
    case "pasted_text":
      return `粘贴片段 · ${node.lineCount} 行`;
    case "image":
      return node.name;
    case "file_ref":
      return (
        node.label ||
        `${node.path}${formatLineRangeLabel(node.startLine, node.endLine)}`
      );
    case "quote":
      return node.label;
    case "diff_snippet":
      return (
        node.label ||
        `${node.path}${formatLineRangeLabel(node.startLine, node.endLine)}`
      );
    case "directory":
      return node.label || node.path;
  }
}

function resolveInlineWidgetTooltip(node: ComposerInlineNode): string {
  switch (node.kind) {
    case "pasted_text":
      return `${node.label}（点击预览，或点击「展开」转为可编辑文本）`;
    case "image":
      return `${node.name}（点击查看大图）`;
    case "file_ref":
      return `${node.path}${formatLineRangeLabel(node.startLine, node.endLine)}`;
    case "quote":
      return node.source ? `${node.label} · ${node.source}` : node.label;
    case "diff_snippet":
      return `${node.path}${formatLineRangeLabel(node.startLine, node.endLine)}`;
    case "directory":
      return `参考目录：${node.path}`;
  }
}

/**
 * Lightweight atomic inline crease widget for CodeMirror 6.
 * Follows Zed × Linear editorial restraint (4px micro-radius, 1px hairline border,
 * subtle neutral tint — never glossy 999px pills).
 */
export class InlineNodeWidget extends WidgetType {
  readonly node: ComposerInlineNode;
  readonly disabled: boolean;
  readonly bridge: InlineWidgetActionBridge;

  constructor(
    node: ComposerInlineNode,
    disabled: boolean,
    bridge: InlineWidgetActionBridge,
  ) {
    super();
    this.node = node;
    this.disabled = disabled;
    this.bridge = bridge;
  }

  eq(other: InlineNodeWidget): boolean {
    return (
      this.disabled === other.disabled &&
      inlineNodesVisuallyEqual(this.node, other.node)
    );
  }

  toDOM(): HTMLElement {
    const root = document.createElement("span");
    const kindClass =
      this.node.kind === "pasted_text"
        ? "cm-crease-paste"
        : `cm-crease-${this.node.kind}`;
    root.className = `cm-crease ${kindClass}`;
    root.setAttribute("contenteditable", "false");
    root.setAttribute("data-inline-node-id", this.node.id);
    root.setAttribute("data-inline-node-kind", this.node.kind);
    root.setAttribute("data-testid", `composer-inline-node-${this.node.kind}`);

    const bodyBtn = document.createElement("button");
    bodyBtn.type = "button";
    bodyBtn.className = "cm-crease-body";
    bodyBtn.tabIndex = -1;
    bodyBtn.title = resolveInlineWidgetTooltip(this.node);
    bodyBtn.setAttribute("aria-label", resolveInlineWidgetLabel(this.node));
    if (this.disabled) bodyBtn.disabled = true;

    if (this.node.kind === "image") {
      const safeSrc =
        buildSafeImageDataUrl(this.node.previewUrl, this.node.mimeType) ??
        buildSafeImageDataUrl(this.node.dataBase64, this.node.mimeType);
      if (safeSrc) {
        const img = document.createElement("img");
        img.className = "cm-crease-thumb";
        img.src = safeSrc;
        img.alt = this.node.name;
        img.width = 20;
        img.height = 20;
        img.decoding = "async";
        img.draggable = false;
        bodyBtn.appendChild(img);
      } else {
        bodyBtn.appendChild(createSvgIcon("image", "cm-crease-icon", 12));
      }
    } else if (this.node.kind === "file_ref" && this.node.snippet) {
      bodyBtn.appendChild(createSvgIcon("code", "cm-crease-icon", 12));
    } else {
      bodyBtn.appendChild(createSvgIcon(this.node.kind, "cm-crease-icon", 12));
    }

    const labelSpan = document.createElement("span");
    const isMonoLabel =
      this.node.kind === "file_ref" ||
      this.node.kind === "diff_snippet" ||
      this.node.kind === "directory";
    labelSpan.className = isMonoLabel
      ? "cm-crease-label cm-crease-label-mono"
      : "cm-crease-label";
    labelSpan.textContent = resolveInlineWidgetLabel(this.node);
    bodyBtn.appendChild(labelSpan);

    bodyBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    bodyBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.disabled) return;
      this.bridge.onInspect(this.node, root.getBoundingClientRect());
    });
    root.appendChild(bodyBtn);

    if (this.node.kind === "pasted_text" && !this.disabled) {
      const expandBtn = document.createElement("button");
      expandBtn.type = "button";
      expandBtn.className = "cm-crease-expand-btn";
      expandBtn.tabIndex = -1;
      expandBtn.textContent = "展开";
      expandBtn.title = "原地展开为可编辑文本";
      expandBtn.setAttribute("aria-label", `展开 ${this.node.label}`);
      expandBtn.setAttribute("data-testid", "composer-paste-expand");
      expandBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      expandBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.bridge.onExpand(this.node.id);
      });
      root.appendChild(expandBtn);
    }

    if (!this.disabled) {
      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "cm-crease-remove-btn";
      removeBtn.tabIndex = -1;
      removeBtn.title = "移除";
      removeBtn.setAttribute("aria-label", `移除 ${resolveInlineWidgetLabel(this.node)}`);
      removeBtn.setAttribute("data-testid", "composer-inline-node-remove");
      removeBtn.appendChild(createSvgIcon("close", "cm-crease-remove-icon", 10));
      removeBtn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      removeBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.bridge.onRemove(this.node.id);
      });
      root.appendChild(removeBtn);
    }

    return root;
  }

  ignoreEvent(event: Event): boolean {
    if (
      event.type === "mousedown" ||
      event.type === "mouseup" ||
      event.type === "click" ||
      event.type === "pointerdown" ||
      event.type === "pointerup"
    ) {
      return true;
    }
    return false;
  }
}

export function buildInlineNodeDecorations(
  docText: string,
  inlineNodes: Readonly<Record<string, ComposerInlineNode>>,
  disabled: boolean,
  bridge: InlineWidgetActionBridge,
): DecorationSet {
  const matches = findSentinelTokens(docText);
  if (matches.length === 0) return Decoration.none;
  const ranges: Array<Range<Decoration>> = [];
  for (const m of matches) {
    if (!Object.prototype.hasOwnProperty.call(inlineNodes, m.id)) continue;
    const node = inlineNodes[m.id];
    if (!node) continue;
    ranges.push(
      Decoration.replace({
        widget: new InlineNodeWidget(node, disabled, bridge),
        inclusive: false,
      }).range(m.from, m.to),
    );
  }
  return ranges.length > 0 ? Decoration.set(ranges, true) : Decoration.none;
}

export function createInlineNodeExtension(
  bridge: InlineWidgetActionBridge,
): Extension {
  const inlineNodeDecorationsField = StateField.define<DecorationSet>({
    create(state) {
      return buildInlineNodeDecorations(
        state.doc.toString(),
        state.field(inlineNodesField),
        state.field(widgetsDisabledField),
        bridge,
      );
    },
    update(decorations, tr) {
      const nodesChanged = tr.effects.some(
        (e) => e.is(setInlineNodesEffect) || e.is(setWidgetsDisabledEffect),
      );
      if (!tr.docChanged && !nodesChanged) {
        return decorations;
      }
      return buildInlineNodeDecorations(
        tr.state.doc.toString(),
        tr.state.field(inlineNodesField),
        tr.state.field(widgetsDisabledField),
        bridge,
      );
    },
    provide(field) {
      return [
        EditorView.decorations.from(field),
        EditorView.atomicRanges.of((view) => view.state.field(field)),
      ];
    },
  });

  return [inlineNodesField, widgetsDisabledField, inlineNodeDecorationsField];
}

const strongDeco = Decoration.mark({ class: "cm-md-strong" });
const emDeco = Decoration.mark({ class: "cm-md-em" });
const strikeDeco = Decoration.mark({ class: "cm-md-strike" });
const inlineCodeDeco = Decoration.mark({ class: "cm-md-inline-code" });
const syntaxMarkDeco = Decoration.mark({ class: "cm-md-syntax-mark" });
const hideMarkDeco = Decoration.replace({});
const quoteLineDeco = Decoration.line({ class: "cm-md-quote-line" });
const codeLineDeco = Decoration.line({ class: "cm-md-code-line" });
const codeLineFirstDeco = Decoration.line({ class: "cm-md-code-line-first" });
const codeLineLastDeco = Decoration.line({ class: "cm-md-code-line-last" });
const headingLineDecos: Readonly<Record<string, Decoration>> = {
  ATXHeading1: Decoration.line({ class: "cm-md-h1" }),
  ATXHeading2: Decoration.line({ class: "cm-md-h2" }),
  ATXHeading3: Decoration.line({ class: "cm-md-h3" }),
  ATXHeading4: Decoration.line({ class: "cm-md-h4" }),
};

function selectionIntersects(
  state: EditorState,
  from: number,
  to: number,
): boolean {
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) {
      return true;
    }
  }
  return false;
}

/**
 * Pure CodeMirror 6 Live-Preview decoration builder over `visibleRanges`.
 *
 * Off-cursor: hides inline/heading/blockquote Markdown delimiters and renders
 * refined editorial typography.
 * On-cursor: immediately reveals raw Markdown delimiters (styled quietly muted)
 * so the user edits exact source syntax with zero cursor jump.
 */
export function buildMarkdownLivePreviewDecorations(
  state: EditorState,
  ranges: readonly { readonly from: number; readonly to: number }[],
): DecorationSet {
  if (ranges.length === 0) return Decoration.none;

  const decorations: Array<Range<Decoration>> = [];
  const replacedRanges: Array<{ from: number; to: number }> = [];
  const appliedLineKeys = new Set<string>();
  const docText = state.doc.toString();
  const sentinelRanges = findSentinelTokens(docText);

  const overlapsRange = (
    list: readonly { readonly from: number; readonly to: number }[],
    from: number,
    to: number,
  ): boolean => {
    for (const item of list) {
      if (from < item.to && to > item.from) return true;
    }
    return false;
  };

  const addHide = (from: number, to: number): void => {
    if (from >= to) return;
    if (overlapsRange(sentinelRanges, from, to)) return;
    if (overlapsRange(replacedRanges, from, to)) return;
    replacedRanges.push({ from, to });
    decorations.push(hideMarkDeco.range(from, to));
  };

  const addLineDeco = (lineFrom: number, key: string, deco: Decoration): void => {
    const composite = `${lineFrom}:${key}`;
    if (appliedLineKeys.has(composite)) return;
    appliedLineKeys.add(composite);
    decorations.push(deco.range(lineFrom));
  };

  const tree = syntaxTree(state);

  for (const visible of ranges) {
    tree.iterate({
      from: visible.from,
      to: visible.to,
      enter(nodeRef) {
        const { name, from, to } = nodeRef;

        const headingDeco = headingLineDecos[name];
        if (headingDeco) {
          const line = state.doc.lineAt(from);
          addLineDeco(line.from, name, headingDeco);
          const cursorInside = selectionIntersects(state, from, to);

          let child = nodeRef.node.firstChild;
          while (child) {
            if (child.name === "HeaderMark") {
              if (!cursorInside) {
                if (child.from === line.from) {
                  const hasTrailingSpace =
                    child.to < line.to &&
                    state.doc.sliceString(child.to, child.to + 1) === " ";
                  addHide(child.from, hasTrailingSpace ? child.to + 1 : child.to);
                } else {
                  const hasLeadingSpace =
                    child.from > line.from &&
                    state.doc.sliceString(child.from - 1, child.from) === " ";
                  addHide(hasLeadingSpace ? child.from - 1 : child.from, child.to);
                }
              } else {
                decorations.push(syntaxMarkDeco.range(child.from, child.to));
              }
            }
            child = child.nextSibling;
          }
          return;
        }

        if (
          name === "StrongEmphasis" ||
          name === "Emphasis" ||
          name === "Strikethrough"
        ) {
          const delimiterName =
            name === "Strikethrough" ? "StrikethroughMark" : "EmphasisMark";
          const styleDeco =
            name === "StrongEmphasis"
              ? strongDeco
              : name === "Emphasis"
                ? emDeco
                : strikeDeco;

          const marks: Array<{ from: number; to: number }> = [];
          let child = nodeRef.node.firstChild;
          while (child) {
            if (child.name === delimiterName) {
              marks.push({ from: child.from, to: child.to });
            }
            child = child.nextSibling;
          }

          if (marks.length >= 2) {
            const first = marks[0]!;
            const last = marks[marks.length - 1]!;
            if (first.to < last.from) {
              decorations.push(styleDeco.range(first.to, last.from));
            }
            const cursorInside = selectionIntersects(state, from, to);
            for (const m of marks) {
              if (!cursorInside) {
                addHide(m.from, m.to);
              } else {
                decorations.push(syntaxMarkDeco.range(m.from, m.to));
              }
            }
          }
          return;
        }

        if (name === "InlineCode") {
          const marks: Array<{ from: number; to: number }> = [];
          let child = nodeRef.node.firstChild;
          while (child) {
            if (child.name === "CodeMark") {
              marks.push({ from: child.from, to: child.to });
            }
            child = child.nextSibling;
          }

          if (marks.length >= 2) {
            const first = marks[0]!;
            const last = marks[marks.length - 1]!;
            const cursorInside = selectionIntersects(state, from, to);
            if (!cursorInside) {
              for (const m of marks) {
                addHide(m.from, m.to);
              }
              if (first.to < last.from) {
                decorations.push(inlineCodeDeco.range(first.to, last.from));
              }
            } else {
              decorations.push(inlineCodeDeco.range(from, to));
              for (const m of marks) {
                decorations.push(syntaxMarkDeco.range(m.from, m.to));
              }
            }
          }
          return;
        }

        if (name === "Blockquote") {
          const startLine = state.doc.lineAt(from).number;
          const endLine = state.doc.lineAt(to).number;
          for (let ln = startLine; ln <= endLine; ln += 1) {
            const line = state.doc.line(ln);
            addLineDeco(line.from, "quote", quoteLineDeco);
          }
          return;
        }

        if (name === "QuoteMark") {
          const line = state.doc.lineAt(from);
          const cursorOnLine = selectionIntersects(state, line.from, line.to);
          if (!cursorOnLine) {
            const hasTrailingSpace =
              to < line.to && state.doc.sliceString(to, to + 1) === " ";
            addHide(from, hasTrailingSpace ? to + 1 : to);
          } else {
            decorations.push(syntaxMarkDeco.range(from, to));
          }
          return;
        }

        if (name === "FencedCode") {
          const startLine = state.doc.lineAt(from).number;
          const endLine = state.doc.lineAt(to).number;
          for (let ln = startLine; ln <= endLine; ln += 1) {
            const line = state.doc.line(ln);
            addLineDeco(line.from, "code", codeLineDeco);
            if (ln === startLine) {
              addLineDeco(line.from, "code-first", codeLineFirstDeco);
            }
            if (ln === endLine) {
              addLineDeco(line.from, "code-last", codeLineLastDeco);
            }
          }
          let child = nodeRef.node.firstChild;
          while (child) {
            if (child.name === "CodeMark" || child.name === "CodeInfo") {
              decorations.push(syntaxMarkDeco.range(child.from, child.to));
            }
            child = child.nextSibling;
          }
          // Skip traversing nested children inside fenced code so backticks/markers stay raw.
          return false;
        }
      },
    });
  }

  return decorations.length > 0
    ? Decoration.set(decorations, true)
    : Decoration.none;
}

class MarkdownLivePreviewPluginValue {
  decorations: DecorationSet;

  constructor(view: EditorView) {
    this.decorations = buildMarkdownLivePreviewDecorations(
      view.state,
      view.visibleRanges,
    );
  }

  update(update: ViewUpdate): void {
    if (
      update.docChanged ||
      update.selectionSet ||
      update.viewportChanged ||
      syntaxTree(update.state) !== syntaxTree(update.startState)
    ) {
      this.decorations = buildMarkdownLivePreviewDecorations(
        update.state,
        update.view.visibleRanges,
      );
    }
  }
}

export const markdownLivePreviewPlugin = ViewPlugin.fromClass(
  MarkdownLivePreviewPluginValue,
  {
    decorations: (value) => value.decorations,
  },
);

const FILTERED_DEFAULT_KEYMAP = defaultKeymap.filter(
  (binding) =>
    binding.key !== "Enter" &&
    binding.key !== "Mod-Enter" &&
    binding.key !== "Escape",
);

export const MarkdownComposerEditor = forwardRef<
  MarkdownComposerHandle,
  MarkdownComposerProps
>(function MarkdownComposerEditor(props, ref) {
  const {
    value,
    onChange,
    onSubmit,
    onEscape,
    onKeyDown,
    onSelectionChange,
    onCompositionChange,
    onPasteFiles,
    onAutoCollapsedPaste,
    onInspectNode,
    onExpandPastedNode,
    onRemoveNode,
    onFocus,
    onBlur,
    onContentDOMChange,
    pasteCollapseEnabled = true,
    spellCheck = false,
    placeholder,
    disabled = false,
    readOnly = false,
    ariaLabel = "消息输入框",
    dataTestId = "composer-input",
    className,
    createNodeId,
  } = props;

  const [cmMounted, setCmMounted] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const isComposingRef = useRef(false);
  const lastShiftPasteAtRef = useRef(0);
  const nodeSeqRef = useRef(0);
  const latestValueRef = useRef<ComposerDocument>(value);
  const undoArchiveRef = useRef<Map<string, ComposerInlineNode>>(new Map());

  const placeholderCompartmentRef = useRef(new Compartment());
  const editableCompartmentRef = useRef(new Compartment());
  const contentAttrsCompartmentRef = useRef(new Compartment());

  const archiveNode = (node: ComposerInlineNode): void => {
    const archive = undoArchiveRef.current;
    archive.delete(node.id);
    archive.set(node.id, node);
    while (archive.size > MAX_UNDO_ARCHIVE_SIZE) {
      const oldestKey = archive.keys().next().value;
      if (oldestKey === undefined) break;
      archive.delete(oldestKey);
    }
  };

  const archiveNodeMap = (
    nodes: Readonly<Record<string, ComposerInlineNode>>,
  ): void => {
    for (const node of Object.values(nodes)) {
      archiveNode(node);
    }
  };

  latestValueRef.current = value;

  const callbacksRef = useRef<CallbackBag>({
    onChange,
    onSubmit,
    onEscape,
    onKeyDown,
    onSelectionChange,
    onCompositionChange,
    onPasteFiles,
    onAutoCollapsedPaste,
    onInspectNode,
    onExpandPastedNode,
    onRemoveNode,
    onFocus,
    onBlur,
    onContentDOMChange,
    pasteCollapseEnabled,
    disabled,
    readOnly,
    createNodeId: (prefix: string) => {
      nodeSeqRef.current += 1;
      return defaultCreateNodeId(prefix, nodeSeqRef.current);
    },
  });

  callbacksRef.current = {
    onChange,
    onSubmit,
    onEscape,
    onKeyDown,
    onSelectionChange,
    onCompositionChange,
    onPasteFiles,
    onAutoCollapsedPaste,
    onInspectNode,
    onExpandPastedNode,
    onRemoveNode,
    onFocus,
    onBlur,
    onContentDOMChange,
    pasteCollapseEnabled,
    disabled,
    readOnly,
    createNodeId:
      createNodeId ??
      ((prefix: string) => {
        nodeSeqRef.current += 1;
        return defaultCreateNodeId(prefix, nodeSeqRef.current);
      }),
  };

  const readCurrentDocument = (): ComposerDocument => {
    const view = viewRef.current;
    if (!view) return latestValueRef.current;
    return {
      rawBuffer: view.state.doc.toString(),
      inlineNodes: view.state.field(inlineNodesField),
    };
  };

  const expandPastedNodeImpl = (nodeId: string): boolean => {
    const view = viewRef.current;
    if (!view || callbacksRef.current.disabled || callbacksRef.current.readOnly) {
      return false;
    }
    const current = readCurrentDocument();
    const expanded = expandPastedNodeInDocument(current, nodeId);
    if (!expanded) return false;

    archiveNode(expanded.node);
    const token = createSentinelToken(nodeId);
    view.dispatch({
      changes: {
        from: expanded.insertedFrom,
        to: expanded.insertedFrom + token.length,
        insert: expanded.node.text,
      },
      effects: setInlineNodesEffect.of(expanded.doc.inlineNodes),
      selection: { anchor: expanded.insertedTo },
      scrollIntoView: true,
    });
    view.focus();
    callbacksRef.current.onExpandPastedNode?.(nodeId);
    return true;
  };

  const removeInlineNodeImpl = (nodeId: string): boolean => {
    const view = viewRef.current;
    if (!view || callbacksRef.current.disabled || callbacksRef.current.readOnly) {
      return false;
    }
    const current = readCurrentDocument();
    const existingNode = current.inlineNodes[nodeId];
    const matches = findSentinelTokens(current.rawBuffer).filter(
      (m) => m.id === nodeId,
    );
    if (!existingNode && matches.length === 0) return false;
    if (existingNode) archiveNode(existingNode);

    const nextInlineNodes: Record<string, ComposerInlineNode> = {};
    for (const [k, v] of Object.entries(current.inlineNodes)) {
      if (k !== nodeId) nextInlineNodes[k] = v;
    }

    const changes = matches.map((m) => ({
      from: m.from,
      to: m.to,
      insert: "",
    }));
    view.dispatch({
      ...(changes.length > 0 ? { changes } : {}),
      effects: setInlineNodesEffect.of(nextInlineNodes),
      scrollIntoView: true,
    });
    view.focus();
    callbacksRef.current.onRemoveNode?.(nodeId);
    return true;
  };

  const insertInlineNodeImpl = (
    node: ComposerInlineNode,
    replaceRange?: MarkdownComposerRange,
  ): void => {
    const view = viewRef.current;
    if (!view || callbacksRef.current.disabled || callbacksRef.current.readOnly) {
      return;
    }
    const token = createSentinelToken(node.id);
    const len = view.state.doc.length;
    const sel = view.state.selection.main;
    const from = replaceRange
      ? Math.max(0, Math.min(len, Math.min(replaceRange.from, replaceRange.to)))
      : sel.from;
    const to = replaceRange
      ? Math.max(0, Math.min(len, Math.max(replaceRange.from, replaceRange.to)))
      : sel.to;

    archiveNode(node);
    const nextInlineNodes: Record<string, ComposerInlineNode> = {
      ...view.state.field(inlineNodesField),
      [node.id]: node,
    };

    view.dispatch({
      changes: { from, to, insert: token },
      effects: setInlineNodesEffect.of(nextInlineNodes),
      selection: { anchor: from + token.length },
      scrollIntoView: true,
    });
  };

  const collapseSelectionToPasteImpl = (): Extract<
    ComposerInlineNode,
    { kind: "pasted_text" }
  > | null => {
    const view = viewRef.current;
    if (!view || callbacksRef.current.disabled || callbacksRef.current.readOnly) {
      return null;
    }
    const sel = view.state.selection.main;
    if (sel.from === sel.to) return null;

    const current = readCurrentDocument();
    const newId = callbacksRef.current.createNodeId("paste");
    const collapsed = collapseRangeToPastedNode(
      current,
      sel.from,
      sel.to,
      newId,
    );
    if (!collapsed) return null;

    archiveNode(collapsed.node);
    const token = createSentinelToken(collapsed.node.id);
    view.dispatch({
      changes: {
        from: collapsed.tokenStart,
        to: collapsed.tokenStart + collapsed.node.text.length,
        insert: token,
      },
      effects: setInlineNodesEffect.of(collapsed.doc.inlineNodes),
      selection: { anchor: collapsed.tokenEnd },
      scrollIntoView: true,
    });
    return collapsed.node;
  };

  const widgetBridgeRef = useRef<InlineWidgetActionBridge>({
    onInspect: (node, anchorRect) => {
      callbacksRef.current.onInspectNode?.(node, anchorRect);
    },
    onExpand: (nodeId) => {
      expandPastedNodeImpl(nodeId);
    },
    onRemove: (nodeId) => {
      removeInlineNodeImpl(nodeId);
    },
  });

  useImperativeHandle(
    ref,
    () => ({
      focus() {
        viewRef.current?.focus();
      },
      blur() {
        viewRef.current?.contentDOM.blur();
      },
      isComposing() {
        return Boolean(isComposingRef.current || viewRef.current?.composing);
      },
      getCursorOffset() {
        return viewRef.current?.state.selection.main.head ?? 0;
      },
      getSelectionRange() {
        const sel = viewRef.current?.state.selection.main;
        return sel ? { from: sel.from, to: sel.to } : { from: 0, to: 0 };
      },
      insertInlineNode(node, replaceRange) {
        insertInlineNodeImpl(node, replaceRange);
      },
      insertText(text, replaceRange) {
        const view = viewRef.current;
        if (
          !view ||
          callbacksRef.current.disabled ||
          callbacksRef.current.readOnly
        ) {
          return;
        }
        const len = view.state.doc.length;
        const sel = view.state.selection.main;
        const from = replaceRange
          ? Math.max(
              0,
              Math.min(len, Math.min(replaceRange.from, replaceRange.to)),
            )
          : sel.from;
        const to = replaceRange
          ? Math.max(
              0,
              Math.min(len, Math.max(replaceRange.from, replaceRange.to)),
            )
          : sel.to;
        view.dispatch({
          changes: { from, to, insert: text },
          selection: { anchor: from + text.length },
          scrollIntoView: true,
        });
      },
      expandPastedNode(nodeId) {
        return expandPastedNodeImpl(nodeId);
      },
      collapseSelectionToPaste() {
        return collapseSelectionToPasteImpl();
      },
      removeInlineNode(nodeId) {
        return removeInlineNodeImpl(nodeId);
      },
      setDocument(doc, cursorOffset) {
        const view = viewRef.current;
        if (!view) return;
        isComposingRef.current = false;
        archiveNodeMap(doc.inlineNodes);
        const targetCursor =
          cursorOffset !== undefined
            ? Math.max(0, Math.min(doc.rawBuffer.length, cursorOffset))
            : doc.rawBuffer.length;
        view.dispatch({
          changes: {
            from: 0,
            to: view.state.doc.length,
            insert: doc.rawBuffer,
          },
          effects: setInlineNodesEffect.of(doc.inlineNodes),
          selection: { anchor: targetCursor },
          annotations: externalSyncAnnotation.of(true),
        });
      },
      getDocument() {
        return readCurrentDocument();
      },
      getContentDOM() {
        return viewRef.current?.contentDOM ?? null;
      },
    }),
    [],
  );

  // Mount CodeMirror 6 EditorView once (strictly client-side for SSR & minimal DOM safety).
  useEffect(() => {
    const container = hostRef.current;
    if (
      !container ||
      typeof MutationObserver !== "function" ||
      typeof window === "undefined" ||
      typeof window.getSelection !== "function"
    ) {
      return;
    }

    const initialDoc = latestValueRef.current;
    archiveNodeMap(initialDoc.inlineNodes);

    const isReadOnlyInit = Boolean(
      callbacksRef.current.disabled || callbacksRef.current.readOnly,
    );

    const buildContentAttrs = (
      label?: string,
      testId?: string,
      isDisabled?: boolean,
      isSpellCheck?: boolean,
    ): Record<string, string> => {
      const attrs: Record<string, string> = {
        class: "composer-textarea",
        role: "textbox",
        "aria-multiline": "true",
        spellcheck: isSpellCheck ? "true" : "false",
        "data-focus-primary": "true",
        "data-focus-region": "composer",
      };
      if (label) attrs["aria-label"] = label;
      if (testId) attrs["data-testid"] = testId;
      if (isDisabled) attrs["aria-disabled"] = "true";
      return attrs;
    };

    const state = EditorState.create({
      doc: initialDoc.rawBuffer,
      extensions: [
        history(),
        EditorView.lineWrapping,
        markdown({ base: markdownLanguage }),
        createInlineNodeExtension(widgetBridgeRef.current),
        markdownLivePreviewPlugin,
        Prec.highest(
          keymap.of([
            {
              key: "Shift-Enter",
              run: insertNewline,
            },
          ]),
        ),
        keymap.of([...FILTERED_DEFAULT_KEYMAP, ...historyKeymap]),
        placeholderCompartmentRef.current.of(
          placeholder ? cmPlaceholder(placeholder) : [],
        ),
        editableCompartmentRef.current.of([
          EditorView.editable.of(!isReadOnlyInit),
          EditorState.readOnly.of(isReadOnlyInit),
        ]),
        contentAttrsCompartmentRef.current.of(
          EditorView.contentAttributes.of(
            buildContentAttrs(ariaLabel, dataTestId, disabled, spellCheck),
          ),
        ),
        EditorView.domEventHandlers({
          compositionstart() {
            isComposingRef.current = true;
            callbacksRef.current.onCompositionChange?.(true);
            return false;
          },
          compositionend() {
            isComposingRef.current = false;
            callbacksRef.current.onCompositionChange?.(false);
            return false;
          },
          focus() {
            callbacksRef.current.onFocus?.();
            return false;
          },
          blur(_event, view) {
            if (isComposingRef.current && !view.composing) {
              isComposingRef.current = false;
              callbacksRef.current.onCompositionChange?.(false);
            }
            callbacksRef.current.onBlur?.();
            return false;
          },
          keydown(event, view) {
            if (
              event.isComposing ||
              event.keyCode === 229 ||
              view.composing ||
              isComposingRef.current
            ) {
              return false;
            }

            if (
              (event.metaKey || event.ctrlKey) &&
              event.shiftKey &&
              !event.altKey &&
              event.key.toLowerCase() === "v"
            ) {
              lastShiftPasteAtRef.current = Date.now();
            }

            const intercepted = callbacksRef.current.onKeyDown?.(event);
            if (intercepted === true || event.defaultPrevented) {
              return true;
            }

            if (event.key === "Escape") {
              if (callbacksRef.current.onEscape) {
                callbacksRef.current.onEscape();
                return true;
              }
              return false;
            }

            if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
              event.preventDefault();
              callbacksRef.current.onSubmit({
                modKey: event.metaKey || event.ctrlKey,
                altKey: false,
              });
              return true;
            }

            return false;
          },
          paste(event, view) {
            if (callbacksRef.current.disabled || callbacksRef.current.readOnly) {
              event.preventDefault();
              return true;
            }
            const clipboardData = event.clipboardData;
            if (!clipboardData) return false;

            const pastedFiles = extractClipboardFiles(clipboardData);
            const plainText = clipboardData.getData("text/plain");
            if (pastedFiles.length > 0) {
              const hasImage = pastedFiles.some((f) =>
                f.type.startsWith("image/"),
              );
              if (hasImage || !plainText.trim()) {
                event.preventDefault();
                const cursorPos = view.state.selection.main.from;
                void callbacksRef.current.onPasteFiles?.(pastedFiles, cursorPos);
                return true;
              }
              void callbacksRef.current.onPasteFiles?.(
                pastedFiles,
                view.state.selection.main.from,
              );
              return false;
            }

            const now = Date.now();
            const isShiftPaste =
              now - lastShiftPasteAtRef.current <= SHIFT_PASTE_WINDOW_MS;
            lastShiftPasteAtRef.current = 0;

            if (isShiftPaste) {
              if (plainText) {
                event.preventDefault();
                const normalized = normalizeLineEndings(plainText);
                view.dispatch(
                  view.state.replaceSelection(normalized),
                );
                return true;
              }
              return false;
            }

            if (
              callbacksRef.current.pasteCollapseEnabled &&
              shouldAutoCollapsePaste(plainText)
            ) {
              event.preventDefault();
              const normalized = normalizeLineEndings(plainText);
              const nodeId = callbacksRef.current.createNodeId("paste");
              const node = createPastedTextNode(normalized, nodeId);
              const token = createSentinelToken(node.id);
              const sel = view.state.selection.main;
              archiveNode(node);
              const nextInlineNodes: Record<string, ComposerInlineNode> = {
                ...view.state.field(inlineNodesField),
                [node.id]: node,
              };
              view.dispatch({
                changes: { from: sel.from, to: sel.to, insert: token },
                effects: setInlineNodesEffect.of(nextInlineNodes),
                selection: { anchor: sel.from + token.length },
                scrollIntoView: true,
              });
              callbacksRef.current.onAutoCollapsedPaste?.(node);
              return true;
            }

            return false;
          },
        }),
        EditorView.updateListener.of((update) => {
          const isExternal = update.transactions.some((tr) =>
            tr.annotation(externalSyncAnnotation),
          );

          const rawBuffer = update.state.doc.toString();
          let currentNodes = update.state.field(inlineNodesField);

          // If CM6 undo revived a previously-expanded/removed sentinel token,
          // restore its sidecar metadata seamlessly from our bounded archive.
          if (update.docChanged) {
            const sentinels = findSentinelTokens(rawBuffer);
            let revived: Record<string, ComposerInlineNode> | null = null;
            for (const s of sentinels) {
              if (!Object.prototype.hasOwnProperty.call(currentNodes, s.id)) {
                const archived = undoArchiveRef.current.get(s.id);
                if (archived) {
                  if (!revived) revived = { ...currentNodes };
                  revived[s.id] = archived;
                }
              }
            }
            if (revived) {
              currentNodes = revived;
              update.view.dispatch({
                effects: setInlineNodesEffect.of(revived),
                annotations: externalSyncAnnotation.of(true),
              });
            }
          }

          const nodesChanged = update.transactions.some((tr) =>
            tr.effects.some((e) => e.is(setInlineNodesEffect)),
          );

          if ((update.docChanged || nodesChanged) && !isExternal) {
            callbacksRef.current.onChange({
              rawBuffer,
              inlineNodes: currentNodes,
            });
          }

          if (update.docChanged || update.selectionSet) {
            const mainSel = update.state.selection.main;
            const trigger =
              mainSel.from === mainSel.to
                ? detectEditorTrigger(rawBuffer, mainSel.head)
                : null;
            callbacksRef.current.onSelectionChange?.({
              from: mainSel.from,
              to: mainSel.to,
              trigger,
            });
          }
        }),
      ],
    });

    const view = new EditorView({
      state,
      parent: container,
    });
    if (Object.keys(initialDoc.inlineNodes).length > 0 || isReadOnlyInit) {
      view.dispatch({
        effects: [
          setInlineNodesEffect.of(initialDoc.inlineNodes),
          setWidgetsDisabledEffect.of(isReadOnlyInit),
        ],
        annotations: externalSyncAnnotation.of(true),
      });
    }
    viewRef.current = view;
    callbacksRef.current.onContentDOMChange?.(view.contentDOM);
    setCmMounted(true);

    return () => {
      isComposingRef.current = false;
      callbacksRef.current.onContentDOMChange?.(null);
      view.destroy();
      viewRef.current = null;
    };
    // Intentionally mount EditorView once; dynamic props sync via compartments/effects below.
  }, []);

  // Uncontrolled external document sync (NEVER overwrites buffer during CJK IME composition).
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (view.composing || isComposingRef.current) return;

    archiveNodeMap(value.inlineNodes);

    const currentBuffer = view.state.doc.toString();
    const currentNodes = view.state.field(inlineNodesField);
    const sameBuffer = currentBuffer === value.rawBuffer;
    const sameNodes = inlineNodeMapsEqual(currentNodes, value.inlineNodes);
    if (sameBuffer && sameNodes) return;

    if (sameBuffer) {
      view.dispatch({
        effects: setInlineNodesEffect.of(value.inlineNodes),
        annotations: externalSyncAnnotation.of(true),
      });
      return;
    }

    const prevHead = view.state.selection.main.head;
    const nextAnchor = Math.max(0, Math.min(value.rawBuffer.length, prevHead));
    view.dispatch({
      changes: {
        from: 0,
        to: view.state.doc.length,
        insert: value.rawBuffer,
      },
      effects: setInlineNodesEffect.of(value.inlineNodes),
      selection: { anchor: nextAnchor },
      annotations: externalSyncAnnotation.of(true),
    });
  }, [value]);

  // Dynamic placeholder sync without tearing down EditorView.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: placeholderCompartmentRef.current.reconfigure(
        placeholder ? cmPlaceholder(placeholder) : [],
      ),
      annotations: externalSyncAnnotation.of(true),
    });
  }, [placeholder]);

  // Dynamic disabled / readOnly sync without tearing down EditorView.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const locked = Boolean(disabled || readOnly);
    view.dispatch({
      effects: [
        editableCompartmentRef.current.reconfigure([
          EditorView.editable.of(!locked),
          EditorState.readOnly.of(locked),
        ]),
        setWidgetsDisabledEffect.of(locked),
      ],
      annotations: externalSyncAnnotation.of(true),
    });
  }, [disabled, readOnly]);

  // Dynamic accessibility / testid attributes sync.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const attrs: Record<string, string> = {
      class: "composer-textarea",
      role: "textbox",
      "aria-multiline": "true",
      spellcheck: spellCheck ? "true" : "false",
      "data-focus-primary": "true",
      "data-focus-region": "composer",
    };
    if (ariaLabel) attrs["aria-label"] = ariaLabel;
    if (dataTestId) attrs["data-testid"] = dataTestId;
    if (disabled) attrs["aria-disabled"] = "true";
    view.dispatch({
      effects: contentAttrsCompartmentRef.current.reconfigure(
        EditorView.contentAttributes.of(attrs),
      ),
      annotations: externalSyncAnnotation.of(true),
    });
  }, [ariaLabel, dataTestId, disabled, spellCheck]);

  const rootClassName = [
    "metis-cm-root",
    disabled ? "is-disabled" : "",
    readOnly ? "is-readonly" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const renderSsrFallback = (): ReactNode => {
    const raw = value.rawBuffer;
    if (!raw) {
      return placeholder ? (
        <span className="cm-placeholder">{placeholder}</span>
      ) : null;
    }
    const matches = findSentinelTokens(raw);
    if (matches.length === 0) return raw;
    const pieces: ReactNode[] = [];
    let cursor = 0;
    for (const m of matches) {
      if (m.from > cursor) {
        pieces.push(raw.slice(cursor, m.from));
      }
      cursor = m.to;
      const node = Object.prototype.hasOwnProperty.call(value.inlineNodes, m.id)
        ? value.inlineNodes[m.id]
        : undefined;
      if (!node) continue;
      const kindClass =
        node.kind === "pasted_text"
          ? "cm-crease-paste"
          : `cm-crease-${node.kind}`;
      const safeImgSrc =
        node.kind === "image"
          ? (buildSafeImageDataUrl(node.previewUrl, node.mimeType) ??
            buildSafeImageDataUrl(node.dataBase64, node.mimeType))
          : undefined;
      pieces.push(
        <span
          key={`${m.id}:${m.from}`}
          className={`cm-crease ${kindClass}`}
          data-inline-node-id={node.id}
          data-inline-node-kind={node.kind}
          data-testid={`composer-inline-node-${node.kind}`}
        >
          {safeImgSrc && (
            <img
              className="cm-crease-thumb"
              src={safeImgSrc}
              alt={node.kind === "image" ? node.name : ""}
              width={20}
              height={20}
            />
          )}
          <span className="cm-crease-label">{resolveInlineWidgetLabel(node)}</span>
        </span>,
      );
    }
    if (cursor < raw.length) {
      pieces.push(raw.slice(cursor));
    }
    return pieces;
  };

  return (
    <div className={rootClassName}>
      <div ref={hostRef} className="metis-cm-host" />
      {!cmMounted && (
        <div
          className="cm-content composer-textarea metis-cm-ssr-fallback"
          role="textbox"
          aria-multiline="true"
          aria-label={ariaLabel}
          aria-disabled={disabled ? "true" : undefined}
          spellCheck={spellCheck}
          data-testid={dataTestId}
          data-focus-primary="true"
          data-focus-region="composer"
        >
          {renderSsrFallback()}
        </div>
      )}
    </div>
  );
});

MarkdownComposerEditor.displayName = "MarkdownComposerEditor";
