import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  createApprovalCommands,
  createQuestionCommands,
  createQuickSummonModeCommands,
  ESC_STOP_WINDOW_MS,
  FOCUS_REGION_IDS,
  formatBinding,
  formatBindingKeycaps,
  getChordHints,
  getCommandPrimaryBinding,
  isBottomDockShortcutContext,
  isChordPrefix,
  isCommandRepeatAllowed,
  isDecisionQueueShortcutContext,
  isImeComposingEvent,
  isMacPlatform,
  matchCommand,
  NAV_BACK_STACK_BINDINGS,
  normalizeKeyEvent,
  OVERVIEW_COMMAND_BINDINGS,
  PARENT_SESSION_COMMAND_BINDINGS,
  QUICK_SUMMON_BINDINGS,
  QUICK_SUMMON_COMMAND_ID,
  resolveEscapeLayer,
  resolveSpacePeekDown,
  resolveSpacePeekHold,
  resolveSpacePeekUp,
  SIDECAR_TOGGLE_BINDINGS,
  SIDECAR_TOGGLE_COMMAND_ID,
  SPACE_PEEK_HOLD_MS,
  SUBAGENT_NEXT_SIBLING_BINDINGS,
  SUBAGENT_NEXT_SIBLING_COMMAND_ID,
  SUBAGENT_PREV_SIBLING_BINDINGS,
  SUBAGENT_PREV_SIBLING_COMMAND_ID,
  TERMINAL_TOGGLE_BINDINGS,
  TERMINAL_TOGGLE_COMMAND_ID,
  VIEWPORT_CONTEXT_TOGGLE_BINDINGS,
  VIEWPORT_CONTEXT_TOGGLE_COMMAND_ID,
} from "../renderer/keyboard/registry.ts";
import type {
  CommandDefinition,
  FocusRegionId,
  KeyContext,
} from "../renderer/keyboard/types.ts";

function baseCtx(overrides: Partial<KeyContext> = {}): KeyContext {
  return {
    region: "stream",
    isTextInput: false,
    isComposing: false,
    hasOverlay: false,
    hasPendingApproval: false,
    approvalRisk: "none",
    hasPendingQuestion: false,
    isStreaming: false,
    chordPrefix: null,
    ...overrides,
  };
}

function cmd(
  id: string,
  defaultBindings: readonly string[],
  extra: Partial<CommandDefinition> = {},
): CommandDefinition {
  return {
    id,
    title: id,
    category: "导航",
    defaultBindings,
    run: () => {},
    ...extra,
  };
}

test("isMacPlatform detects macOS vs Linux/Windows accurately", () => {
  assert.equal(isMacPlatform("MacIntel"), true);
  assert.equal(isMacPlatform("darwin"), true);
  assert.equal(isMacPlatform("Linux x86_64"), false);
  assert.equal(isMacPlatform("Win32"), false);
});

test("formatBinding renders macOS glyphs and Linux/Windows labels plus chords", () => {
  assert.equal(formatBinding("mod+k", true), "⌘K");
  assert.equal(formatBinding("mod+shift+e", true), "⌘⇧E");
  assert.equal(formatBinding("ctrl+`", true), "⌃`");
  assert.equal(formatBinding("mod+k", false), "Ctrl+K");
  assert.equal(formatBinding("mod+shift+e", false), "Ctrl+Shift+E");
  assert.equal(formatBinding("ctrl+`", false), "Ctrl+`");
  assert.equal(formatBinding("g s", true), "G S");
  assert.equal(formatBinding("g s", false), "G S");
  assert.equal(formatBinding("escape", false), "Esc");
  assert.equal(formatBinding("f2", true), "F2");
});

test("normalizeKeyEvent produces canonical tokens across platforms", () => {
  assert.equal(normalizeKeyEvent({ key: "k", metaKey: true }, true), "mod+k");
  assert.equal(normalizeKeyEvent({ key: "k", ctrlKey: true }, false), "mod+k");
  assert.equal(
    normalizeKeyEvent({ key: "E", metaKey: true, shiftKey: true }, true),
    "mod+shift+e",
  );
  assert.equal(
    normalizeKeyEvent({ key: "E", ctrlKey: true, shiftKey: true }, false),
    "mod+shift+e",
  );
  assert.equal(normalizeKeyEvent({ key: "`", ctrlKey: true }, true), "ctrl+`");
  assert.equal(normalizeKeyEvent({ key: "Escape" }, true), "escape");
  assert.equal(normalizeKeyEvent({ key: "g" }, false), "g");
  assert.equal(normalizeKeyEvent({ key: "?", shiftKey: true }, false), "?");
  assert.equal(normalizeKeyEvent({ key: "/" }, false), "/");
  assert.equal(normalizeKeyEvent({ key: "F6" }, false), "f6");
  assert.equal(
    normalizeKeyEvent({ key: "Shift", shiftKey: true }, false),
    null,
  );
});

test("IME composition guard blocks all commands and chord prefixes", () => {
  const cmds = [
    cmd("palette", ["mod+k"], { inputSafe: true, terminalSafe: true }),
    cmd("go-sessions", ["g s"]),
  ];
  const composingCtx = baseCtx({ isComposing: true });
  assert.equal(matchCommand(cmds, "mod+k", composingCtx, true), null);
  assert.equal(
    matchCommand(
      cmds,
      "s",
      baseCtx({ isComposing: true, chordPrefix: "g" }),
      true,
    ),
    null,
  );
  assert.equal(isChordPrefix(cmds, "g", composingCtx, true), false);
});

test("Terminal PTY pass-through only allows terminalSafe commands", () => {
  const cmds = [
    cmd("palette", ["mod+k"], { inputSafe: true }),
    cmd("next-item", ["j"]),
    cmd("go-sessions", ["g s"]),
    cmd("toggle-terminal", ["ctrl+`"], { terminalSafe: true, inputSafe: true }),
  ];
  const termCtx = baseCtx({ region: "terminal" });
  assert.equal(matchCommand(cmds, "mod+k", termCtx, true), null);
  assert.equal(matchCommand(cmds, "j", termCtx, true), null);
  assert.equal(isChordPrefix(cmds, "g", termCtx, true), false);
  assert.equal(
    matchCommand(cmds, "ctrl+`", termCtx, true)?.id,
    "toggle-terminal",
  );
  // On Linux/Win Ctrl+` normalizes to mod+` and still matches ctrl+` binding
  assert.equal(
    matchCommand(cmds, "mod+`", termCtx, false)?.id,
    "toggle-terminal",
  );
});

test("Text input protection blocks plain shortcuts while allowing inputSafe and escape", () => {
  const cmds = [
    cmd("next-item", ["j"]),
    cmd("go-sessions", ["g s"]),
    cmd("palette", ["mod+k"], { inputSafe: true }),
    cmd("esc-cmd", ["escape"]),
  ];
  const inputCtx = baseCtx({ region: "composer", isTextInput: true });
  assert.equal(matchCommand(cmds, "j", inputCtx, false), null);
  assert.equal(isChordPrefix(cmds, "g", inputCtx, false), false);
  assert.equal(matchCommand(cmds, "mod+k", inputCtx, false)?.id, "palette");
  assert.equal(matchCommand(cmds, "escape", inputCtx, false)?.id, "esc-cmd");
});

test("resolveEscapeLayer enforces deterministic layered unwind and 1.2s double-Esc stop", () => {
  assert.equal(
    resolveEscapeLayer(
      baseCtx({ isComposing: true, hasOverlay: true, isStreaming: true }),
      null,
      1000,
    ),
    "noop",
  );
  assert.equal(
    resolveEscapeLayer(
      baseCtx({ hasOverlay: true, isTextInput: true, chordPrefix: "g" }),
      null,
      1000,
    ),
    "close-overlay",
  );
  assert.equal(
    resolveEscapeLayer(
      baseCtx({ chordPrefix: "g", isTextInput: true }),
      null,
      1000,
    ),
    "cancel-chord",
  );
  // Terminal PTY pass-through: Esc passes through to shell/TUI unless an overlay or chord is active
  assert.equal(
    resolveEscapeLayer(
      baseCtx({ region: "terminal", isTextInput: true, isStreaming: true }),
      900,
      1000,
    ),
    "noop",
  );
  assert.equal(
    resolveEscapeLayer(
      baseCtx({ region: "terminal", hasOverlay: true }),
      null,
      1000,
    ),
    "close-overlay",
  );
  // Typing while agent streams: single Esc blurs input, NEVER kills the active run
  assert.equal(
    resolveEscapeLayer(
      baseCtx({ isTextInput: true, isStreaming: true }),
      900,
      1000,
    ),
    "blur-input",
  );
  // Streaming outside text input: 1st Esc confirms, 2nd Esc within 1200ms stops
  assert.equal(
    resolveEscapeLayer(baseCtx({ isStreaming: true }), null, 1000),
    "confirm-stop",
  );
  assert.equal(
    resolveEscapeLayer(
      baseCtx({ isStreaming: true }),
      1000,
      1000 + ESC_STOP_WINDOW_MS,
    ),
    "stop-run",
  );
  assert.equal(
    resolveEscapeLayer(
      baseCtx({ isStreaming: true }),
      1000,
      1000 + ESC_STOP_WINDOW_MS + 1,
    ),
    "confirm-stop",
  );
  // Idle fallback returns focus to stream
  assert.equal(
    resolveEscapeLayer(baseCtx({ region: "sidebar" }), null, 1000),
    "return-stream",
  );
});

test("Command precedence favors contextual when-predicates and supports chords", () => {
  const globalEnter = cmd("global.enter", ["enter"]);
  const approvalEnter = cmd("approval.allow", ["enter"], {
    when: (c) => c.hasPendingApproval && c.approvalRisk !== "destructive",
  });
  const chordCmd = cmd("nav.sessions", ["g s"]);

  const approvalCtx = baseCtx({
    hasPendingApproval: true,
    approvalRisk: "standard",
  });
  assert.equal(
    matchCommand([globalEnter, approvalEnter], "enter", approvalCtx, false)?.id,
    "approval.allow",
  );
  assert.equal(
    matchCommand([approvalEnter, globalEnter], "enter", approvalCtx, false)?.id,
    "approval.allow",
  );
  assert.equal(
    matchCommand(
      [globalEnter, approvalEnter],
      "enter",
      baseCtx({ hasPendingApproval: true, approvalRisk: "destructive" }),
      false,
    )?.id,
    "global.enter",
  );

  assert.equal(isChordPrefix([chordCmd], "g", baseCtx(), false), true);
  assert.equal(
    matchCommand([chordCmd], "s", baseCtx({ chordPrefix: "g" }), false)?.id,
    "nav.sessions",
  );
});

test("getChordHints derives chord hints dynamically from registered commands", () => {
  const cmds: CommandDefinition[] = [
    cmd("chord.sessions", ["g s"], {
      title: "前往会话视图",
      chordLabel: "会话",
      when: (c) => !c.hasOverlay,
    }),
    cmd("chord.work", ["g w"], {
      title: "前往 Work 视图",
      chordLabel: "Work",
      when: (c) => !c.hasOverlay,
    }),
    cmd("chord.custom", ["g x"], {
      title: "动态扩展动作",
      when: (c) => !c.hasOverlay,
    }),
    cmd("chord.duplicate", ["g s"], { title: "重复项应被去重" }),
    cmd("chord.other", ["z k"], { title: "另一前缀" }),
  ];

  const gHints = getChordHints(cmds, "g", baseCtx(), true);
  assert.deepEqual(
    gHints.map((e) => ({ key: e.key, label: e.label, binding: e.binding })),
    [
      { key: "s", label: "会话", binding: "g s" },
      { key: "w", label: "Work", binding: "g w" },
      { key: "x", label: "动态扩展动作", binding: "g x" },
    ],
  );
  assert.deepEqual(
    getChordHints(cmds, "z", baseCtx(), false).map((e) => e.key),
    ["k"],
  );
  assert.deepEqual(
    getChordHints(cmds, "g", baseCtx({ hasOverlay: true }), true),
    [],
  );
});

test("BottomDock approval commands prevent cross-region and overlay mis-approval", () => {
  const actions: string[] = [];
  const standardCmds = createApprovalCommands({
    isDestructive: false,
    onAllowOnce: () => actions.push("allow_once"),
    onAllowSession: () => actions.push("allow_session"),
    onDeny: () => actions.push("deny"),
    onFocusRedirect: () => actions.push("redirect"),
  });

  // Blocked when any overlay is open (e.g. ArchiveConfirmModal / RemoteDirModal / CommandPalette)
  const overlayCtx = baseCtx({
    region: "bottom-dock",
    hasOverlay: true,
    hasPendingApproval: true,
    approvalRisk: "standard",
  });
  assert.equal(isBottomDockShortcutContext(overlayCtx), false);
  for (const key of ["1", "y", "2", "n", "r"]) {
    assert.equal(
      matchCommand(standardCmds, key, overlayCtx, false),
      null,
      `overlay should block ${key}`,
    );
  }

  // Blocked when focus is in unsafe regions (sidebar / inspector / terminal)
  const unsafeRegions: readonly FocusRegionId[] = [
    "sidebar",
    "inspector",
    "terminal",
  ];
  for (const region of unsafeRegions) {
    const unsafeCtx = baseCtx({
      region,
      hasPendingApproval: true,
      approvalRisk: "standard",
    });
    assert.equal(isBottomDockShortcutContext(unsafeCtx), false);
    for (const key of ["1", "y", "2", "n", "r"]) {
      assert.equal(
        matchCommand(standardCmds, key, unsafeCtx, false),
        null,
        `${region} should block ${key}`,
      );
    }
  }

  // Blocked while typing in an inline text input inside bottom-dock
  const typingCtx = baseCtx({
    region: "bottom-dock",
    isTextInput: true,
    hasPendingApproval: true,
    approvalRisk: "standard",
  });
  for (const key of ["1", "y", "2", "n", "r"]) {
    assert.equal(
      matchCommand(standardCmds, key, typingCtx, false),
      null,
      `text input should block ${key}`,
    );
  }

  // Allowed in safe regions when not typing and no overlay is active
  for (const region of ["bottom-dock", "stream", "composer"] as const) {
    const safeCtx = baseCtx({
      region,
      isTextInput: false,
      hasOverlay: false,
      hasPendingApproval: true,
      approvalRisk: "standard",
    });
    assert.equal(
      matchCommand(standardCmds, "1", safeCtx, false)?.id,
      "dock.approval.allow-once",
    );
    assert.equal(
      matchCommand(standardCmds, "y", safeCtx, false)?.id,
      "dock.approval.allow-once",
    );
    assert.equal(
      matchCommand(standardCmds, "2", safeCtx, false)?.id,
      "dock.approval.allow-session",
    );
    assert.equal(
      matchCommand(standardCmds, "n", safeCtx, false)?.id,
      "dock.approval.deny",
    );
    assert.equal(
      matchCommand(standardCmds, "r", safeCtx, false)?.id,
      "dock.approval.redirect",
    );
  }

  // Destructive approval forbids single-key y / 1 / 2 / enter and requires Shift+Enter
  const destructiveCmds = createApprovalCommands({
    isDestructive: true,
    onAllowOnce: () => actions.push("destructive_allow"),
    onAllowSession: () => actions.push("should_not_exist"),
    onDeny: () => actions.push("deny"),
    onFocusRedirect: () => actions.push("redirect"),
  });
  const destructiveCtx = baseCtx({
    region: "bottom-dock",
    hasPendingApproval: true,
    approvalRisk: "destructive",
  });
  for (const forbidden of ["y", "1", "2", "enter"]) {
    assert.equal(
      matchCommand(destructiveCmds, forbidden, destructiveCtx, false),
      null,
    );
  }
  const shiftEnter = normalizeKeyEvent({ key: "Enter", shiftKey: true }, false);
  assert.equal(shiftEnter, "shift+enter");
  assert.equal(
    matchCommand(destructiveCmds, shiftEnter!, destructiveCtx, false)?.id,
    "dock.approval.allow-destructive",
  );
  assert.equal(
    matchCommand(destructiveCmds, "n", destructiveCtx, false)?.id,
    "dock.approval.deny",
  );
  // Even Shift+Enter is blocked when overlay is open or in sidebar/inspector/terminal
  assert.equal(
    matchCommand(
      destructiveCmds,
      "shift+enter",
      baseCtx({
        region: "sidebar",
        hasPendingApproval: true,
        approvalRisk: "destructive",
      }),
      false,
    ),
    null,
  );
  assert.equal(
    matchCommand(
      destructiveCmds,
      "shift+enter",
      baseCtx({
        region: "bottom-dock",
        hasOverlay: true,
        hasPendingApproval: true,
        approvalRisk: "destructive",
      }),
      false,
    ),
    null,
  );
});

test("BottomDock question commands support 1-9 options and enforce overlay/region guards", () => {
  let folded = false;
  let selected: string | null = null;
  const questionCmds = createQuestionCommands({
    options: [
      { key: "1", label: "Option 1" },
      { key: "5", label: "Option 5" },
      { key: "9", label: "Option 9" },
    ],
    isFolded: () => folded,
    hasSelectedOption: () => selected !== null,
    onToggleFold: () => {
      folded = !folded;
    },
    onSelectOption: (opt) => {
      selected = opt.label;
    },
    onFocusCustom: () => {},
    onSubmit: () => {},
  });

  const safeQuestionCtx = baseCtx({
    region: "bottom-dock",
    hasPendingQuestion: true,
  });
  assert.equal(
    matchCommand(questionCmds, "tab", safeQuestionCtx, false)?.id,
    "dock.question.toggle-fold",
  );
  assert.equal(
    matchCommand(questionCmds, "5", safeQuestionCtx, false)?.id,
    "dock.question.option-5",
  );
  assert.equal(
    matchCommand(questionCmds, "9", safeQuestionCtx, false)?.id,
    "dock.question.option-9",
  );
  assert.equal(
    matchCommand(questionCmds, "enter", safeQuestionCtx, false),
    null,
  );

  matchCommand(questionCmds, "5", safeQuestionCtx, false)?.run();
  assert.equal(selected, "Option 5");
  assert.equal(
    matchCommand(questionCmds, "enter", safeQuestionCtx, false)?.id,
    "dock.question.submit",
  );

  // Blocked in sidebar / inspector / terminal and when overlay is open
  for (const blockedCtx of [
    baseCtx({ region: "sidebar", hasPendingQuestion: true }),
    baseCtx({ region: "inspector", hasPendingQuestion: true }),
    baseCtx({ region: "terminal", hasPendingQuestion: true }),
    baseCtx({
      region: "bottom-dock",
      hasOverlay: true,
      hasPendingQuestion: true,
    }),
  ]) {
    assert.equal(matchCommand(questionCmds, "1", blockedCtx, false), null);
    assert.equal(matchCommand(questionCmds, "tab", blockedCtx, false), null);
    assert.equal(matchCommand(questionCmds, "enter", blockedCtx, false), null);
  }
});

test("CommandRegistry terminal toggle bindings stay consistent across platforms and display helpers", () => {
  assert.deepEqual(TERMINAL_TOGGLE_BINDINGS, ["mod+4", "ctrl+`"]);
  const cmds: CommandDefinition[] = [
    cmd(TERMINAL_TOGGLE_COMMAND_ID, TERMINAL_TOGGLE_BINDINGS, {
      title: "切换 / 聚焦终端",
      category: "视图",
      inputSafe: true,
      terminalSafe: true,
      regions: ["terminal"],
    }),
  ];

  // Primary display binding comes directly from CommandRegistry (never drifts to mod+`)
  assert.equal(
    getCommandPrimaryBinding(cmds, TERMINAL_TOGGLE_COMMAND_ID, true),
    "⌘4",
  );
  assert.equal(
    getCommandPrimaryBinding(cmds, TERMINAL_TOGGLE_COMMAND_ID, false),
    "Ctrl+4",
  );

  // macOS: Cmd+4 and Ctrl+` match (even inside terminal), while Cmd+` does not
  const macTermCtx = baseCtx({ region: "terminal" });
  assert.equal(
    matchCommand(cmds, "mod+4", macTermCtx, true)?.id,
    TERMINAL_TOGGLE_COMMAND_ID,
  );
  assert.equal(
    matchCommand(cmds, "ctrl+`", macTermCtx, true)?.id,
    TERMINAL_TOGGLE_COMMAND_ID,
  );
  assert.equal(matchCommand(cmds, "mod+`", macTermCtx, true), null);

  // Windows/Linux: Ctrl+4 (mod+4) and Ctrl+` (mod+`) both match even inside terminal
  const pcTermCtx = baseCtx({ region: "terminal" });
  assert.equal(
    matchCommand(cmds, "mod+4", pcTermCtx, false)?.id,
    TERMINAL_TOGGLE_COMMAND_ID,
  );
  assert.equal(
    matchCommand(cmds, "mod+`", pcTermCtx, false)?.id,
    TERMINAL_TOGGLE_COMMAND_ID,
  );
});

test("shift+tab normalizes, formats keycaps, and matches distinctly from tab", () => {
  assert.equal(
    normalizeKeyEvent({ key: "Tab", shiftKey: true }, true),
    "shift+tab",
  );
  assert.equal(
    normalizeKeyEvent({ key: "Tab", shiftKey: true }, false),
    "shift+tab",
  );
  assert.equal(normalizeKeyEvent({ key: "Tab" }, false), "tab");
  assert.equal(formatBinding("shift+tab", true), "⇧Tab");
  assert.equal(formatBinding("shift+tab", false), "Shift+Tab");
  assert.deepEqual(formatBindingKeycaps("shift+tab", true), ["⇧", "Tab"]);
  assert.deepEqual(formatBindingKeycaps("shift+tab", false), ["Shift", "Tab"]);
  assert.deepEqual(formatBindingKeycaps("mod+shift+p", true), ["⌘", "⇧", "P"]);
  assert.deepEqual(formatBindingKeycaps("g s", false), ["G", "S"]);

  const cmds = [
    cmd("composer.cycle-mode", ["shift+tab"], { inputSafe: true }),
    cmd("dock.question.toggle-fold", ["tab"]),
  ];
  const ctx = baseCtx({ region: "composer", isTextInput: true });
  assert.equal(
    matchCommand(cmds, "shift+tab", ctx, true)?.id,
    "composer.cycle-mode",
  );
  assert.equal(
    matchCommand(cmds, "shift+tab", ctx, false)?.id,
    "composer.cycle-mode",
  );
  assert.equal(matchCommand(cmds, "tab", ctx, false), null);
});

test("allowRepeat: false blocks keydown repeats while navigation commands allow repeats", () => {
  const peekCmd = cmd("sidebar.peek", ["space"], { allowRepeat: false });
  const navCmd = cmd("sidebar.cursor-down", ["j", "arrowdown"], {
    allowRepeat: true,
  });
  const defaultCmd = cmd("nav.next", ["n"]);

  assert.equal(isCommandRepeatAllowed(peekCmd, false), true);
  assert.equal(isCommandRepeatAllowed(peekCmd, true), false);
  assert.equal(isCommandRepeatAllowed(navCmd, false), true);
  assert.equal(isCommandRepeatAllowed(navCmd, true), true);
  assert.equal(isCommandRepeatAllowed(defaultCmd, false), true);
  assert.equal(isCommandRepeatAllowed(defaultCmd, true), true);
});

test("Space 240ms peek state machine distinguishes short-press toggle and long-press hold", () => {
  assert.equal(SPACE_PEEK_HOLD_MS, 240);

  // Short press (< 240ms): keydown opens, keyup keeps peek open
  const openDown = resolveSpacePeekDown(null, "s1", 1000);
  assert.equal(openDown.action, "open");
  assert.deepEqual(openDown.press, {
    sessionId: "s1",
    downAt: 1000,
    openedOnDown: true,
    holdMode: false,
  });
  assert.equal(resolveSpacePeekHold(openDown.press, 1239)?.holdMode, false);
  assert.deepEqual(resolveSpacePeekUp(openDown.press, 1239), {
    action: "keep",
    press: null,
  });

  // Second press on the already-peeking row closes immediately, and keyup is a noop even if held
  const closeDown = resolveSpacePeekDown("s1", "s1", 2000);
  assert.equal(closeDown.action, "close");
  assert.equal(closeDown.press.openedOnDown, false);
  assert.equal(resolveSpacePeekHold(closeDown.press, 2500)?.holdMode, false);
  assert.deepEqual(resolveSpacePeekUp(closeDown.press, 2500), {
    action: "noop",
    press: null,
  });

  // Long press (>= 240ms): transitions into holdMode at 240ms and auto-closes on keyup
  const holdDown = resolveSpacePeekDown(null, "s2", 3000);
  const held = resolveSpacePeekHold(holdDown.press, 3240);
  assert.equal(held?.holdMode, true);
  assert.deepEqual(resolveSpacePeekUp(held, 3400), {
    action: "close",
    press: null,
  });

  // Even if timer hasn't fired yet, releasing at >= 240ms still closes
  assert.deepEqual(resolveSpacePeekUp(holdDown.press, 3240), {
    action: "close",
    press: null,
  });

  // Opening peek on a different session switches target and arms hold detection
  const switchDown = resolveSpacePeekDown("s1", "s2", 4000);
  assert.equal(switchDown.action, "open");
  assert.equal(switchDown.press.sessionId, "s2");
  assert.equal(switchDown.press.openedOnDown, true);

  // Releasing without active press is a noop
  assert.deepEqual(resolveSpacePeekUp(null, 5000), {
    action: "noop",
    press: null,
  });
});

test("FocusRegionId defines all 8 regions and ShortcutSheet REGION_LABELS maps them cleanly without banned jargon", () => {
  assert.deepEqual(FOCUS_REGION_IDS, [
    "sidebar",
    "stream",
    "composer",
    "bottom-dock",
    "inspector",
    "terminal",
    "quick-summon",
    "sidecar-ask",
  ]);

  const sheetSource = readFileSync(
    new URL("../renderer/components/ShortcutSheet.tsx", import.meta.url),
    "utf8",
  );
  assert.match(sheetSource, /'quick-summon':\s*'随手唤起'/);
  assert.match(sheetSource, /'sidecar-ask':\s*'便签问答'/);

  const bannedJargon = [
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
  for (const term of bannedJargon) {
    assert.equal(
      sheetSource.includes(term),
      false,
      `ShortcutSheet.tsx must not contain banned term: ${term}`,
    );
  }
});

test("resolveEscapeLayer enforces all 9 IME-safe priority layers in exact order", () => {
  // Layer 1: IME composition (isComposing || keyCode === 229) preempts everything
  assert.equal(isImeComposingEvent({ key: "Escape", isComposing: true }), true);
  assert.equal(isImeComposingEvent({ key: "Escape", keyCode: 229 }), true);
  assert.equal(isImeComposingEvent({ key: "Escape", keyCode: 27 }), false);
  assert.equal(
    resolveEscapeLayer(
      baseCtx({
        isComposing: true,
        hasOverlay: true,
        quickSummonOpen: true,
        chordPrefix: "g",
        nodePeekOpen: true,
        region: "sidecar-ask",
        isTextInput: true,
        isStreaming: true,
      }),
      900,
      1000,
    ),
    "noop",
  );
  assert.equal(
    resolveEscapeLayer(
      baseCtx({
        isComposing: false,
        keyCode: 229,
        hasOverlay: true,
        quickSummonOpen: true,
        chordPrefix: "g",
        nodePeekOpen: true,
      }),
      900,
      1000,
    ),
    "noop",
  );

  // Layer 2: overlayCount > 0 || shortcutSheetOpen preempts quickSummon & below
  assert.equal(
    resolveEscapeLayer(
      baseCtx({
        hasOverlay: true,
        quickSummonOpen: true,
        chordPrefix: "g",
        nodePeekOpen: true,
        region: "sidecar-ask",
        isTextInput: true,
      }),
      null,
      1000,
    ),
    "close-overlay",
  );

  // Layer 3: quickSummonOpen preempts chordPrefix, nodePeekOpen, sidecar-ask, terminal, text input
  assert.equal(
    resolveEscapeLayer(
      baseCtx({
        quickSummonOpen: true,
        chordPrefix: "g",
        nodePeekOpen: true,
        region: "quick-summon",
        isTextInput: true,
        isStreaming: true,
      }),
      900,
      1000,
    ),
    "close-quick-summon",
  );
  assert.equal(
    resolveEscapeLayer(
      baseCtx({
        quickSummonOpen: true,
        region: "terminal",
        isTextInput: true,
      }),
      null,
      1000,
    ),
    "close-quick-summon",
  );

  // Layer 4: chordPrefix !== null preempts nodePeekOpen, sidecar-ask, terminal, text input
  assert.equal(
    resolveEscapeLayer(
      baseCtx({
        chordPrefix: "[",
        nodePeekOpen: true,
        region: "sidecar-ask",
        isTextInput: true,
      }),
      null,
      1000,
    ),
    "cancel-chord",
  );

  // Layer 5: nodePeekOpen preempts sidecar-ask, terminal, text input, streaming
  assert.equal(
    resolveEscapeLayer(
      baseCtx({
        nodePeekOpen: true,
        region: "sidecar-ask",
        isTextInput: true,
        isStreaming: true,
      }),
      900,
      1000,
    ),
    "close-node-peek",
  );

  // Layer 6: sidecar-ask blurs text input first, then closes sidecar on next Esc
  assert.equal(
    resolveEscapeLayer(
      baseCtx({
        region: "sidecar-ask",
        isTextInput: true,
        isStreaming: true,
      }),
      900,
      1000,
    ),
    "blur-input",
  );
  assert.equal(
    resolveEscapeLayer(
      baseCtx({
        region: "sidecar-ask",
        isTextInput: false,
        isStreaming: true,
      }),
      900,
      1000,
    ),
    "close-sidecar",
  );

  // Layer 7: terminal passes Esc through to PTY
  assert.equal(
    resolveEscapeLayer(
      baseCtx({
        region: "terminal",
        isTextInput: true,
        isStreaming: true,
      }),
      900,
      1000,
    ),
    "noop",
  );

  // Layer 8: text input in other regions blurs input without killing stream
  assert.equal(
    resolveEscapeLayer(
      baseCtx({
        region: "composer",
        isTextInput: true,
        isStreaming: true,
      }),
      900,
      1000,
    ),
    "blur-input",
  );

  // Layer 9: streaming 1200ms double-tap abort / idle return-stream
  assert.equal(
    resolveEscapeLayer(baseCtx({ isStreaming: true }), null, 1000),
    "confirm-stop",
  );
  assert.equal(
    resolveEscapeLayer(
      baseCtx({ isStreaming: true }),
      1000,
      1000 + ESC_STOP_WINDOW_MS,
    ),
    "stop-run",
  );
  assert.equal(
    resolveEscapeLayer(
      baseCtx({ isStreaming: true }),
      1000,
      1000 + ESC_STOP_WINDOW_MS + 1,
    ),
    "confirm-stop",
  );
  assert.equal(
    resolveEscapeLayer(baseCtx({ region: "inspector" }), null, 1000),
    "return-stream",
  );
});

test("quick-summon Mod+1..3 inputSafe commands cleanly preempt global nav.focus-* regardless of order", () => {
  const picked: string[] = [];
  const globalNavCmds: CommandDefinition[] = [
    cmd("nav.focus-sidebar", ["mod+1"], {
      inputSafe: true,
      regions: ["sidebar"],
    }),
    cmd("nav.focus-stream", ["mod+2"], {
      inputSafe: true,
      regions: ["stream", "composer"],
    }),
    cmd("nav.toggle-inspector", ["mod+3"], {
      inputSafe: true,
      regions: ["inspector"],
      when: () => true,
    }),
  ];
  const quickSummonCmds = createQuickSummonModeCommands({
    onSelectCapture: () => picked.push("capture"),
    onSelectDispatch: () => picked.push("dispatch"),
    onSelectAsk: () => picked.push("ask"),
  });

  // Also test minimal quick-summon commands without manual priority (regionBonus breaks tie over nav.toggle-inspector)
  const minimalQuickSummonCmds: CommandDefinition[] = [
    cmd("qs.mod1", ["mod+1"], {
      inputSafe: true,
      regions: ["quick-summon"],
      when: (c) => c.region === "quick-summon",
    }),
    cmd("qs.mod2", ["mod+2"], {
      inputSafe: true,
      regions: ["quick-summon"],
      when: (c) => c.region === "quick-summon",
    }),
    cmd("qs.mod3", ["mod+3"], {
      inputSafe: true,
      regions: ["quick-summon"],
      when: (c) => c.region === "quick-summon",
    }),
  ];

  const qsInputCtx = baseCtx({
    region: "quick-summon",
    isTextInput: true,
    quickSummonOpen: true,
  });
  const qsButtonCtx = baseCtx({
    region: "quick-summon",
    isTextInput: false,
    quickSummonOpen: true,
  });

  for (const ordered of [
    [...globalNavCmds, ...quickSummonCmds],
    [...quickSummonCmds, ...globalNavCmds],
  ]) {
    for (const ctx of [qsInputCtx, qsButtonCtx]) {
      assert.equal(
        matchCommand(ordered, "mod+1", ctx, true)?.id,
        "quick-summon.mode-capture",
      );
      assert.equal(
        matchCommand(ordered, "mod+2", ctx, true)?.id,
        "quick-summon.mode-dispatch",
      );
      assert.equal(
        matchCommand(ordered, "mod+3", ctx, true)?.id,
        "quick-summon.mode-ask",
      );
      assert.equal(
        matchCommand(ordered, "mod+3", ctx, false)?.id,
        "quick-summon.mode-ask",
      );
    }

    // Outside quick-summon, Mod+1..3 cleanly resolve to global nav.focus-*
    for (const region of [
      "sidebar",
      "stream",
      "composer",
      "inspector",
      "sidecar-ask",
    ] as const) {
      const outsideCtx = baseCtx({ region, isTextInput: region === "composer" });
      assert.equal(
        matchCommand(ordered, "mod+1", outsideCtx, true)?.id,
        "nav.focus-sidebar",
      );
      assert.equal(
        matchCommand(ordered, "mod+2", outsideCtx, true)?.id,
        "nav.focus-stream",
      );
      assert.equal(
        matchCommand(ordered, "mod+3", outsideCtx, true)?.id,
        "nav.toggle-inspector",
      );
    }
  }

  // Even without explicit priority, quick-summon region specificity beats global nav.toggle-inspector (which has `when`)
  for (const ordered of [
    [...globalNavCmds, ...minimalQuickSummonCmds],
    [...minimalQuickSummonCmds, ...globalNavCmds],
  ]) {
    assert.equal(
      matchCommand(ordered, "mod+1", qsInputCtx, true)?.id,
      "qs.mod1",
    );
    assert.equal(
      matchCommand(ordered, "mod+2", qsInputCtx, true)?.id,
      "qs.mod2",
    );
    assert.equal(
      matchCommand(ordered, "mod+3", qsInputCtx, true)?.id,
      "qs.mod3",
    );
  }

  matchCommand(quickSummonCmds, "mod+1", qsInputCtx, true)?.run();
  matchCommand(quickSummonCmds, "mod+2", qsInputCtx, true)?.run();
  matchCommand(quickSummonCmds, "mod+3", qsInputCtx, true)?.run();
  assert.deepEqual(picked, ["capture", "dispatch", "ask"]);
});

test("Phase 4 canonical bindings and chords (Mod+J, Mod+Shift+J, Mod+Shift+C, [ s, ] s, g m/w, g p, Mod+[)", () => {
  assert.equal(QUICK_SUMMON_COMMAND_ID, "chief.quick-summon");
  assert.deepEqual(QUICK_SUMMON_BINDINGS, ["mod+j"]);
  assert.equal(SIDECAR_TOGGLE_COMMAND_ID, "sidecar.toggle");
  assert.deepEqual(SIDECAR_TOGGLE_BINDINGS, ["mod+shift+j"]);
  assert.equal(
    VIEWPORT_CONTEXT_TOGGLE_COMMAND_ID,
    "chief.toggle-viewport-context",
  );
  assert.deepEqual(VIEWPORT_CONTEXT_TOGGLE_BINDINGS, ["mod+shift+c"]);
  assert.equal(SUBAGENT_PREV_SIBLING_COMMAND_ID, "chord.subagent-prev");
  assert.deepEqual(SUBAGENT_PREV_SIBLING_BINDINGS, ["[ s"]);
  assert.equal(SUBAGENT_NEXT_SIBLING_COMMAND_ID, "chord.subagent-next");
  assert.deepEqual(SUBAGENT_NEXT_SIBLING_BINDINGS, ["] s"]);
  assert.deepEqual(OVERVIEW_COMMAND_BINDINGS, ["g m", "g w"]);
  assert.deepEqual(PARENT_SESSION_COMMAND_BINDINGS, ["g p"]);
  assert.deepEqual(NAV_BACK_STACK_BINDINGS, ["mod+["]);

  const cmds: CommandDefinition[] = [
    cmd(QUICK_SUMMON_COMMAND_ID, QUICK_SUMMON_BINDINGS, {
      inputSafe: true,
      terminalSafe: true,
    }),
    cmd(SIDECAR_TOGGLE_COMMAND_ID, SIDECAR_TOGGLE_BINDINGS, {
      inputSafe: true,
      terminalSafe: true,
    }),
    cmd(VIEWPORT_CONTEXT_TOGGLE_COMMAND_ID, VIEWPORT_CONTEXT_TOGGLE_BINDINGS, {
      inputSafe: true,
    }),
    cmd(SUBAGENT_PREV_SIBLING_COMMAND_ID, SUBAGENT_PREV_SIBLING_BINDINGS, {
      chordLabel: "上一个子代理",
      when: (c) => !c.hasOverlay,
    }),
    cmd(SUBAGENT_NEXT_SIBLING_COMMAND_ID, SUBAGENT_NEXT_SIBLING_BINDINGS, {
      chordLabel: "下一个子代理",
      when: (c) => !c.hasOverlay,
    }),
    cmd("work.open-ledger", OVERVIEW_COMMAND_BINDINGS, {
      chordLabel: "全局总览",
      when: (c) => !c.hasOverlay,
    }),
    cmd("chord.parent-session", PARENT_SESSION_COMMAND_BINDINGS, {
      chordLabel: "父会话",
      when: (c) => !c.hasOverlay,
    }),
    cmd("nav.back-stack", NAV_BACK_STACK_BINDINGS, {
      when: (c) => !c.hasOverlay,
    }),
  ];

  // Key event normalization across macOS and Linux/Windows
  assert.equal(normalizeKeyEvent({ key: "j", metaKey: true }, true), "mod+j");
  assert.equal(normalizeKeyEvent({ key: "j", ctrlKey: true }, false), "mod+j");
  assert.equal(
    normalizeKeyEvent({ key: "J", metaKey: true, shiftKey: true }, true),
    "mod+shift+j",
  );
  assert.equal(
    normalizeKeyEvent({ key: "C", ctrlKey: true, shiftKey: true }, false),
    "mod+shift+c",
  );
  assert.equal(normalizeKeyEvent({ key: "[", metaKey: true }, true), "mod+[");
  assert.equal(normalizeKeyEvent({ key: "[", ctrlKey: true }, false), "mod+[");
  assert.equal(normalizeKeyEvent({ key: "[" }, true), "[");
  assert.equal(normalizeKeyEvent({ key: "]" }, false), "]");

  // Direct matching for Mod+J, Mod+Shift+J, Mod+Shift+C, Mod+[
  const composerCtx = baseCtx({ region: "composer", isTextInput: true });
  const termCtx = baseCtx({ region: "terminal" });
  const streamCtx = baseCtx({ region: "stream" });
  assert.equal(
    matchCommand(cmds, "mod+j", composerCtx, true)?.id,
    QUICK_SUMMON_COMMAND_ID,
  );
  assert.equal(
    matchCommand(cmds, "mod+j", termCtx, false)?.id,
    QUICK_SUMMON_COMMAND_ID,
  );
  assert.equal(
    matchCommand(cmds, "mod+shift+j", composerCtx, true)?.id,
    SIDECAR_TOGGLE_COMMAND_ID,
  );
  assert.equal(
    matchCommand(cmds, "mod+shift+j", termCtx, true)?.id,
    SIDECAR_TOGGLE_COMMAND_ID,
  );
  assert.equal(
    matchCommand(cmds, "mod+shift+c", composerCtx, true)?.id,
    VIEWPORT_CONTEXT_TOGGLE_COMMAND_ID,
  );
  assert.equal(
    matchCommand(cmds, "mod+[", streamCtx, true)?.id,
    "nav.back-stack",
  );

  // Chords: [ s, ] s, g m, g w, g p
  assert.equal(isChordPrefix(cmds, "[", streamCtx, true), true);
  assert.equal(isChordPrefix(cmds, "]", streamCtx, false), true);
  assert.equal(isChordPrefix(cmds, "g", streamCtx, true), true);
  assert.equal(
    matchCommand(cmds, "s", baseCtx({ chordPrefix: "[" }), true)?.id,
    SUBAGENT_PREV_SIBLING_COMMAND_ID,
  );
  assert.equal(
    matchCommand(cmds, "s", baseCtx({ chordPrefix: "]" }), false)?.id,
    SUBAGENT_NEXT_SIBLING_COMMAND_ID,
  );
  assert.equal(
    matchCommand(cmds, "m", baseCtx({ chordPrefix: "g" }), true)?.id,
    "work.open-ledger",
  );
  assert.equal(
    matchCommand(cmds, "w", baseCtx({ chordPrefix: "g" }), false)?.id,
    "work.open-ledger",
  );
  assert.equal(
    matchCommand(cmds, "p", baseCtx({ chordPrefix: "g" }), true)?.id,
    "chord.parent-session",
  );

  // Chord hints for [ and ]
  assert.deepEqual(
    getChordHints(cmds, "[", streamCtx, true).map((e) => ({
      key: e.key,
      label: e.label,
    })),
    [{ key: "s", label: "上一个子代理" }],
  );
  assert.deepEqual(
    getChordHints(cmds, "]", streamCtx, false).map((e) => ({
      key: e.key,
      label: e.label,
    })),
    [{ key: "s", label: "下一个子代理" }],
  );

  // Chords are suppressed when QuickSummonBar is open or during IME keyCode 229
  assert.equal(
    isChordPrefix(cmds, "[", baseCtx({ quickSummonOpen: true }), true),
    false,
  );
  assert.equal(
    isChordPrefix(cmds, "g", baseCtx({ keyCode: 229 }), true),
    false,
  );
  assert.deepEqual(
    getChordHints(cmds, "g", baseCtx({ quickSummonOpen: true }), true),
    [],
  );

  // Display formatting
  assert.equal(formatBinding("mod+j", true), "⌘J");
  assert.equal(formatBinding("mod+shift+j", true), "⌘⇧J");
  assert.equal(formatBinding("mod+shift+c", false), "Ctrl+Shift+C");
  assert.equal(formatBinding("[ s", true), "[ S");
  assert.equal(formatBinding("] s", false), "] S");
  assert.equal(formatBinding("mod+[", true), "⌘[");
  assert.deepEqual(formatBindingKeycaps("[ s", true), ["[", "S"]);
  assert.deepEqual(formatBindingKeycaps("mod+[", false), ["Ctrl", "["]);
});

test("Decision-card single keys remain blocked in quick-summon/sidecar-ask and scoped to bottom-dock or [data-decision-queue]", () => {
  const approvalCmds = createApprovalCommands({
    isDestructive: false,
    onAllowOnce: () => {},
    onAllowSession: () => {},
    onDeny: () => {},
    onFocusRedirect: () => {},
  });
  const destructiveCmds = createApprovalCommands({
    isDestructive: true,
    onAllowOnce: () => {},
    onAllowSession: () => {},
    onDeny: () => {},
    onFocusRedirect: () => {},
  });

  // New regions (quick-summon, sidecar-ask) and quickSummonOpen=true must block single-key approvals
  for (const blockedCtx of [
    baseCtx({
      region: "quick-summon",
      hasPendingApproval: true,
      approvalRisk: "standard",
    }),
    baseCtx({
      region: "sidecar-ask",
      hasPendingApproval: true,
      approvalRisk: "standard",
    }),
    baseCtx({
      region: "stream",
      quickSummonOpen: true,
      hasPendingApproval: true,
      approvalRisk: "standard",
    }),
    baseCtx({
      region: "bottom-dock",
      keyCode: 229,
      hasPendingApproval: true,
      approvalRisk: "standard",
    }),
  ]) {
    assert.equal(isBottomDockShortcutContext(blockedCtx), false);
    assert.equal(isDecisionQueueShortcutContext(blockedCtx), false);
    for (const k of ["1", "y", "2", "n", "r"]) {
      assert.equal(matchCommand(approvalCmds, k, blockedCtx, false), null);
    }
  }

  // Strictly scoped decision queue context allows bottom-dock and [data-decision-queue] container only
  const inQueueCtx = baseCtx({
    region: "stream",
    inDecisionQueue: true,
    hasPendingApproval: true,
    approvalRisk: "standard",
  });
  const bareStreamCtx = baseCtx({
    region: "stream",
    inDecisionQueue: false,
    hasPendingApproval: true,
    approvalRisk: "standard",
  });
  assert.equal(isDecisionQueueShortcutContext(inQueueCtx), true);
  assert.equal(isDecisionQueueShortcutContext(bareStreamCtx), false);
  assert.equal(
    isDecisionQueueShortcutContext(
      baseCtx({ region: "bottom-dock", hasPendingApproval: true }),
    ),
    true,
  );
  // Even with inDecisionQueue=true, text input, overlay, quickSummonOpen, or terminal still block
  assert.equal(
    isDecisionQueueShortcutContext(
      baseCtx({ region: "stream", inDecisionQueue: true, isTextInput: true }),
    ),
    false,
  );
  assert.equal(
    isDecisionQueueShortcutContext(
      baseCtx({ region: "terminal", inDecisionQueue: true }),
    ),
    false,
  );
  assert.equal(
    isDecisionQueueShortcutContext(
      baseCtx({
        region: "stream",
        inDecisionQueue: true,
        quickSummonOpen: true,
      }),
    ),
    false,
  );

  // Destructive Shift+Enter inside [data-decision-queue] is allowed, blocked when quickSummonOpen=true
  assert.equal(
    matchCommand(
      destructiveCmds,
      "shift+enter",
      baseCtx({
        region: "inspector",
        inDecisionQueue: true,
        hasPendingApproval: true,
        approvalRisk: "destructive",
      }),
      false,
    )?.id,
    "dock.approval.allow-destructive",
  );
  assert.equal(
    matchCommand(
      destructiveCmds,
      "shift+enter",
      baseCtx({
        region: "bottom-dock",
        quickSummonOpen: true,
        hasPendingApproval: true,
        approvalRisk: "destructive",
      }),
      false,
    ),
    null,
  );
});
