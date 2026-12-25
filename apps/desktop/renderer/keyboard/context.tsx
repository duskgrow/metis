import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  CHORD_HINT_DELAY_MS,
  CHORD_TIMEOUT_MS,
  ESC_STOP_WINDOW_MS,
  FOCUS_REGION_IDS,
  isChordPrefix,
  isCommandRepeatAllowed,
  isImeComposingEvent,
  isMacPlatform,
  matchCommand,
  normalizeKeyEvent,
  resolveEscapeLayer,
} from "./registry";
import type {
  ApprovalRiskLevel,
  CommandDefinition,
  FocusRegionId,
  KeyContext,
} from "./types";

const VALID_FOCUS_REGIONS: ReadonlySet<string> = new Set(FOCUS_REGION_IDS);

export interface KeyboardProviderProps {
  children: ReactNode;
  hasOverlay?: boolean;
  quickSummonOpen?: boolean;
  nodePeekOpen?: boolean;
  hasPendingApproval?: boolean;
  approvalRisk?: ApprovalRiskLevel;
  hasPendingQuestion?: boolean;
  isStreaming?: boolean;
  onCloseOverlay?: () => void;
  onCloseQuickSummon?: () => void;
  onCloseNodePeek?: () => void;
  onCloseSidecar?: () => void;
  onStopRun?: () => void;
  onFocusRegion?: (region: FocusRegionId) => void;
}

export interface KeyboardContextValue {
  activeRegion: FocusRegionId;
  focusRegion: (id: FocusRegionId) => void;
  toggleFocus: (target: FocusRegionId, fallback?: FocusRegionId) => void;
  sidebarCursorId: string | null;
  setSidebarCursorId: (id: string | null) => void;
  pendingChord: string | null;
  showChordHint: boolean;
  escStopHint: boolean;
  shortcutSheetOpen: boolean;
  setShortcutSheetOpen: (open: boolean) => void;
  hasOverlay: boolean;
  registerOverlay: () => () => void;
  quickSummonOpen: boolean;
  setQuickSummonOpen: (open: boolean) => void;
  registerQuickSummon: (onClose?: () => void) => () => void;
  nodePeekOpen: boolean;
  setNodePeekOpen: (open: boolean) => void;
  registerNodePeek: (onClose?: () => void) => () => void;
  registerSidecarClose: (onClose: () => void) => () => void;
  commands: readonly CommandDefinition[];
  registerCommands: (cmds: readonly CommandDefinition[]) => () => void;
  isMac: boolean;
}

const KeyboardContext = createContext<KeyboardContextValue | null>(null);

function invokeLatestHandler(
  handlers: ReadonlyMap<symbol, () => void>,
  fallback?: () => void,
): void {
  let latest: (() => void) | undefined;
  for (const fn of handlers.values()) {
    latest = fn;
  }
  if (latest) latest();
  else fallback?.();
}

function isTextInputElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    (el as HTMLElement).isContentEditable === true
  );
}

function detectRegion(
  el: Element | null,
  fallback: FocusRegionId,
): FocusRegionId {
  const attr = el
    ?.closest?.("[data-focus-region]")
    ?.getAttribute("data-focus-region");
  if (attr && VALID_FOCUS_REGIONS.has(attr)) {
    return attr as FocusRegionId;
  }
  return fallback;
}

export function KeyboardProvider({
  children,
  hasOverlay = false,
  quickSummonOpen: quickSummonOpenProp = false,
  nodePeekOpen: nodePeekOpenProp = false,
  hasPendingApproval = false,
  approvalRisk = "none",
  hasPendingQuestion = false,
  isStreaming = false,
  onCloseOverlay,
  onCloseQuickSummon,
  onCloseNodePeek,
  onCloseSidecar,
  onStopRun,
  onFocusRegion,
}: KeyboardProviderProps) {
  const isMac = useMemo(() => isMacPlatform(), []);
  const [activeRegion, setActiveRegion] = useState<FocusRegionId>("stream");
  const [sidebarCursorId, setSidebarCursorId] = useState<string | null>(null);
  const [pendingChord, setPendingChord] = useState<string | null>(null);
  const [showChordHint, setShowChordHint] = useState(false);
  const [escStopHint, setEscStopHint] = useState(false);
  const [shortcutSheetOpen, setShortcutSheetOpen] = useState(false);
  const [overlayCount, setOverlayCount] = useState(0);
  const [quickSummonStateOpen, setQuickSummonStateOpen] = useState(false);
  const [quickSummonRegCount, setQuickSummonRegCount] = useState(0);
  const [nodePeekStateOpen, setNodePeekStateOpen] = useState(false);
  const [nodePeekRegCount, setNodePeekRegCount] = useState(0);
  const [commandsVersion, setCommandsVersion] = useState(0);

  const effectiveHasOverlay = Boolean(hasOverlay) || overlayCount > 0;
  const effectiveQuickSummonOpen =
    Boolean(quickSummonOpenProp) ||
    quickSummonStateOpen ||
    quickSummonRegCount > 0;
  const effectiveNodePeekOpen =
    Boolean(nodePeekOpenProp) || nodePeekStateOpen || nodePeekRegCount > 0;

  const registryRef = useRef<Map<symbol, readonly CommandDefinition[]>>(
    new Map(),
  );
  const quickSummonHandlersRef = useRef<Map<symbol, () => void>>(new Map());
  const nodePeekHandlersRef = useRef<Map<symbol, () => void>>(new Map());
  const sidecarHandlersRef = useRef<Map<symbol, () => void>>(new Map());
  const prevRegionRef = useRef<FocusRegionId>("stream");
  const lastEscAtRef = useRef<number | null>(null);
  const timersRef = useRef<{
    hint: number | null;
    cancel: number | null;
    esc: number | null;
  }>({
    hint: null,
    cancel: null,
    esc: null,
  });

  const clearChordTimers = useCallback(() => {
    if (timersRef.current.hint !== null)
      window.clearTimeout(timersRef.current.hint);
    if (timersRef.current.cancel !== null)
      window.clearTimeout(timersRef.current.cancel);
    timersRef.current.hint = null;
    timersRef.current.cancel = null;
  }, []);

  const clearChord = useCallback(() => {
    clearChordTimers();
    setPendingChord(null);
    setShowChordHint(false);
  }, [clearChordTimers]);

  useEffect(
    () => () => {
      clearChordTimers();
      if (timersRef.current.esc !== null)
        window.clearTimeout(timersRef.current.esc);
    },
    [clearChordTimers],
  );

  const focusRegion = useCallback(
    (id: FocusRegionId) => {
      setActiveRegion((prev) => {
        if (prev !== id) prevRegionRef.current = prev;
        return id;
      });
      onFocusRegion?.(id);
      const box = document.querySelector<HTMLElement>(
        `[data-focus-region="${id}"]`,
      );
      if (box) {
        const rawPrimary =
          id === "terminal"
            ? (box.querySelector<HTMLElement>(
                ".terminal-tab-pane.active .xterm-helper-textarea",
              ) ??
              box.querySelector<HTMLElement>(
                '[data-focus-primary="true"] .xterm-helper-textarea',
              ) ??
              box.querySelector<HTMLElement>(".xterm-helper-textarea") ??
              box.querySelector<HTMLElement>('[data-focus-primary="true"]'))
            : box.querySelector<HTMLElement>('[data-focus-primary="true"]');
        const primary =
          rawPrimary && (rawPrimary as HTMLButtonElement).disabled
            ? null
            : rawPrimary;
        (primary ?? box).focus({ preventScroll: true });
      }
    },
    [onFocusRegion],
  );

  const toggleFocus = useCallback(
    (target: FocusRegionId, fallback: FocusRegionId = "stream") => {
      if (activeRegion === target) {
        focusRegion(
          prevRegionRef.current !== target ? prevRegionRef.current : fallback,
        );
      } else {
        focusRegion(target);
      }
    },
    [activeRegion, focusRegion],
  );

  const registerOverlay = useCallback(() => {
    setOverlayCount((c) => c + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      setOverlayCount((c) => Math.max(0, c - 1));
    };
  }, []);

  const registerQuickSummon = useCallback((onClose?: () => void) => {
    const token = Symbol("kb-quick-summon");
    setQuickSummonRegCount((c) => c + 1);
    if (onClose) quickSummonHandlersRef.current.set(token, onClose);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      quickSummonHandlersRef.current.delete(token);
      setQuickSummonRegCount((c) => Math.max(0, c - 1));
    };
  }, []);

  const registerNodePeek = useCallback((onClose?: () => void) => {
    const token = Symbol("kb-node-peek");
    setNodePeekRegCount((c) => c + 1);
    if (onClose) nodePeekHandlersRef.current.set(token, onClose);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      nodePeekHandlersRef.current.delete(token);
      setNodePeekRegCount((c) => Math.max(0, c - 1));
    };
  }, []);

  const registerSidecarClose = useCallback((onClose: () => void) => {
    const token = Symbol("kb-sidecar-close");
    sidecarHandlersRef.current.set(token, onClose);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      sidecarHandlersRef.current.delete(token);
    };
  }, []);

  const registerCommands = useCallback((cmds: readonly CommandDefinition[]) => {
    const token = Symbol("kb-cmds");
    registryRef.current.set(token, cmds);
    setCommandsVersion((v) => v + 1);
    return () => {
      registryRef.current.delete(token);
      setCommandsVersion((v) => v + 1);
    };
  }, []);

  const commands = useMemo<readonly CommandDefinition[]>(() => {
    void commandsVersion;
    const all: CommandDefinition[] = [
      {
        id: "help.shortcuts",
        title: "快捷键速查表",
        category: "视图",
        description: "查看键盘导航与快捷键",
        keywords: ["shortcuts", "keyboard", "help", "快捷键", "速查", "帮助"],
        defaultBindings: ["?"],
        when: (ctx) => !ctx.hasOverlay,
        run: () => setShortcutSheetOpen((v) => !v),
      },
    ];
    for (const group of registryRef.current.values()) all.push(...group);
    return all;
  }, [commandsVersion]);

  useEffect(() => {
    document.documentElement.dataset.activeRegion = activeRegion;
  }, [activeRegion]);

  useEffect(() => {
    const onPointer = () => {
      document.documentElement.dataset.kbNav = "false";
    };
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      const attr = target
        ?.closest?.("[data-focus-region]")
        ?.getAttribute("data-focus-region");
      if (attr && VALID_FOCUS_REGIONS.has(attr)) {
        const region = attr as FocusRegionId;
        setActiveRegion((prev) => {
          if (prev !== region) prevRegionRef.current = prev;
          return region;
        });
      }
    };
    window.addEventListener("pointerdown", onPointer, { passive: true });
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("focusin", onFocusIn, true);
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      document.documentElement.dataset.kbNav = "true";
      const key = normalizeKeyEvent(e, isMac);
      if (!key) return;

      const activeEl = document.activeElement;
      const hasDomOverlay =
        typeof document.querySelector === "function" &&
        Boolean(
          document.querySelector(
            ".modal-backdrop, .popover-menu, .session-context-menu, .cmdk-modal, .work-modal-backdrop, .work-drawer-backdrop",
          ),
        );
      const ctx: KeyContext = {
        region: detectRegion(activeEl, activeRegion),
        isTextInput: isTextInputElement(activeEl),
        isComposing: isImeComposingEvent(e),
        keyCode: e.keyCode,
        hasOverlay: effectiveHasOverlay || shortcutSheetOpen || hasDomOverlay,
        quickSummonOpen: effectiveQuickSummonOpen,
        nodePeekOpen: effectiveNodePeekOpen,
        inDecisionQueue: Boolean(activeEl?.closest?.("[data-decision-queue]")),
        hasPendingApproval,
        approvalRisk,
        hasPendingQuestion,
        isStreaming,
        chordPrefix: pendingChord,
      };

      if (key === "escape") {
        const action = resolveEscapeLayer(
          ctx,
          lastEscAtRef.current,
          Date.now(),
          ESC_STOP_WINDOW_MS,
        );
        if (action === "noop") return;
        e.preventDefault();
        if (action === "close-overlay") {
          if (shortcutSheetOpen) setShortcutSheetOpen(false);
          else if (hasOverlay) onCloseOverlay?.();
        } else if (action === "close-quick-summon") {
          setQuickSummonStateOpen(false);
          invokeLatestHandler(
            quickSummonHandlersRef.current,
            onCloseQuickSummon,
          );
        } else if (action === "cancel-chord") {
          clearChord();
        } else if (action === "close-node-peek") {
          setNodePeekStateOpen(false);
          invokeLatestHandler(nodePeekHandlersRef.current, onCloseNodePeek);
        } else if (action === "close-sidecar") {
          invokeLatestHandler(sidecarHandlersRef.current, onCloseSidecar);
        } else if (action === "blur-input") {
          if (activeEl instanceof HTMLElement) activeEl.blur();
        } else if (action === "confirm-stop") {
          lastEscAtRef.current = Date.now();
          setEscStopHint(true);
          if (timersRef.current.esc !== null)
            window.clearTimeout(timersRef.current.esc);
          timersRef.current.esc = window.setTimeout(() => {
            lastEscAtRef.current = null;
            setEscStopHint(false);
          }, ESC_STOP_WINDOW_MS);
        } else if (action === "stop-run") {
          lastEscAtRef.current = null;
          setEscStopHint(false);
          if (timersRef.current.esc !== null)
            window.clearTimeout(timersRef.current.esc);
          onStopRun?.();
        } else {
          focusRegion("stream");
        }
        return;
      }

      if (pendingChord) {
        if (e.repeat) {
          e.preventDefault();
          return;
        }
        const matched = matchCommand(commands, key, ctx, isMac);
        clearChord();
        if (matched) {
          e.preventDefault();
          matched.run();
        }
        return;
      }

      const matched = matchCommand(commands, key, ctx, isMac);
      if (matched) {
        e.preventDefault();
        if (isCommandRepeatAllowed(matched, e.repeat)) {
          matched.run();
        }
        return;
      }

      if (!e.repeat && isChordPrefix(commands, key, ctx, isMac)) {
        e.preventDefault();
        clearChordTimers();
        setPendingChord(key);
        setShowChordHint(false);
        timersRef.current.hint = window.setTimeout(
          () => setShowChordHint(true),
          CHORD_HINT_DELAY_MS,
        );
        timersRef.current.cancel = window.setTimeout(
          () => clearChord(),
          CHORD_TIMEOUT_MS,
        );
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeRegion,
    approvalRisk,
    clearChord,
    clearChordTimers,
    commands,
    effectiveHasOverlay,
    effectiveNodePeekOpen,
    effectiveQuickSummonOpen,
    focusRegion,
    hasOverlay,
    hasPendingApproval,
    hasPendingQuestion,
    isMac,
    isStreaming,
    onCloseNodePeek,
    onCloseOverlay,
    onCloseQuickSummon,
    onCloseSidecar,
    onStopRun,
    pendingChord,
    shortcutSheetOpen,
  ]);

  const value = useMemo<KeyboardContextValue>(
    () => ({
      activeRegion,
      focusRegion,
      toggleFocus,
      sidebarCursorId,
      setSidebarCursorId,
      pendingChord,
      showChordHint,
      escStopHint,
      shortcutSheetOpen,
      setShortcutSheetOpen,
      hasOverlay: effectiveHasOverlay || shortcutSheetOpen,
      registerOverlay,
      quickSummonOpen: effectiveQuickSummonOpen,
      setQuickSummonOpen: setQuickSummonStateOpen,
      registerQuickSummon,
      nodePeekOpen: effectiveNodePeekOpen,
      setNodePeekOpen: setNodePeekStateOpen,
      registerNodePeek,
      registerSidecarClose,
      commands,
      registerCommands,
      isMac,
    }),
    [
      activeRegion,
      commands,
      effectiveHasOverlay,
      effectiveNodePeekOpen,
      effectiveQuickSummonOpen,
      escStopHint,
      focusRegion,
      isMac,
      pendingChord,
      registerCommands,
      registerNodePeek,
      registerOverlay,
      registerQuickSummon,
      registerSidecarClose,
      shortcutSheetOpen,
      showChordHint,
      sidebarCursorId,
      toggleFocus,
    ],
  );

  return (
    <KeyboardContext.Provider value={value}>
      {children}
    </KeyboardContext.Provider>
  );
}

export function useOptionalKeyboard(): KeyboardContextValue | null {
  const ctx = useContext(KeyboardContext);
  return ctx;
}

export function useKeyboard(): KeyboardContextValue {
  const ctx = useContext(KeyboardContext);
  if (!ctx)
    throw new Error("useKeyboard must be used within a KeyboardProvider");
  return ctx;
}

export function useRegisterOverlay(active: boolean): void {
  const ctx = useContext(KeyboardContext);
  const registerOverlay = ctx?.registerOverlay;
  useEffect(() => {
    if (!active || !registerOverlay) return;
    return registerOverlay();
  }, [active, registerOverlay]);
}

export function useRegisterQuickSummon(
  active: boolean,
  onClose?: () => void,
): void {
  const ctx = useContext(KeyboardContext);
  const registerQuickSummon = ctx?.registerQuickSummon;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const hasOnClose = Boolean(onClose);
  useEffect(() => {
    if (!active || !registerQuickSummon) return;
    return registerQuickSummon(
      hasOnClose ? () => onCloseRef.current?.() : undefined,
    );
  }, [active, hasOnClose, registerQuickSummon]);
}

export function useRegisterNodePeek(
  active: boolean,
  onClose?: () => void,
): void {
  const ctx = useContext(KeyboardContext);
  const registerNodePeek = ctx?.registerNodePeek;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const hasOnClose = Boolean(onClose);
  useEffect(() => {
    if (!active || !registerNodePeek) return;
    return registerNodePeek(
      hasOnClose ? () => onCloseRef.current?.() : undefined,
    );
  }, [active, hasOnClose, registerNodePeek]);
}

export function useRegisterSidecarClose(
  active: boolean,
  onClose?: () => void,
): void {
  const ctx = useContext(KeyboardContext);
  const registerSidecarClose = ctx?.registerSidecarClose;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const hasOnClose = Boolean(onClose);
  useEffect(() => {
    if (!active || !hasOnClose || !registerSidecarClose) return;
    return registerSidecarClose(() => onCloseRef.current?.());
  }, [active, hasOnClose, registerSidecarClose]);
}
