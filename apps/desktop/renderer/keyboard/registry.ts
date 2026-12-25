import type {
  ChordHintEntry,
  CommandDefinition,
  EscapeAction,
  FocusRegionId,
  KeyContext,
  KeyEventLike,
} from "./types";

export const CHORD_HINT_DELAY_MS = 250;
export const CHORD_TIMEOUT_MS = 1500;
export const ESC_STOP_WINDOW_MS = 1200;
export const SPACE_PEEK_HOLD_MS = 240;

export const FOCUS_REGION_IDS: readonly FocusRegionId[] = [
  "sidebar",
  "stream",
  "composer",
  "bottom-dock",
  "inspector",
  "terminal",
  "quick-summon",
  "sidecar-ask",
] as const;

export const TERMINAL_TOGGLE_COMMAND_ID = "nav.toggle-terminal";
export const TERMINAL_TOGGLE_BINDINGS: readonly string[] = ["mod+4", "ctrl+`"];

export const QUICK_SUMMON_COMMAND_ID = "chief.quick-summon";
export const QUICK_SUMMON_BINDINGS: readonly string[] = ["mod+j"];

export const SIDECAR_TOGGLE_COMMAND_ID = "sidecar.toggle";
export const SIDECAR_TOGGLE_BINDINGS: readonly string[] = ["mod+shift+j"];

export const VIEWPORT_CONTEXT_TOGGLE_COMMAND_ID =
  "chief.toggle-viewport-context";
export const VIEWPORT_CONTEXT_TOGGLE_BINDINGS: readonly string[] = [
  "mod+shift+c",
];

export const SUBAGENT_PREV_SIBLING_COMMAND_ID = "chord.subagent-prev";
export const SUBAGENT_PREV_SIBLING_BINDINGS: readonly string[] = ["[ s"];

export const SUBAGENT_NEXT_SIBLING_COMMAND_ID = "chord.subagent-next";
export const SUBAGENT_NEXT_SIBLING_BINDINGS: readonly string[] = ["] s"];

export const OVERVIEW_COMMAND_BINDINGS: readonly string[] = ["g m", "g w"];
export const PARENT_SESSION_COMMAND_BINDINGS: readonly string[] = ["g p"];
export const NAV_BACK_STACK_BINDINGS: readonly string[] = ["mod+["];

export const BOTTOM_DOCK_SAFE_REGIONS: ReadonlySet<FocusRegionId> = new Set([
  "bottom-dock",
  "stream",
  "composer",
]);

export function isImeComposingEvent(
  e: Pick<KeyEventLike, "isComposing" | "keyCode">,
): boolean {
  return Boolean(e.isComposing) || e.keyCode === 229;
}

function isImeComposingContext(ctx: KeyContext): boolean {
  return ctx.isComposing || ctx.keyCode === 229;
}

const MODIFIER_KEYS = new Set([
  "Shift",
  "Control",
  "Meta",
  "Alt",
  "OS",
  "AltGraph",
]);

const SPECIAL_KEY_MAP: Readonly<Record<string, string>> = {
  Escape: "escape",
  Esc: "escape",
  Enter: "enter",
  Tab: "tab",
  Backspace: "backspace",
  Delete: "delete",
  " ": "space",
  Spacebar: "space",
  ArrowUp: "arrowup",
  ArrowDown: "arrowdown",
  ArrowLeft: "arrowleft",
  ArrowRight: "arrowright",
};

const DISPLAY_KEY_MAP: Readonly<Record<string, string>> = {
  escape: "Esc",
  enter: "Enter",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Del",
  space: "Space",
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
};

export function isMacPlatform(platform?: string): boolean {
  if (typeof platform === "string")
    return /mac|darwin|iphone|ipad/i.test(platform);
  const nav = (
    globalThis as { navigator?: { platform?: string; userAgent?: string } }
  ).navigator;
  if (nav?.platform) return /mac/i.test(nav.platform);
  if (nav?.userAgent) return /macintosh|mac os x/i.test(nav.userAgent);
  const proc = (globalThis as { process?: { platform?: string } }).process;
  return proc?.platform === "darwin";
}

function formatKeyToken(k: string, isMac: boolean): string {
  if (k === "backspace" && isMac) return "⌫";
  const mapped = DISPLAY_KEY_MAP[k];
  if (mapped) return mapped;
  if (/^f\d{1,2}$/.test(k)) return k.toUpperCase();
  if (k.length === 1 && /[a-z]/.test(k)) return k.toUpperCase();
  return k;
}

function splitBindingStep(
  step: string,
): { mods: string[]; keyPart: string } | null {
  const lowered = step.toLowerCase();
  if (!lowered) return null;
  if (lowered === "+") return { mods: [], keyPart: "+" };
  if (lowered.endsWith("++")) {
    const mods = lowered.slice(0, -2).split("+").filter(Boolean);
    return { mods, keyPart: "+" };
  }
  const parts = lowered.split("+").filter(Boolean);
  if (parts.length === 0) return null;
  return {
    mods: parts.slice(0, -1),
    keyPart: parts[parts.length - 1] ?? "",
  };
}

function formatModifierToken(m: string, isMac: boolean): string {
  if (isMac) {
    return m === "mod" || m === "meta"
      ? "⌘"
      : m === "ctrl"
        ? "⌃"
        : m === "alt"
          ? "⌥"
          : m === "shift"
            ? "⇧"
            : m;
  }
  return m === "mod" || m === "ctrl"
    ? "Ctrl"
    : m === "meta"
      ? "Super"
      : m === "alt"
        ? "Alt"
        : m === "shift"
          ? "Shift"
          : m;
}

function formatSingleStep(step: string, isMac: boolean): string {
  const parsed = splitBindingStep(step);
  if (!parsed) return step;
  const { mods, keyPart } = parsed;
  const formattedMods = mods.map((m) => formatModifierToken(m, isMac));
  const formattedKey = formatKeyToken(keyPart, isMac);
  if (isMac) {
    return `${formattedMods.join("")}${formattedKey}`;
  }
  return [...formattedMods, formattedKey].join("+");
}

export function formatBinding(
  binding: string,
  isMac: boolean = isMacPlatform(),
): string {
  return binding
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((step) => formatSingleStep(step, isMac))
    .join(" ");
}

export function formatBindingKeycaps(
  binding: string,
  isMac: boolean = isMacPlatform(),
): readonly string[] {
  const steps = binding.trim().split(/\s+/).filter(Boolean);
  const caps: string[] = [];
  for (const step of steps) {
    const parsed = splitBindingStep(step);
    if (!parsed) continue;
    for (const m of parsed.mods) {
      caps.push(formatModifierToken(m, isMac));
    }
    caps.push(formatKeyToken(parsed.keyPart, isMac));
  }
  return caps;
}

function resolveKeyName(e: KeyEventLike): string | null {
  if (
    !e.key ||
    MODIFIER_KEYS.has(e.key) ||
    e.key === "Dead" ||
    e.key === "Process"
  ) {
    if (e.code === "Backquote" && (e.ctrlKey || e.metaKey)) return "`";
    return null;
  }
  const special = SPECIAL_KEY_MAP[e.key];
  if (special) return special;
  if (/^F\d{1,2}$/i.test(e.key)) return e.key.toLowerCase();
  if (e.code === "Backquote" && (e.ctrlKey || e.metaKey) && e.key !== "~")
    return "`";
  if (e.altKey && e.code) {
    const letter = /^Key([A-Z])$/.exec(e.code);
    if (letter?.[1]) return letter[1].toLowerCase();
    const digit = /^Digit([0-9])$/.exec(e.code);
    if (digit?.[1]) return digit[1];
  }
  return e.key.toLowerCase();
}

export function normalizeKeyEvent(
  e: KeyEventLike,
  isMac: boolean = isMacPlatform(),
): string | null {
  const key = resolveKeyName(e);
  if (!key) return null;

  const hasMod = isMac ? Boolean(e.metaKey) : Boolean(e.ctrlKey);
  const hasCtrl = isMac ? Boolean(e.ctrlKey) : false;
  const hasMeta = isMac ? false : Boolean(e.metaKey);
  const hasAlt = Boolean(e.altKey);
  const isShiftedSymbol =
    !hasMod &&
    !hasCtrl &&
    !hasMeta &&
    !hasAlt &&
    key.length === 1 &&
    !/[a-z0-9]/.test(key);
  const hasShift = Boolean(e.shiftKey) && !isShiftedSymbol;

  const parts: string[] = [];
  if (hasMod) parts.push("mod");
  if (hasCtrl) parts.push("ctrl");
  if (hasMeta) parts.push("meta");
  if (hasAlt) parts.push("alt");
  if (hasShift) parts.push("shift");
  parts.push(key);
  return parts.join("+");
}

function canonicalizeBindingForPlatform(
  binding: string,
  isMac: boolean,
): string {
  return binding
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((step) => (!isMac ? step.replace(/^ctrl\+/, "mod+") : step))
    .join(" ");
}

function isCommandAllowedInContext(
  cmd: CommandDefinition,
  effectiveKey: string,
  ctx: KeyContext,
): boolean {
  if (isImeComposingContext(ctx)) return false;
  if (ctx.region === "terminal" && cmd.terminalSafe !== true) return false;
  if (ctx.isTextInput && cmd.inputSafe !== true && effectiveKey !== "escape")
    return false;
  if (cmd.when && !cmd.when(ctx)) return false;
  return true;
}

export function matchCommand(
  commands: readonly CommandDefinition[],
  key: string,
  ctx: KeyContext,
  isMac: boolean = isMacPlatform(),
): CommandDefinition | null {
  if (isImeComposingContext(ctx) || !key) return null;
  const rawEffective = ctx.chordPrefix ? `${ctx.chordPrefix} ${key}` : key;
  const effectiveKey = canonicalizeBindingForPlatform(rawEffective, isMac);

  let best: CommandDefinition | null = null;
  let bestScore = -Infinity;

  for (const cmd of commands) {
    const binds = cmd.defaultBindings.some(
      (b) => canonicalizeBindingForPlatform(b, isMac) === effectiveKey,
    );
    if (!binds || !isCommandAllowedInContext(cmd, effectiveKey, ctx)) continue;

    const regionBonus = cmd.regions?.includes(ctx.region) ? 50 : 0;
    const score = (cmd.when ? 100 : 0) + regionBonus + (cmd.priority ?? 0);
    if (score >= bestScore) {
      bestScore = score;
      best = cmd;
    }
  }
  return best;
}

export function isChordPrefix(
  commands: readonly CommandDefinition[],
  key: string,
  ctx: KeyContext,
  isMac: boolean = isMacPlatform(),
): boolean {
  if (
    isImeComposingContext(ctx) ||
    ctx.chordPrefix !== null ||
    ctx.hasOverlay ||
    ctx.quickSummonOpen === true ||
    !key
  ) {
    return false;
  }
  const prefix = `${canonicalizeBindingForPlatform(key, isMac)} `;

  for (const cmd of commands) {
    const startsChord = cmd.defaultBindings.some((b) =>
      canonicalizeBindingForPlatform(b, isMac).startsWith(prefix),
    );
    if (startsChord && isCommandAllowedInContext(cmd, key, ctx)) return true;
  }
  return false;
}

export function resolveEscapeLayer(
  ctx: KeyContext,
  lastEscAt: number | null,
  nowMs: number,
  confirmWindowMs: number = ESC_STOP_WINDOW_MS,
): EscapeAction {
  // Layer 1: IME composition guard (isComposing || keyCode === 229)
  if (isImeComposingContext(ctx)) return "noop";
  // Layer 2: Modal overlays or ShortcutSheet
  if (ctx.hasOverlay) return "close-overlay";
  // Layer 3: Non-modal QuickSummonBar
  if (ctx.quickSummonOpen === true) return "close-quick-summon";
  // Layer 4: Active key chord prefix
  if (ctx.chordPrefix !== null && ctx.chordPrefix !== "") return "cancel-chord";
  // Layer 5: In-place L1 graph node peek
  if (ctx.nodePeekOpen === true) return "close-node-peek";
  // Layer 6: Sidecar Ask pane (blur text input first, close pane on subsequent Esc)
  if (ctx.region === "sidecar-ask") {
    return ctx.isTextInput ? "blur-input" : "close-sidecar";
  }
  // Layer 7: Terminal PTY pass-through
  if (ctx.region === "terminal") return "noop";
  // Layer 8: Focused text input blur
  if (ctx.isTextInput) return "blur-input";
  // Layer 9: Streaming 1200ms double-Esc abort / idle return to stream
  if (ctx.isStreaming) {
    if (
      lastEscAt !== null &&
      nowMs - lastEscAt >= 0 &&
      nowMs - lastEscAt <= confirmWindowMs
    ) {
      return "stop-run";
    }
    return "confirm-stop";
  }
  return "return-stream";
}

export function getChordHints(
  commands: readonly CommandDefinition[],
  prefix: string,
  ctx?: KeyContext,
  isMac: boolean = isMacPlatform(),
): readonly ChordHintEntry[] {
  if (!prefix) return [];
  if (
    ctx &&
    (isImeComposingContext(ctx) ||
      ctx.hasOverlay ||
      ctx.quickSummonOpen === true)
  ) {
    return [];
  }
  const normalizedPrefix = canonicalizeBindingForPlatform(prefix, isMac);
  const matchPrefix = `${normalizedPrefix} `;
  const entries: ChordHintEntry[] = [];
  const seen = new Set<string>();

  for (const cmd of commands) {
    if (ctx && !isCommandAllowedInContext(cmd, normalizedPrefix, ctx)) continue;
    for (const binding of cmd.defaultBindings) {
      const canonical = canonicalizeBindingForPlatform(binding, isMac);
      if (!canonical.startsWith(matchPrefix)) continue;
      const key = canonical.slice(matchPrefix.length).trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      entries.push({
        key,
        label: cmd.chordLabel ?? cmd.title,
        binding,
      });
    }
  }
  return entries;
}

export function getCommandPrimaryBinding(
  commands: readonly CommandDefinition[],
  commandId: string,
  isMac: boolean = isMacPlatform(),
  fallbackBinding?: string,
): string | undefined {
  const cmd = commands.find((c) => c.id === commandId);
  const raw = cmd?.defaultBindings[0] ?? fallbackBinding;
  return raw ? formatBinding(raw, isMac) : undefined;
}

export function isCommandRepeatAllowed(
  cmd: Pick<CommandDefinition, "allowRepeat">,
  repeat: boolean,
): boolean {
  return !repeat || cmd.allowRepeat !== false;
}

export interface SpacePeekPressState {
  readonly sessionId: string;
  readonly downAt: number;
  readonly openedOnDown: boolean;
  readonly holdMode: boolean;
}

export interface SpacePeekDownResult {
  readonly action: "open" | "close";
  readonly press: SpacePeekPressState;
}

export interface SpacePeekUpResult {
  readonly action: "close" | "keep" | "noop";
  readonly press: null;
}

export function resolveSpacePeekDown(
  currentPeekSessionId: string | null,
  targetSessionId: string,
  nowMs: number,
): SpacePeekDownResult {
  if (currentPeekSessionId === targetSessionId) {
    return {
      action: "close",
      press: {
        sessionId: targetSessionId,
        downAt: nowMs,
        openedOnDown: false,
        holdMode: false,
      },
    };
  }
  return {
    action: "open",
    press: {
      sessionId: targetSessionId,
      downAt: nowMs,
      openedOnDown: true,
      holdMode: false,
    },
  };
}

export function resolveSpacePeekHold(
  press: SpacePeekPressState | null,
  nowMs: number,
  holdThresholdMs: number = SPACE_PEEK_HOLD_MS,
): SpacePeekPressState | null {
  if (!press || !press.openedOnDown) return press;
  if (!press.holdMode && nowMs - press.downAt >= holdThresholdMs) {
    return { ...press, holdMode: true };
  }
  return press;
}

export function resolveSpacePeekUp(
  press: SpacePeekPressState | null,
  nowMs: number,
  holdThresholdMs: number = SPACE_PEEK_HOLD_MS,
): SpacePeekUpResult {
  if (!press || !press.openedOnDown) {
    return { action: "noop", press: null };
  }
  if (press.holdMode || nowMs - press.downAt >= holdThresholdMs) {
    return { action: "close", press: null };
  }
  return { action: "keep", press: null };
}

export function isBottomDockShortcutContext(ctx: KeyContext): boolean {
  if (
    isImeComposingContext(ctx) ||
    ctx.hasOverlay ||
    ctx.quickSummonOpen === true ||
    ctx.isTextInput ||
    ctx.region === "terminal"
  ) {
    return false;
  }
  return BOTTOM_DOCK_SAFE_REGIONS.has(ctx.region) || ctx.inDecisionQueue === true;
}

export function isDecisionQueueShortcutContext(ctx: KeyContext): boolean {
  if (
    isImeComposingContext(ctx) ||
    ctx.hasOverlay ||
    ctx.quickSummonOpen === true ||
    ctx.isTextInput ||
    ctx.region === "terminal"
  ) {
    return false;
  }
  return ctx.region === "bottom-dock" || ctx.inDecisionQueue === true;
}

export interface QuickSummonModeCommandHandlers {
  onSelectCapture: () => void;
  onSelectDispatch: () => void;
  onSelectAsk: () => void;
}

export function createQuickSummonModeCommands(
  handlers: QuickSummonModeCommandHandlers,
): CommandDefinition[] {
  const isQuickSummonFocused = (ctx: KeyContext): boolean =>
    !ctx.hasOverlay && ctx.region === "quick-summon";

  return [
    {
      id: "quick-summon.mode-capture",
      title: "随手唤起：记一笔",
      category: "输入",
      defaultBindings: ["mod+1"],
      regions: ["quick-summon"],
      inputSafe: true,
      paletteHidden: true,
      priority: 60,
      when: isQuickSummonFocused,
      run: handlers.onSelectCapture,
    },
    {
      id: "quick-summon.mode-dispatch",
      title: "随手唤起：派后台",
      category: "输入",
      defaultBindings: ["mod+2"],
      regions: ["quick-summon"],
      inputSafe: true,
      paletteHidden: true,
      priority: 60,
      when: isQuickSummonFocused,
      run: handlers.onSelectDispatch,
    },
    {
      id: "quick-summon.mode-ask",
      title: "随手唤起：随便问",
      category: "输入",
      defaultBindings: ["mod+3"],
      regions: ["quick-summon"],
      inputSafe: true,
      paletteHidden: true,
      priority: 60,
      when: isQuickSummonFocused,
      run: handlers.onSelectAsk,
    },
  ];
}

export interface ApprovalCommandHandlers {
  isDestructive: boolean;
  onAllowOnce: () => void;
  onAllowSession: () => void;
  onDeny: () => void;
  onFocusRedirect: () => void;
}

export function createApprovalCommands(
  handlers: ApprovalCommandHandlers,
): CommandDefinition[] {
  const cmds: CommandDefinition[] = [
    {
      id: "dock.approval.deny",
      title: "拒绝本次操作",
      category: "审批",
      defaultBindings: ["n"],
      regions: ["bottom-dock"],
      paletteHidden: true,
      priority: 50,
      when: (ctx) => isBottomDockShortcutContext(ctx) && ctx.hasPendingApproval,
      run: handlers.onDeny,
    },
    {
      id: "dock.approval.redirect",
      title: "拒绝并补充指引",
      category: "审批",
      defaultBindings: ["r"],
      regions: ["bottom-dock"],
      paletteHidden: true,
      priority: 50,
      when: (ctx) => isBottomDockShortcutContext(ctx) && ctx.hasPendingApproval,
      run: handlers.onFocusRedirect,
    },
  ];

  if (handlers.isDestructive) {
    cmds.push({
      id: "dock.approval.allow-destructive",
      title: "高危操作：允许一次",
      category: "审批",
      defaultBindings: ["shift+enter"],
      regions: ["bottom-dock"],
      paletteHidden: true,
      priority: 50,
      when: (ctx) =>
        isBottomDockShortcutContext(ctx) &&
        ctx.hasPendingApproval &&
        ctx.approvalRisk === "destructive",
      run: handlers.onAllowOnce,
    });
  } else {
    cmds.push(
      {
        id: "dock.approval.allow-once",
        title: "允许本次操作",
        category: "审批",
        defaultBindings: ["1", "y"],
        regions: ["bottom-dock"],
        paletteHidden: true,
        priority: 50,
        when: (ctx) =>
          isBottomDockShortcutContext(ctx) &&
          ctx.hasPendingApproval &&
          ctx.approvalRisk !== "destructive",
        run: handlers.onAllowOnce,
      },
      {
        id: "dock.approval.allow-session",
        title: "本会话始终允许",
        category: "审批",
        defaultBindings: ["2"],
        regions: ["bottom-dock"],
        paletteHidden: true,
        priority: 50,
        when: (ctx) =>
          isBottomDockShortcutContext(ctx) &&
          ctx.hasPendingApproval &&
          ctx.approvalRisk !== "destructive",
        run: handlers.onAllowSession,
      },
    );
  }

  return cmds;
}

export interface QuestionOptionEntry {
  readonly key: string;
  readonly label: string;
}

export interface QuestionCommandHandlers {
  options: readonly QuestionOptionEntry[];
  isFolded: () => boolean;
  hasSelectedOption: () => boolean;
  onToggleFold: () => void;
  onSelectOption: (option: QuestionOptionEntry) => void;
  onFocusCustom: () => void;
  onSubmit: () => void;
}

export function createQuestionCommands(
  handlers: QuestionCommandHandlers,
): CommandDefinition[] {
  const cmds: CommandDefinition[] = [
    {
      id: "dock.question.toggle-fold",
      title: "收起 / 展开提问卡片",
      category: "审批",
      defaultBindings: ["tab"],
      regions: ["bottom-dock"],
      paletteHidden: true,
      priority: 50,
      when: (ctx) => isBottomDockShortcutContext(ctx) && ctx.hasPendingQuestion,
      run: handlers.onToggleFold,
    },
    {
      id: "dock.question.custom",
      title: "输入自定义回答",
      category: "审批",
      defaultBindings: ["o"],
      regions: ["bottom-dock"],
      paletteHidden: true,
      priority: 50,
      when: (ctx) =>
        isBottomDockShortcutContext(ctx) &&
        ctx.hasPendingQuestion &&
        !handlers.isFolded(),
      run: handlers.onFocusCustom,
    },
    {
      id: "dock.question.submit",
      title: "提交所选回答",
      category: "审批",
      defaultBindings: ["enter"],
      regions: ["bottom-dock"],
      paletteHidden: true,
      priority: 50,
      when: (ctx) =>
        isBottomDockShortcutContext(ctx) &&
        ctx.hasPendingQuestion &&
        !handlers.isFolded() &&
        handlers.hasSelectedOption(),
      run: handlers.onSubmit,
    },
  ];

  for (const opt of handlers.options) {
    if (!/^[1-9]$/.test(opt.key)) continue;
    cmds.push({
      id: `dock.question.option-${opt.key}`,
      title: `选择选项 ${opt.key}：${opt.label}`,
      category: "审批",
      defaultBindings: [opt.key],
      regions: ["bottom-dock"],
      paletteHidden: true,
      priority: 50,
      when: (ctx) =>
        isBottomDockShortcutContext(ctx) &&
        ctx.hasPendingQuestion &&
        !handlers.isFolded(),
      run: () => handlers.onSelectOption(opt),
    });
  }

  return cmds;
}
