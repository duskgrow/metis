import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal as XTerm, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  ChevronDown,
  ChevronUp,
  Plus,
  RotateCw,
  Search,
  Server,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import type { ElectronStreamBatch } from "../bridge/electron-ipc-types";
import type { ThemeMode } from "../bridge/types";
import { formatBinding } from "../keyboard/registry";
import {
  resolveTerminalConnectOutcome,
  TerminalErrorOverlay,
  type TerminalConnectOutcome,
} from "./terminal-status-utils";

export {
  resolveTerminalConnectOutcome,
  TerminalErrorOverlay,
  type TerminalConnectOutcome,
};

interface TerminalDockProps {
  nodeId: string;
  hostName: string;
  sessionId?: string;
  draftRequiresMessage?: boolean;
  isLiveMode?: boolean;
  cwd: string;
  theme: ThemeMode;
  visible: boolean;
  onClose: () => void;
}

interface ShellOption {
  readonly path: string;
  readonly name: string;
}

export interface DockTab {
  readonly id: string;
  readonly nodeId: string;
  readonly sessionId?: string;
  remoteId: string | null;
  title: string;
  readonly cwd: string;
  readonly shellPath?: string;
  status: "connecting" | "open" | "exited" | "error";
  exitCode?: number | null;
  errorMessage?: string;
  readonly attachExisting?: boolean;
}

interface TerminalInstance {
  readonly term: XTerm;
  readonly fitAddon: FitAddon;
  readonly searchAddon: SearchAddon;
  webglAddon: WebglAddon | null;
  webglFailed: boolean;
  remoteId: string | null;
  sessionId?: string;
  lineBuf: string;
  fitRaf: number | null;
  resizeTimer: number | null;
  disposed: boolean;
  ro: ResizeObserver | null;
  readonly disposables: Array<{ dispose(): void }>;
  writeQueue: string[];
  writeQueueChars: number;
  writeInFlight: boolean;
  droppedOutputChars: number;
}

// Cap queued terminal output so a runaway shell command cannot grow the
// renderer heap faster than xterm can parse it (which crashes with renderer OOM).
const MAX_PENDING_TERMINAL_WRITE_CHARS = 4 * 1024 * 1024;

function drainTerminalWrites(inst: TerminalInstance): void {
  if (inst.disposed || inst.writeInFlight) return;
  const next = inst.writeQueue.shift();
  if (next === undefined) return;
  inst.writeQueueChars -= next.length;
  inst.writeInFlight = true;
  try {
    inst.term.write(next, () => {
      inst.writeInFlight = false;
      drainTerminalWrites(inst);
    });
  } catch {
    inst.writeInFlight = false;
  }
}

function enqueueTerminalWrite(inst: TerminalInstance, text: string): void {
  if (inst.disposed || !text) return;
  let piece = text;
  if (piece.length > MAX_PENDING_TERMINAL_WRITE_CHARS) {
    inst.droppedOutputChars +=
      piece.length - MAX_PENDING_TERMINAL_WRITE_CHARS;
    piece = piece.slice(-MAX_PENDING_TERMINAL_WRITE_CHARS);
  }
  while (
    inst.writeQueue.length > 0 &&
    inst.writeQueueChars + piece.length > MAX_PENDING_TERMINAL_WRITE_CHARS
  ) {
    const dropped = inst.writeQueue.shift()!;
    inst.writeQueueChars -= dropped.length;
    inst.droppedOutputChars += dropped.length;
  }
  if (inst.writeQueueChars + piece.length > MAX_PENDING_TERMINAL_WRITE_CHARS) {
    inst.droppedOutputChars += piece.length;
    return;
  }
  inst.writeQueue.push(piece);
  inst.writeQueueChars += piece.length;
  drainTerminalWrites(inst);
}

interface LiveTerminalWindowApi {
  readonly terminal?: {
    open(req: {
      nodeId: string;
      sessionId?: string;
      cwd?: string;
      cols?: number;
      rows?: number;
      shellPath?: string;
      title?: string;
    }): Promise<{ ok: boolean; data?: unknown; error?: string }>;
    list?(req: {
      nodeId: string;
      sessionId?: string;
    }): Promise<{ ok: boolean; data?: unknown; error?: string }>;
    attach?(req: {
      nodeId: string;
      sessionId?: string;
      terminalId: string;
      cols?: number;
      rows?: number;
    }): Promise<{ ok: boolean; data?: unknown; error?: string }>;
    retain?(req: {
      nodeId: string;
      sessionId?: string;
      terminalId: string;
      retained: boolean;
    }): Promise<{ ok: boolean; data?: unknown; error?: string }>;
    shells?(req: {
      nodeId: string;
      sessionId?: string;
    }): Promise<{ ok: boolean; data?: unknown; error?: string }>;
    rename?(req: {
      nodeId: string;
      sessionId?: string;
      terminalId: string;
      title: string;
    }): Promise<{ ok: boolean; data?: unknown; error?: string }>;
    write(req: {
      nodeId: string;
      terminalId: string;
      data: string;
    }): Promise<{ ok: boolean }>;
    resize(req: {
      nodeId: string;
      terminalId: string;
      cols: number;
      rows: number;
    }): Promise<{ ok: boolean }>;
    close(req: {
      nodeId: string;
      sessionId?: string;
      terminalId: string;
    }): Promise<{ ok: boolean }>;
  };
  readonly stream?: {
    onBatch(listener: (batch: ElectronStreamBatch) => void): () => void;
  };
  readonly onStreamBatch?: (
    listener: (batch: ElectronStreamBatch) => void,
  ) => () => void;
}

const MIN_HEIGHT = 180;
const RESIZE_IPC_DEBOUNCE_MS = 50;
const TERMINAL_FONT_FAMILY =
  "'JetBrains Mono', 'Cascadia Mono', 'SF Mono', 'MesloLGS NF', 'Fira Code', 'PingFang SC', 'Microsoft YaHei', ui-monospace, Menlo, Consolas, monospace";

let colorProbeCtx: CanvasRenderingContext2D | null | undefined;

function cssColorToHex(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed;
  try {
    if (colorProbeCtx === undefined) {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      colorProbeCtx = canvas.getContext("2d", { willReadFrequently: true });
    }
    const ctx = colorProbeCtx;
    if (!ctx) return fallback;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = trimmed;
    ctx.fillRect(0, 0, 1, 1);
    const data = ctx.getImageData(0, 0, 1, 1).data;
    const hex = (n: number) => n.toString(16).padStart(2, "0");
    return `#${hex(data[0] ?? 0)}${hex(data[1] ?? 0)}${hex(data[2] ?? 0)}`;
  } catch {
    return fallback;
  }
}

function readTokenHex(varName: string, fallback: string): string {
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue(
      varName,
    );
    return cssColorToHex(raw, fallback);
  } catch {
    return fallback;
  }
}

function buildXtermTheme(theme: ThemeMode): ITheme {
  const isLight = theme === "light";
  const background = readTokenHex(
    "--metis-bg-canvas",
    isLight ? "#ffffff" : "#191b22",
  );
  const foreground = readTokenHex(
    "--metis-text-primary",
    isLight ? "#242733" : "#ebeef5",
  );
  const cursor = readTokenHex(
    "--metis-accent",
    isLight ? "#5865f2" : "#8c9eff",
  );

  if (isLight) {
    return {
      background,
      foreground,
      cursor,
      cursorAccent: background,
      selectionBackground: "rgba(88, 101, 242, 0.22)",
      selectionInactiveBackground: "rgba(88, 101, 242, 0.12)",
      black: "#242733",
      red: "#c93c37",
      green: "#237a4b",
      yellow: "#9a6404",
      blue: "#345cc7",
      magenta: "#7c3fa8",
      cyan: "#167582",
      white: "#e4e8f0",
      brightBlack: "#687082",
      brightRed: "#df4a45",
      brightGreen: "#2d995f",
      brightYellow: "#b87a0a",
      brightBlue: "#4b74e0",
      brightMagenta: "#9654c4",
      brightCyan: "#1f8f9e",
      brightWhite: "#f5f7fa",
    };
  }
  return {
    background,
    foreground,
    cursor,
    cursorAccent: background,
    selectionBackground: "rgba(140, 158, 255, 0.28)",
    selectionInactiveBackground: "rgba(140, 158, 255, 0.15)",
    black: "#232733",
    red: "#e06c75",
    green: "#6bc48e",
    yellow: "#e5c07b",
    blue: "#7aa2f7",
    magenta: "#bb9af7",
    cyan: "#56b6c2",
    white: "#d0d7e2",
    brightBlack: "#6e768a",
    brightRed: "#f28b94",
    brightGreen: "#86d9a6",
    brightYellow: "#f2d394",
    brightBlue: "#9ab8ff",
    brightMagenta: "#d0b5ff",
    brightCyan: "#75cfd9",
    brightWhite: "#f0f4fa",
  };
}

function isMacClient(): boolean {
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  return /mac|darwin|iphone|ipad/i.test(nav?.platform ?? nav?.userAgent ?? "");
}

function readLiveApi(): LiveTerminalWindowApi | undefined {
  return (window as unknown as { metisDesktop?: LiveTerminalWindowApi })
    .metisDesktop;
}

function extractTerminalId(data: unknown): string | null {
  if (typeof data === "string" && data.trim()) return data.trim();
  if (data && typeof data === "object") {
    const rec = data as Record<string, unknown>;
    if (typeof rec.terminalId === "string" && rec.terminalId)
      return rec.terminalId;
    if (typeof rec.id === "string" && rec.id) return rec.id;
  }
  return null;
}

function extractTerminalSessionId(data: unknown): string | undefined {
  if (data && typeof data === "object") {
    const sid = (data as { sessionId?: unknown }).sessionId;
    if (typeof sid === "string" && sid.trim()) return sid.trim();
  }
  return undefined;
}

function extractStreamText(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (payload && typeof payload === "object") {
    const rec = payload as Record<string, unknown>;
    for (const key of ["data", "chunk", "text"] as const) {
      if (typeof rec[key] === "string") return rec[key];
    }
  }
  return "";
}

function isSnapshotPayload(payload: unknown): boolean {
  return Boolean(
    payload &&
    typeof payload === "object" &&
    (payload as { snapshot?: unknown }).snapshot === true,
  );
}

function extractExitCode(payload: unknown): number | null {
  if (payload && typeof payload === "object") {
    const code = (payload as { exitCode?: unknown }).exitCode;
    if (typeof code === "number" && Number.isFinite(code)) return code;
  }
  return null;
}

function parseShellList(data: unknown): ShellOption[] {
  if (!Array.isArray(data)) return [];
  const out: ShellOption[] = [];
  for (const item of data) {
    if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      if (typeof rec.path === "string" && rec.path.trim()) {
        const name =
          typeof rec.name === "string" && rec.name.trim()
            ? rec.name.trim()
            : (rec.path.split(/[\\/]/).pop() ?? rec.path);
        out.push({ path: rec.path.trim(), name });
      }
    }
  }
  return out;
}

function parseRemoteTerminals(
  data: unknown,
  nodeId: string,
  fallbackCwd: string,
): DockTab[] {
  if (!Array.isArray(data)) return [];
  const out: DockTab[] = [];
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id) continue;
    const state =
      rec.state === "exited" || rec.state === "failed" ? "exited" : "open";
    const exitCode = typeof rec.exitCode === "number" ? rec.exitCode : null;
    const title =
      typeof rec.title === "string" && rec.title.trim()
        ? rec.title.trim()
        : `shell ${out.length + 1}`;
    const cwd =
      typeof rec.cwd === "string" && rec.cwd.trim() ? rec.cwd : fallbackCwd;
    out.push({
      id: `remote-${rec.id}`,
      nodeId,
      remoteId: rec.id,
      title,
      cwd,
      status: state,
      exitCode,
      attachExisting: true,
    });
  }
  return out;
}

function getMaxDockHeight(): number {
  if (typeof window === "undefined") return 480;
  return Math.max(MIN_HEIGHT, Math.floor(window.innerHeight * 0.7));
}

export function TerminalDock({
  nodeId,
  hostName,
  sessionId,
  draftRequiresMessage = false,
  isLiveMode,
  cwd,
  theme,
  visible,
  onClose,
}: TerminalDockProps) {
  const [height, setHeight] = useState(256);
  const [dragging, setDragging] = useState(false);
  const dragStartRef = useRef<{ y: number; height: number } | null>(null);
  const seqRef = useRef(1);
  const [tabs, setTabs] = useState<DockTab[]>(() => {
    if (draftRequiresMessage) return [];
    const api = readLiveApi();
    if (api?.terminal?.list && sessionId) return [];
    return [
      {
        id: "term-1",
        nodeId,
        sessionId,
        remoteId: null,
        title: "shell 1",
        cwd,
        status: "connecting",
      },
    ];
  });
  const [activeTabId, setActiveTabId] = useState(() => {
    if (draftRequiresMessage) return "";
    const api = readLiveApi();
    return api?.terminal?.list && sessionId ? "" : "term-1";
  });
  const [shells, setShells] = useState<ShellOption[]>([]);
  const [shellMenuOpen, setShellMenuOpen] = useState(false);
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const shellMenuRef = useRef<HTMLDivElement | null>(null);
  const hostElsRef = useRef(new Map<string, HTMLDivElement>());
  const instancesRef = useRef(new Map<string, TerminalInstance>());
  const themeRef = useRef<ThemeMode>(theme);
  const visibleRef = useRef<boolean>(visible);
  const activeTabIdRef = useRef<string>(activeTabId);
  const nodeIdRef = useRef<string>(nodeId);
  const sessionIdRef = useRef<string | undefined>(sessionId);
  const isLiveModeRef = useRef<boolean | undefined>(isLiveMode);

  themeRef.current = theme;
  visibleRef.current = visible;
  activeTabIdRef.current = activeTabId;
  nodeIdRef.current = nodeId;
  sessionIdRef.current = sessionId;
  isLiveModeRef.current = isLiveMode;

  useEffect(() => {
    if (tabs.length > 0 && !tabs.some((t) => t.id === activeTabId)) {
      setActiveTabId(tabs[0]!.id);
    }
  }, [tabs, activeTabId]);

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0] ?? null;

  const scheduleFit = useCallback((inst: TerminalInstance) => {
    if (inst.disposed || inst.fitRaf !== null) return;
    inst.fitRaf = requestAnimationFrame(() => {
      inst.fitRaf = null;
      if (inst.disposed || !visibleRef.current) return;
      try {
        inst.fitAddon.fit();
      } catch {
        /* zero-size frame */
      }
    });
  }, []);

  const syncWebglContext = useCallback(
    (targetActiveId: string | null, isVisible: boolean) => {
      for (const [id, inst] of instancesRef.current) {
        if (inst.disposed) continue;
        const shouldUseWebgl = isVisible && id === targetActiveId;
        if (!shouldUseWebgl) {
          if (inst.webglAddon) {
            try {
              inst.webglAddon.dispose();
            } catch {
              /* ignore */
            }
            inst.webglAddon = null;
          }
          continue;
        }
        if (!inst.webglAddon && !inst.webglFailed) {
          try {
            const webgl = new WebglAddon();
            webgl.onContextLoss(() => {
              try {
                webgl.dispose();
              } catch {
                /* ignore */
              }
              if (inst.webglAddon === webgl) inst.webglAddon = null;
              inst.webglFailed = true;
            });
            inst.term.loadAddon(webgl);
            inst.webglAddon = webgl;
          } catch {
            inst.webglFailed = true;
          }
        }
      }
    },
    [],
  );

  const focusActiveTerminal = useCallback(() => {
    const inst = instancesRef.current.get(activeTabIdRef.current);
    if (inst && !inst.disposed) inst.term.focus();
  }, []);

  const openSearchBar = useCallback(() => {
    setSearchOpen(true);
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, []);

  const closeSearchBar = useCallback(() => {
    setSearchOpen(false);
    const inst = instancesRef.current.get(activeTabIdRef.current);
    if (inst && !inst.disposed) {
      try {
        inst.searchAddon.clearDecorations();
      } catch {
        /* ignore */
      }
      inst.term.focus();
    }
  }, []);

  const disposeInstance = useCallback(
    (tabId: string, closeRemote: boolean) => {
      const inst = instancesRef.current.get(tabId);
      if (!inst) return;
      instancesRef.current.delete(tabId);
      inst.disposed = true;
      if (inst.fitRaf !== null) cancelAnimationFrame(inst.fitRaf);
      if (inst.resizeTimer !== null) window.clearTimeout(inst.resizeTimer);
      inst.ro?.disconnect();
      for (const d of inst.disposables) {
        try {
          d.dispose();
        } catch {
          /* ignore */
        }
      }
      if (inst.webglAddon) {
        try {
          inst.webglAddon.dispose();
        } catch {
          /* ignore */
        }
        inst.webglAddon = null;
      }
      const remoteId = inst.remoteId;
      const api = readLiveApi();
      if (closeRemote && remoteId && api?.terminal) {
        void api.terminal.close({
          nodeId,
          sessionId: inst.sessionId ?? sessionIdRef.current,
          terminalId: remoteId,
        });
      }
      inst.writeQueue.length = 0;
      inst.writeQueueChars = 0;
      try {
        inst.term.dispose();
      } catch {
        /* ignore */
      }
    },
    [nodeId],
  );

  const mountTabInstance = useCallback(
    (tab: DockTab, el: HTMLDivElement) => {
      if (instancesRef.current.has(tab.id)) return;
      const isMac = isMacClient();
      const term = new XTerm({
        allowProposedApi: true,
        cursorBlink: true,
        cursorStyle: "bar",
        cursorInactiveStyle: "outline",
        fontSize: 13,
        lineHeight: 1.25,
        scrollback: 5000,
        macOptionIsMeta: true,
        rightClickSelectsWord: true,
        fontFamily: TERMINAL_FONT_FAMILY,
        theme: buildXtermTheme(themeRef.current),
      });
      const fitAddon = new FitAddon();
      const searchAddon = new SearchAddon();
      const unicodeAddon = new Unicode11Addon();
      const webLinksAddon = new WebLinksAddon((ev, uri) => {
        if (ev.metaKey || ev.ctrlKey) window.open(uri, "_blank", "noopener");
      });
      term.loadAddon(fitAddon);
      term.loadAddon(searchAddon);
      term.loadAddon(unicodeAddon);
      term.unicode.activeVersion = "11";
      term.loadAddon(webLinksAddon);
      term.open(el);

      const targetSessionId = tab.attachExisting
        ? (tab.sessionId ?? sessionIdRef.current)
        : (sessionIdRef.current ?? tab.sessionId);

      const inst: TerminalInstance = {
        term,
        fitAddon,
        searchAddon,
        webglAddon: null,
        webglFailed: false,
        remoteId: tab.remoteId,
        sessionId: targetSessionId,
        lineBuf: "",
        fitRaf: null,
        resizeTimer: null,
        disposed: false,
        ro: null,
        disposables: [],
        writeQueue: [],
        writeQueueChars: 0,
        writeInFlight: false,
        droppedOutputChars: 0,
      };
      instancesRef.current.set(tab.id, inst);

      const prompt = `\x1b[32mmetis@${hostName}\x1b[0m:\x1b[34m~\x1b[0m$ `;
      const api = readLiveApi();
      const isLiveRuntime = isLiveModeRef.current ?? Boolean(api?.terminal);

      const startMockShell = () => {
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tab.id
              ? { ...t, status: "open", errorMessage: undefined }
              : t,
          ),
        );
        term.writeln(
          `\x1b[90m# Metis 节点终端预览 (${hostName} · ${tab.cwd})\x1b[0m`,
        );
        term.write(prompt);
      };
      const markTabError = (errorMessage: string) => {
        inst.remoteId = null;
        setTabs((prev) =>
          prev.map((t) =>
            t.id === tab.id
              ? { ...t, remoteId: null, status: "error", errorMessage }
              : t,
          ),
        );
      };
      const runMockCommand = (cmd: string) => {
        if (!cmd) return;
        if (cmd === "clear") {
          term.clear();
          return;
        }
        if (cmd === "pwd") {
          term.writeln(tab.cwd);
          return;
        }
        if (cmd === "whoami") {
          term.writeln(`metis (${hostName})`);
          return;
        }
        if (cmd === "help") {
          term.writeln("可用预览命令: help, pwd, whoami, ls, clear");
          return;
        }
        if (cmd === "ls") {
          term.writeln("apps/  packages/  docs/  package.json  README.md");
          return;
        }
        term.writeln(`[preview:${hostName}] $ ${cmd}`);
      };

      term.attachCustomKeyEventHandler((ev) => {
        if (ev.type !== "keydown") return true;
        const key = ev.key.toLowerCase();
        const primaryMod = isMac
          ? ev.metaKey && !ev.ctrlKey
          : ev.ctrlKey && !ev.metaKey;

        if (primaryMod && !ev.altKey && !ev.shiftKey && key === "f") {
          ev.preventDefault();
          openSearchBar();
          return false;
        }
        if (
          (isMac &&
            ev.metaKey &&
            !ev.ctrlKey &&
            !ev.altKey &&
            !ev.shiftKey &&
            key === "k") ||
          (ev.ctrlKey &&
            ev.shiftKey &&
            !ev.metaKey &&
            !ev.altKey &&
            key === "k")
        ) {
          ev.preventDefault();
          term.clear();
          return false;
        }
        if (
          (isMac &&
            ev.metaKey &&
            !ev.ctrlKey &&
            !ev.altKey &&
            !ev.shiftKey &&
            key === "c" &&
            term.hasSelection()) ||
          (!isMac &&
            ev.ctrlKey &&
            !ev.metaKey &&
            !ev.altKey &&
            !ev.shiftKey &&
            key === "c" &&
            term.hasSelection()) ||
          (ev.ctrlKey &&
            ev.shiftKey &&
            !ev.metaKey &&
            !ev.altKey &&
            key === "c")
        ) {
          if (term.hasSelection()) {
            void navigator.clipboard
              ?.writeText(term.getSelection())
              .catch(() => {});
            term.clearSelection();
          }
          ev.preventDefault();
          return false;
        }
        if (
          (isMac &&
            ev.metaKey &&
            !ev.ctrlKey &&
            !ev.altKey &&
            !ev.shiftKey &&
            key === "v") ||
          (!isMac && ev.ctrlKey && !ev.metaKey && !ev.altKey && key === "v") ||
          (ev.ctrlKey &&
            ev.shiftKey &&
            !ev.metaKey &&
            !ev.altKey &&
            key === "v")
        ) {
          ev.preventDefault();
          void navigator.clipboard
            ?.readText()
            .then((txt) => {
              if (txt && !inst.disposed) term.paste(txt);
            })
            .catch(() => {});
          return false;
        }
        if (
          (primaryMod && !ev.altKey && key === "j") ||
          (primaryMod && !ev.altKey && !ev.shiftKey && key === "4") ||
          (ev.ctrlKey &&
            !ev.metaKey &&
            !ev.altKey &&
            !ev.shiftKey &&
            (ev.code === "Backquote" || key === "`")) ||
          (!ev.ctrlKey &&
            !ev.metaKey &&
            !ev.altKey &&
            !ev.shiftKey &&
            key === "f6")
        ) {
          return false;
        }
        return true;
      });

      inst.disposables.push(
        term.onData((data) => {
          if (inst.remoteId && api?.terminal) {
            void api.terminal.write({
              nodeId: tab.nodeId,
              terminalId: inst.remoteId,
              data,
            });
            return;
          }
          if (isLiveRuntime) return;
          if (data === "\r") {
            term.write("\r\n");
            runMockCommand(inst.lineBuf.trim());
            inst.lineBuf = "";
            term.write(prompt);
          } else if (data === "\u0003") {
            inst.lineBuf = "";
            term.write("^C\r\n" + prompt);
          } else if (data === "\u000c") {
            term.clear();
            term.write(prompt + inst.lineBuf);
          } else if (data === "\u007f") {
            if (inst.lineBuf.length > 0) {
              inst.lineBuf = inst.lineBuf.slice(0, -1);
              term.write("\b \b");
            }
          } else if (data >= " ") {
            inst.lineBuf += data;
            term.write(data);
          }
        }),
      );

      inst.disposables.push(
        term.onResize(({ cols, rows }) => {
          if (inst.resizeTimer !== null) window.clearTimeout(inst.resizeTimer);
          inst.resizeTimer = window.setTimeout(() => {
            inst.resizeTimer = null;
            if (!inst.disposed && inst.remoteId && api?.terminal) {
              void api.terminal.resize({
                nodeId: tab.nodeId,
                terminalId: inst.remoteId,
                cols,
                rows,
              });
            }
          }, RESIZE_IPC_DEBOUNCE_MS);
        }),
      );

      const ro = new ResizeObserver(() => scheduleFit(inst));
      ro.observe(el);
      inst.ro = ro;
      scheduleFit(inst);
      syncWebglContext(activeTabIdRef.current, visibleRef.current);

      const retainRemote = (terminalId: string, ownerSessionId?: string) => {
        if (api?.terminal?.retain) {
          void api.terminal
            .retain({
              nodeId: tab.nodeId,
              sessionId: ownerSessionId ?? inst.sessionId ?? sessionIdRef.current,
              terminalId,
              retained: true,
            })
            .catch(() => {});
        }
      };

      if (isLiveRuntime && !api?.terminal) {
        markTabError("当前桌面运行时未启用终端通道");
      } else if (isLiveRuntime && api?.terminal) {
        const terminalApi = api.terminal;
        if (tab.attachExisting && tab.remoteId && terminalApi.attach) {
          const existingId = tab.remoteId;
          inst.remoteId = existingId;
          retainRemote(existingId, targetSessionId);
          void terminalApi
            .attach({
              nodeId: tab.nodeId,
              sessionId: targetSessionId,
              terminalId: existingId,
              cols: term.cols,
              rows: term.rows,
            })
            .then((res) => {
              if (inst.disposed) return;
              const outcome = resolveTerminalConnectOutcome({
                isLiveRuntime: true,
                operation: "attach",
                ok: res.ok,
                remoteId: res.ok ? existingId : null,
                error: res.error,
              });
              if (outcome.kind === "open") {
                setTabs((prev) =>
                  prev.map((t) =>
                    t.id === tab.id && t.status === "connecting"
                      ? { ...t, status: "open", errorMessage: undefined }
                      : t,
                  ),
                );
              } else if (outcome.kind === "error") {
                markTabError(outcome.errorMessage);
              }
            })
            .catch((err: unknown) => {
              if (inst.disposed) return;
              const outcome = resolveTerminalConnectOutcome({
                isLiveRuntime: true,
                operation: "attach",
                ok: false,
                error: err,
              });
              if (outcome.kind === "error") {
                markTabError(outcome.errorMessage);
              }
            });
        } else {
          void terminalApi
            .open({
              nodeId: tab.nodeId,
              sessionId: targetSessionId,
              cwd: tab.cwd,
              cols: term.cols,
              rows: term.rows,
              ...(tab.shellPath ? { shellPath: tab.shellPath } : {}),
              title: tab.title,
            })
            .then((res) => {
              const id = res.ok ? extractTerminalId(res.data) : null;
              const resolvedSessionId =
                (res.ok ? extractTerminalSessionId(res.data) : undefined) ??
                targetSessionId;
              if (inst.disposed) {
                if (id)
                  void terminalApi.close({
                    nodeId: tab.nodeId,
                    sessionId: resolvedSessionId,
                    terminalId: id,
                  });
                return;
              }
              const outcome = resolveTerminalConnectOutcome({
                isLiveRuntime: true,
                operation: "open",
                ok: res.ok,
                remoteId: id,
                error: res.error,
              });
              if (outcome.kind === "open") {
                inst.remoteId = outcome.remoteId;
                inst.sessionId = resolvedSessionId;
                retainRemote(outcome.remoteId, resolvedSessionId);
                setTabs((prev) =>
                  prev.map((t) =>
                    t.id === tab.id
                      ? {
                          ...t,
                          sessionId: resolvedSessionId,
                          remoteId: outcome.remoteId,
                          status: "open",
                          errorMessage: undefined,
                        }
                      : t,
                  ),
                );
              } else if (outcome.kind === "error") {
                markTabError(outcome.errorMessage);
              }
            })
            .catch((err: unknown) => {
              if (inst.disposed) return;
              const outcome = resolveTerminalConnectOutcome({
                isLiveRuntime: true,
                operation: "open",
                ok: false,
                error: err,
              });
              if (outcome.kind === "error") {
                markTabError(outcome.errorMessage);
              }
            });
        }
      } else {
        startMockShell();
      }
    },
    [hostName, openSearchBar, scheduleFit, syncWebglContext],
  );

  // Single shared stream listener routing frames by terminalId across all persistent tabs.
  useEffect(() => {
    const api = readLiveApi();
    const subscribe = api?.stream?.onBatch ?? api?.onStreamBatch;
    if (!subscribe) return;
    return subscribe((batch) => {
      for (const ev of batch.events) {
        if (!ev.terminalId) continue;
        if (ev.nodeId && ev.nodeId !== nodeIdRef.current) continue;
        let matchedTabId: string | null = null;
        let matchedInst: TerminalInstance | null = null;
        for (const [tabId, inst] of instancesRef.current) {
          if (inst.remoteId === ev.terminalId) {
            matchedTabId = tabId;
            matchedInst = inst;
            break;
          }
        }
        if (!matchedInst || !matchedTabId || matchedInst.disposed) continue;
        if (ev.type.includes("data") || ev.type.includes("output")) {
          if (isSnapshotPayload(ev.payload)) {
            matchedInst.writeQueue.length = 0;
            matchedInst.writeQueueChars = 0;
            matchedInst.term.reset();
          }
          const text = extractStreamText(ev.payload);
          if (text) enqueueTerminalWrite(matchedInst, text);
        } else if (ev.type.includes("exit")) {
          const code = extractExitCode(ev.payload);
          enqueueTerminalWrite(
            matchedInst,
            `\r\n\x1b[90m[进程已退出${code !== null ? ` (code ${code})` : ""}]\x1b[0m\r\n`,
          );
          const targetId = matchedTabId;
          setTabs((prev) =>
            prev.map((t) =>
              t.id === targetId
                ? { ...t, status: "exited", exitCode: code }
                : t,
            ),
          );
        }
      }
    });
  }, []);

  // Discover available shells and hydrate existing retained host terminals on session load.
  useEffect(() => {
    if (draftRequiresMessage) return;
    const api = readLiveApi();
    const ensureDefaultTab = () => {
      setTabs((prev) => {
        if (prev.length > 0) return prev;
        const id = `term-${seqRef.current}`;
        return [
          {
            id,
            nodeId,
            sessionId,
            remoteId: null,
            title: `shell ${seqRef.current}`,
            cwd,
            status: "connecting",
          },
        ];
      });
    };
    if (!api?.terminal || !sessionId) {
      ensureDefaultTab();
      return;
    }
    let cancelled = false;

    if (api.terminal.shells) {
      void api.terminal
        .shells({ nodeId, sessionId })
        .then((res) => {
          if (!cancelled && res.ok) setShells(parseShellList(res.data));
        })
        .catch(() => {});
    }

    if (api.terminal.list) {
      void api.terminal
        .list({ nodeId, sessionId })
        .then((res) => {
          if (cancelled) return;
          const remoteTabs = res.ok
            ? parseRemoteTerminals(res.data, nodeId, cwd).map((rt) => ({
                ...rt,
                sessionId,
              }))
            : [];
          if (remoteTabs.length === 0) {
            ensureDefaultTab();
            return;
          }
          setTabs((prev) => {
            const knownRemoteIds = new Set(
              prev.map((t) => t.remoteId).filter(Boolean),
            );
            const toAdd = remoteTabs.filter(
              (rt) => !knownRemoteIds.has(rt.remoteId),
            );
            if (toAdd.length === 0) return prev;
            if (prev.length === 0) {
              return toAdd;
            }
            return [...prev, ...toAdd];
          });
        })
        .catch(() => {
          if (!cancelled) ensureDefaultTab();
        });
    } else {
      ensureDefaultTab();
    }
    return () => {
      cancelled = true;
    };
  }, [cwd, nodeId, sessionId, draftRequiresMessage]);

  // Mount xterm instances for any new tabs whose container element is ready.
  useEffect(() => {
    if (draftRequiresMessage) return;
    for (const tab of tabs) {
      const el = hostElsRef.current.get(tab.id);
      if (el && !instancesRef.current.has(tab.id)) mountTabInstance(tab, el);
    }
  }, [tabs, mountTabInstance, draftRequiresMessage]);

  // Sync theme tokens across all mounted xterm instances.
  useEffect(() => {
    const applyTheme = () => {
      const nextTheme = buildXtermTheme(theme);
      for (const inst of instancesRef.current.values()) {
        if (!inst.disposed) inst.term.options.theme = nextTheme;
      }
    };
    const raf = requestAnimationFrame(applyTheme);
    return () => cancelAnimationFrame(raf);
  }, [theme]);

  // Enforce strict 1-active-WebGL-context guard + fit on visibility or active tab change.
  useEffect(() => {
    syncWebglContext(activeTab?.id ?? null, visible);
    if (visible && activeTab) {
      const inst = instancesRef.current.get(activeTab.id);
      if (inst) scheduleFit(inst);
    }
  }, [activeTab?.id, visible, scheduleFit, syncWebglContext]);

  // Re-fit once web fonts finish loading so cell metrics stay sharp.
  useEffect(() => {
    let active = true;
    void document.fonts?.ready.then(() => {
      if (!active || !visibleRef.current) return;
      const inst = instancesRef.current.get(activeTabIdRef.current);
      if (inst) scheduleFit(inst);
    });
    return () => {
      active = false;
    };
  }, [scheduleFit]);

  // Dispose all xterm instances on dock unmount (retaining remote PTYs if supported).
  useEffect(
    () => () => {
      for (const tabId of [...instancesRef.current.keys()]) {
        disposeInstance(tabId, false);
      }
    },
    [disposeInstance],
  );

  // Close shell selector dropdown on outside click.
  useEffect(() => {
    if (!shellMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (
        shellMenuRef.current &&
        !shellMenuRef.current.contains(e.target as Node)
      )
        setShellMenuOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [shellMenuOpen]);

  // Vertical dock height drag.
  useEffect(() => {
    if (!dragging) return;
    const onMove = (e: MouseEvent) => {
      const start = dragStartRef.current;
      if (start)
        setHeight(
          Math.min(
            getMaxDockHeight(),
            Math.max(MIN_HEIGHT, start.height + (start.y - e.clientY)),
          ),
        );
    };
    const onUp = () => {
      setDragging(false);
      dragStartRef.current = null;
    };
    document.body.style.cursor = "row-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [dragging]);

  const addTab = (shell?: ShellOption) => {
    seqRef.current += 1;
    const id = `term-${seqRef.current}`;
    const title = shell ? shell.name : `shell ${seqRef.current}`;
    setTabs((prev) => [
      ...prev,
      {
        id,
        nodeId,
        sessionId,
        remoteId: null,
        title,
        cwd,
        shellPath: shell?.path,
        status: "connecting",
      },
    ]);
    setActiveTabId(id);
    setShellMenuOpen(false);
  };

  const closeTab = (id: string) => {
    disposeInstance(id, true);
    const next = tabs.filter((t) => t.id !== id);
    if (next.length === 0) {
      seqRef.current += 1;
      const freshId = `term-${seqRef.current}`;
      setTabs([
        {
          id: freshId,
          nodeId,
          sessionId,
          remoteId: null,
          title: `shell ${seqRef.current}`,
          cwd,
          status: "connecting",
        },
      ]);
      setActiveTabId(freshId);
      onClose();
      return;
    }
    setTabs(next);
    if (activeTabId === id && next[0]) setActiveTabId(next[0].id);
  };

  const restartTab = (tab: DockTab) => {
    disposeInstance(tab.id, true);
    seqRef.current += 1;
    const freshId = `term-${seqRef.current}`;
    const replacement: DockTab = {
      id: freshId,
      nodeId: tab.nodeId,
      sessionId:
        tab.status === "error"
          ? (sessionId ?? tab.sessionId)
          : (tab.sessionId ?? sessionId),
      remoteId: null,
      title: tab.title,
      cwd: tab.cwd,
      shellPath: tab.shellPath,
      status: "connecting",
    };
    setTabs((prev) => prev.map((t) => (t.id === tab.id ? replacement : t)));
    if (activeTabId === tab.id) setActiveTabId(freshId);
  };

  const beginRename = (tab: DockTab) => {
    setRenamingTabId(tab.id);
    setRenameDraft(tab.title);
  };

  const commitRename = (tab: DockTab) => {
    const nextTitle = renameDraft.trim();
    setRenamingTabId(null);
    if (!nextTitle || nextTitle === tab.title) return;
    setTabs((prev) =>
      prev.map((t) => (t.id === tab.id ? { ...t, title: nextTitle } : t)),
    );
    const inst = instancesRef.current.get(tab.id);
    const remoteId = inst?.remoteId ?? tab.remoteId;
    const api = readLiveApi();
    if (remoteId && api?.terminal?.rename) {
      void api.terminal
        .rename({
          nodeId: tab.nodeId,
          sessionId: tab.sessionId ?? sessionIdRef.current,
          terminalId: remoteId,
          title: nextTitle,
        })
        .catch(() => {});
    }
  };

  const runSearch = (direction: "next" | "prev", queryOverride?: string) => {
    const q = queryOverride ?? searchQuery;
    const inst = instancesRef.current.get(activeTabIdRef.current);
    if (!inst || inst.disposed) return;
    if (!q) {
      try {
        inst.searchAddon.clearDecorations();
      } catch {
        /* ignore */
      }
      return;
    }
    if (direction === "next") inst.searchAddon.findNext(q);
    else inst.searchAddon.findPrevious(q);
  };

  const onSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeSearchBar();
    } else if (e.key === "Enter") {
      e.preventDefault();
      runSearch(e.shiftKey ? "prev" : "next");
    }
  };

  const onHostContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const inst = instancesRef.current.get(activeTabIdRef.current);
    if (!inst || inst.disposed) return;
    if (inst.term.hasSelection()) {
      void navigator.clipboard
        ?.writeText(inst.term.getSelection())
        .catch(() => {});
      inst.term.clearSelection();
    } else {
      void navigator.clipboard
        ?.readText()
        .then((txt) => {
          if (txt && !inst.disposed) inst.term.paste(txt);
        })
        .catch(() => {});
    }
  };

  const startResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragStartRef.current = { y: e.clientY, height };
    setDragging(true);
  };

  return (
    <>
      <div
        className={`terminal-resizer ${dragging ? "dragging" : ""} ${visible ? "" : "hidden"}`}
        role="separator"
        aria-orientation="horizontal"
        aria-label="调整底部终端高度"
        onMouseDown={startResize}
      />
      <section
        className={`terminal-dock ${visible ? "" : "hidden"}`}
        style={{ height }}
        data-testid="terminal-dock"
        data-focus-region="terminal"
        tabIndex={-1}
        aria-label="底部节点终端"
      >
        <header className="terminal-header">
          <div className="terminal-meta">
            <span className="terminal-host-badge mono">
              <Server size={11} />
              <span>{hostName}</span>
            </span>
            <span className="terminal-cwd mono" title={activeTab?.cwd ?? cwd}>
              {activeTab?.cwd ?? cwd}
            </span>
            <div
              className="terminal-tabs"
              role="tablist"
              aria-label="终端标签页"
            >
              {tabs.map((tab) => {
                const isActive = tab.id === activeTab?.id;
                const isRenaming = renamingTabId === tab.id;
                return (
                  <div
                    key={tab.id}
                    className={`terminal-tab mono ${isActive ? "active" : ""}`}
                  >
                    {isRenaming ? (
                      <input
                        className="terminal-tab-rename mono"
                        value={renameDraft}
                        autoFocus
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => commitRename(tab)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            commitRename(tab);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            setRenamingTabId(null);
                            focusActiveTerminal();
                          }
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        className="terminal-tab-btn"
                        onClick={() => {
                          setActiveTabId(tab.id);
                          requestAnimationFrame(() =>
                            instancesRef.current.get(tab.id)?.term.focus(),
                          );
                        }}
                        onDoubleClick={() => beginRename(tab)}
                        title="双击重命名"
                      >
                        <TerminalIcon size={11} />
                        <span>{tab.title}</span>
                        {(tab.status === "exited" || tab.status === "error") && (
                          <span
                            className={`terminal-tab-exit-dot ${tab.status === "exited" && tab.exitCode === 0 ? "ok" : ""}`}
                            title={
                              tab.status === "error"
                                ? (tab.errorMessage ?? "连接失败")
                                : tab.exitCode != null
                                  ? `已退出 (${tab.exitCode})`
                                  : "已退出"
                            }
                          />
                        )}
                      </button>
                    )}
                    {(tab.status === "exited" || tab.status === "error") && (
                      <button
                        type="button"
                        className="terminal-tab-close"
                        aria-label={
                          tab.status === "error"
                            ? `重试连接 ${tab.title}`
                            : `重启 ${tab.title}`
                        }
                        title={tab.status === "error" ? "重试连接" : "重启终端"}
                        onClick={() => restartTab(tab)}
                      >
                        <RotateCw size={10} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="terminal-tab-close"
                      aria-label={`关闭 ${tab.title}`}
                      onClick={() => closeTab(tab.id)}
                    >
                      <X size={11} />
                    </button>
                  </div>
                );
              })}
              <div className="terminal-add-group" ref={shellMenuRef}>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  disabled={draftRequiresMessage}
                  onClick={() => {
                    if (!draftRequiresMessage) addTab();
                  }}
                  aria-label="新建终端标签页"
                  title={
                    draftRequiresMessage
                      ? "发送首条消息后即可启动终端"
                      : "新建终端标签页"
                  }
                >
                  <Plus size={13} />
                </button>
                {shells.length > 1 && (
                  <button
                    type="button"
                    className="terminal-shell-trigger"
                    onClick={() => setShellMenuOpen((v) => !v)}
                    aria-label="选择 Shell"
                    title="选择 Shell"
                  >
                    <ChevronDown size={11} />
                  </button>
                )}
                {shellMenuOpen && shells.length > 1 && (
                  <div
                    className="terminal-shell-menu"
                    role="menu"
                    aria-label="可用 Shell"
                  >
                    {shells.map((sh) => (
                      <button
                        key={sh.path}
                        type="button"
                        role="menuitem"
                        className="terminal-shell-option mono"
                        onClick={() => addTab(sh)}
                      >
                        <span>{sh.name}</span>
                        <span className="terminal-shell-path">{sh.path}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
          <div className="terminal-actions">
            <button
              type="button"
              className={`icon-btn icon-btn-sm ${searchOpen ? "active" : ""}`}
              onClick={() => (searchOpen ? closeSearchBar() : openSearchBar())}
              aria-label="在终端中查找"
              title={`查找 (${formatBinding("mod+f")})`}
            >
              <Search size={12} />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              onClick={onClose}
              aria-label="收起底部终端"
              title={`收起底部终端 (${formatBinding("ctrl+`")})`}
            >
              <X size={14} />
            </button>
          </div>
        </header>
        <div className="terminal-body">
          {searchOpen && (
            <div
              className="terminal-search-bar"
              role="search"
              aria-label="终端搜索"
            >
              <input
                ref={searchInputRef}
                className="terminal-search-input mono"
                type="text"
                placeholder="搜索终端输出…"
                value={searchQuery}
                onChange={(e) => {
                  const next = e.target.value;
                  setSearchQuery(next);
                  runSearch("next", next);
                }}
                onKeyDown={onSearchKeyDown}
              />
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                aria-label="上一个匹配"
                title="上一个 (Shift+Enter)"
                onClick={() => runSearch("prev")}
              >
                <ChevronUp size={12} />
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                aria-label="下一个匹配"
                title="下一个 (Enter)"
                onClick={() => runSearch("next")}
              >
                <ChevronDown size={12} />
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                aria-label="关闭搜索"
                title="关闭 (Esc)"
                onClick={closeSearchBar}
              >
                <X size={12} />
              </button>
            </div>
          )}
          {draftRequiresMessage ? (
            <div
              className="empty-state"
              style={{ color: "var(--metis-text-muted)", flex: 1 }}
            >
              发送首条消息后即可启动终端
            </div>
          ) : (
            <div
              className="terminal-xterm-host"
              data-testid="terminal-xterm-host"
              onContextMenu={onHostContextMenu}
            >
              {tabs.map((tab) => (
                <div
                  key={tab.id}
                  className={`terminal-tab-pane ${tab.id === activeTab?.id ? "active" : ""}`}
                  data-focus-primary={
                    tab.id === activeTab?.id ? "true" : undefined
                  }
                  ref={(el) => {
                    if (el) {
                      hostElsRef.current.set(tab.id, el);
                    } else {
                      hostElsRef.current.delete(tab.id);
                    }
                  }}
                />
              ))}
              {activeTab?.status === "error" && (
                <TerminalErrorOverlay
                  hostName={hostName}
                  errorMessage={activeTab.errorMessage}
                  onRetry={() => restartTab(activeTab)}
                />
              )}
            </div>
          )}
        </div>
      </section>
    </>
  );
}
