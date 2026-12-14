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
  isChordPrefix,
  isCommandRepeatAllowed,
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

export interface KeyboardProviderProps {
  children: ReactNode;
  hasOverlay?: boolean;
  hasPendingApproval?: boolean;
  approvalRisk?: ApprovalRiskLevel;
  hasPendingQuestion?: boolean;
  isStreaming?: boolean;
  onCloseOverlay?: () => void;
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
  commands: readonly CommandDefinition[];
  registerCommands: (cmds: readonly CommandDefinition[]) => () => void;
  isMac: boolean;
}

const KeyboardContext = createContext<KeyboardContextValue | null>(null);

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
  return (
    (el
      ?.closest?.("[data-focus-region]")
      ?.getAttribute("data-focus-region") as FocusRegionId | null) ?? fallback
  );
}

export function KeyboardProvider({
  children,
  hasOverlay = false,
  hasPendingApproval = false,
  approvalRisk = "none",
  hasPendingQuestion = false,
  isStreaming = false,
  onCloseOverlay,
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
  const [commandsVersion, setCommandsVersion] = useState(0);

  const effectiveHasOverlay = Boolean(hasOverlay) || overlayCount > 0;

  const registryRef = useRef<Map<symbol, readonly CommandDefinition[]>>(
    new Map(),
  );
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
        const primary =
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
      const region = target
        ?.closest?.("[data-focus-region]")
        ?.getAttribute("data-focus-region") as FocusRegionId | null;
      if (region) {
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
      const ctx: KeyContext = {
        region: detectRegion(activeEl, activeRegion),
        isTextInput: isTextInputElement(activeEl),
        isComposing: e.isComposing || e.keyCode === 229,
        hasOverlay: effectiveHasOverlay || shortcutSheetOpen,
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
        } else if (action === "cancel-chord") {
          clearChord();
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
    focusRegion,
    hasOverlay,
    hasPendingApproval,
    hasPendingQuestion,
    isMac,
    isStreaming,
    onCloseOverlay,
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
      commands,
      registerCommands,
      isMac,
    }),
    [
      activeRegion,
      commands,
      effectiveHasOverlay,
      escStopHint,
      focusRegion,
      isMac,
      pendingChord,
      registerCommands,
      registerOverlay,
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
