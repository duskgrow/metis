import assert from "node:assert/strict";
import test from "node:test";
import {
  createApprovalCommands,
  createQuestionCommands,
  ESC_STOP_WINDOW_MS,
  formatBinding,
  formatBindingKeycaps,
  getChordHints,
  getCommandPrimaryBinding,
  isBottomDockShortcutContext,
  isChordPrefix,
  isCommandRepeatAllowed,
  isMacPlatform,
  matchCommand,
  normalizeKeyEvent,
  resolveEscapeLayer,
  resolveSpacePeekDown,
  resolveSpacePeekHold,
  resolveSpacePeekUp,
  SPACE_PEEK_HOLD_MS,
  TERMINAL_TOGGLE_BINDINGS,
  TERMINAL_TOGGLE_COMMAND_ID,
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
