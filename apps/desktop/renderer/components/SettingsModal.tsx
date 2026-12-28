import { useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Eye,
  EyeOff,
  Folder,
  KeyRound,
  Palette,
  Plus,
  RefreshCw,
  Server,
  Shield,
  SlidersHorizontal,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type {
  DesktopSnapshot,
  HostNode,
  ReadingDensity,
  ThemeMode,
  ThemePreference,
} from "../bridge/types";
import { isMacPlatform } from "../keyboard/registry";
import "../styles/settings.css";
import { ModelSettingsTab } from "./ModelSettingsTab";
import { MetisSelect } from "./primitives/index";
import { SchemaForm } from "./SchemaForm";
import { SettingsEnvironmentTab } from "./SettingsEnvironmentTab";
import { SettingsRolesTab } from "./SettingsRolesTab";
import { SettingsSkillsTab } from "./SettingsSkillsTab";
import { WorkspaceSettingsSection } from "./WorkspaceSettingsSection";
import {
  formatHostStatusFull,
  formatHostStatusShort,
  hostStatusDotClass,
  isHostConnecting,
} from "./host-status-utils";

export type SettingsTab =
  | "models"
  | "roles"
  | "skills"
  | "environment"
  | "appearance"
  | "hosts"
  | "workspaces"
  | "identity"
  | "runtime";

export type DesktopAtmosphere = "stone" | "slate" | "dusk";
export type DesktopFontPreset = "precision" | "reading" | "craft";

export const DEFAULT_ATMOSPHERE: DesktopAtmosphere = "stone";
export const DEFAULT_FONT_PRESET: DesktopFontPreset = "precision";
export const ATMOSPHERE_STORAGE_KEY = "metis:atmosphere";
export const FONT_PRESET_STORAGE_KEY = "metis:font-preset";

export function sanitizeAtmosphere(
  value: unknown,
): DesktopAtmosphere | undefined {
  return value === "stone" || value === "slate" || value === "dusk"
    ? value
    : undefined;
}

export function sanitizeFontPreset(
  value: unknown,
): DesktopFontPreset | undefined {
  return value === "precision" || value === "reading" || value === "craft"
    ? value
    : undefined;
}

export interface HydratedAppearance {
  readonly atmosphere: DesktopAtmosphere;
  readonly fontPreset: DesktopFontPreset;
  readonly hasExplicitAtmosphere: boolean;
  readonly hasExplicitFontPreset: boolean;
}

export function applyAtmosphereToDocument(
  next: DesktopAtmosphere,
  withTransitionLock: boolean,
  root: HTMLElement | null = typeof document !== "undefined"
    ? document.documentElement
    : null,
): void {
  if (!root) return;
  if (root.dataset.atmosphere === next) return;
  if (!withTransitionLock || typeof requestAnimationFrame !== "function") {
    root.dataset.atmosphere = next;
    return;
  }
  root.dataset.themeSwitching = "true";
  root.dataset.atmosphere = next;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      delete root.dataset.themeSwitching;
    });
  });
}

export function applyFontPresetToDocument(
  next: DesktopFontPreset,
  root: HTMLElement | null = typeof document !== "undefined"
    ? document.documentElement
    : null,
): void {
  if (!root) return;
  if (root.dataset.fontPreset === next) return;
  root.dataset.fontPreset = next;
}

export function readAppearanceStorageItem(
  storage: Pick<Storage, "getItem"> | null | undefined,
  key: string,
): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

export function writeAppearanceStorageItem(
  storage: Pick<Storage, "setItem"> | null | undefined,
  key: string,
  value: string,
): void {
  if (!storage) return;
  try {
    storage.setItem(key, value);
  } catch {
    // Ignore storage quota / sandbox write errors.
  }
}

export function readInitialAppearance(opts?: {
  readonly storage?: Pick<Storage, "getItem"> | null;
  readonly search?: string;
}): HydratedAppearance {
  const search =
    opts?.search ??
    (typeof window !== "undefined" ? window.location.search : "");
  const storage =
    opts && "storage" in opts
      ? opts.storage
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  const params = new URLSearchParams(search);
  const queryAtmosphere = sanitizeAtmosphere(params.get("atmosphere"));
  const queryFontPreset = sanitizeFontPreset(params.get("fontPreset"));
  const storedAtmosphere = sanitizeAtmosphere(
    readAppearanceStorageItem(storage, ATMOSPHERE_STORAGE_KEY),
  );
  const storedFontPreset = sanitizeFontPreset(
    readAppearanceStorageItem(storage, FONT_PRESET_STORAGE_KEY),
  );
  return {
    atmosphere: queryAtmosphere ?? storedAtmosphere ?? DEFAULT_ATMOSPHERE,
    fontPreset: queryFontPreset ?? storedFontPreset ?? DEFAULT_FONT_PRESET,
    hasExplicitAtmosphere: queryAtmosphere !== undefined,
    hasExplicitFontPreset: queryFontPreset !== undefined,
  };
}

export function hydrateAppearanceFromStorage(opts?: {
  readonly storage?: Pick<Storage, "getItem"> | null;
  readonly root?: HTMLElement | null;
  readonly search?: string;
}): HydratedAppearance {
  const resolved = readInitialAppearance(opts);
  const root =
    opts && "root" in opts
      ? opts.root
      : typeof document !== "undefined"
        ? document.documentElement
        : null;
  applyAtmosphereToDocument(resolved.atmosphere, false, root);
  applyFontPresetToDocument(resolved.fontPreset, root);
  return resolved;
}

export interface SettingsModalProps {
  snapshot: DesktopSnapshot;
  theme: ThemeMode;
  onChangeTheme: (next: ThemeMode) => void;
  atmosphere?: DesktopAtmosphere;
  onChangeAtmosphere?: (next: DesktopAtmosphere) => void;
  fontPreset?: DesktopFontPreset;
  onChangeFontPreset?: (next: DesktopFontPreset) => void;
  onReconnectHost: (hostId: string) => void;
  onClose: () => void;
  initialTab?: SettingsTab;
  initialProvider?: string;
  initialNodeId?: string;
  initialFocusEngineId?: string | null;
  onFocusEngineHandled?: () => void;
}

const NAV_ITEMS: Array<{ id: SettingsTab; label: string }> = [
  { id: "models", label: "模型" },
  { id: "roles", label: "角色与权限" },
  { id: "skills", label: "技能" },
  { id: "environment", label: "环境" },
  { id: "appearance", label: "外观" },
  { id: "hosts", label: "节点" },
  { id: "workspaces", label: "工作区" },
  { id: "identity", label: "身份" },
  { id: "runtime", label: "节点高级" },
];
const THEME_OPTIONS: Array<{ id: ThemePreference; label: string }> = [
  { id: "system", label: "跟随系统" },
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
];
const ATMOSPHERE_OPTIONS: ReadonlyArray<{
  readonly id: DesktopAtmosphere;
  readonly label: string;
  readonly description: string;
}> = [
  {
    id: "stone",
    label: "暖纸墨韵",
    description: "温润纸墨底色与赤陶强调",
  },
  {
    id: "slate",
    label: "极简微灰",
    description: "中性冷灰层级与靛蓝强调",
  },
  {
    id: "dusk",
    label: "静谧微蓝",
    description: "微蓝夜雾底色与柔和天青",
  },
];
const FONT_PRESET_OPTIONS: ReadonlyArray<{
  readonly id: DesktopFontPreset;
  readonly label: string;
  readonly description: string;
  readonly specimenProse: string;
  readonly specimenMono: string;
}> = [
  {
    id: "precision",
    label: "精简现代",
    description: "Inter 与清晰无衬线混排",
    specimenProse: "中英混排",
    specimenMono: "0123 fn()",
  },
  {
    id: "reading",
    label: "温润长文",
    description: "正文手书衬线，控件保持锐利",
    specimenProse: "中英混排",
    specimenMono: "0123 fn()",
  },
  {
    id: "craft",
    label: "终端匠艺",
    description: "2:1 中英等宽与技术排印",
    specimenProse: "中英混排",
    specimenMono: "0123 fn()",
  },
];
const ZOOM_PRESETS: readonly number[] = [0.9, 1, 1.1, 1.25, 1.5];
const DENSITY_OPTIONS: Array<{ id: ReadingDensity; label: string }> = [
  { id: "compact", label: "紧凑" },
  { id: "standard", label: "标准" },
  { id: "detailed", label: "完整" },
];

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

function buildPairCommand(
  deviceId: string,
  deviceLabel: string,
  publicKeyPem?: string,
): string {
  const prefix = `metis pair --device-id ${shellQuote(deviceId)} --label ${shellQuote(deviceLabel)}`;
  if (!publicKeyPem?.trim()) {
    return `${prefix} --pubkey <public-key.pem>`;
  }
  // /dev/stdin works with both older host packages (which only accept a path) and newer stdin-aware CLIs.
  return `${prefix} --pubkey /dev/stdin <<'METIS_PUBKEY_EOF'\n${publicKeyPem.trim()}\nMETIS_PUBKEY_EOF`;
}
const formatHostStatus = (host: HostNode): string => {
  if (host.status !== "online") return formatHostStatusFull(host.status);
  const latency = (host as HostNode & { latencyMs?: number }).latencyMs;
  return typeof latency === "number" && Number.isFinite(latency)
    ? `在线 · ${Math.round(latency)}ms`
    : "在线";
};
const resolveThemeMode = (pref: ThemePreference): ThemeMode =>
  pref === "light" || pref === "dark"
    ? pref
    : window.matchMedia?.("(prefers-color-scheme: light)").matches
      ? "light"
      : "dark";

export function SettingsModal({
  snapshot,
  onChangeTheme,
  atmosphere = DEFAULT_ATMOSPHERE,
  onChangeAtmosphere,
  fontPreset = DEFAULT_FONT_PRESET,
  onChangeFontPreset,
  onReconnectHost,
  onClose,
  initialTab,
  initialProvider,
  initialNodeId,
  initialFocusEngineId,
  onFocusEngineHandled,
}: SettingsModalProps) {
  const { bridge } = useMetisBridge();
  const [tab, setTab] = useState<SettingsTab>(() => initialTab ?? "models");
  const [subModalOpen, setSubModalOpen] = useState(false);
  const prevInitialTabRef = useRef<SettingsTab | undefined>(initialTab);
  const [copied, setCopied] = useState<{
    pair?: boolean;
    hub?: boolean;
  }>({});
  const [hubDraft, setHubDraft] = useState(snapshot.hubUrl);
  const [deviceLabelDraft, setDeviceLabelDraft] = useState(
    () => snapshot.deviceLabel || "Metis Desktop",
  );
  const [pairStatus, setPairStatus] = useState<"idle" | "copied" | "error">(
    "idle",
  );
  const [newDirect, setNewDirect] = useState({ label: "", url: "" });
  const [newSsh, setNewSsh] = useState({
    host: "",
    user: "",
    port: "",
    identityFile: "",
  });
  const [sshPending, setSshPending] = useState(false);
  const [sshStatus, setSshStatus] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [confirmRemoveDirectKey, setConfirmRemoveDirectKey] = useState<
    string | null
  >(null);
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [nodeId, setNodeId] = useState(
    () =>
      initialNodeId ||
      snapshot.hosts[0]?.id ||
      Object.keys(snapshot.settingsByNode)[0] ||
      "local",
  );
  const [activeNs, setActiveNs] = useState("");
  const timersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const isMac = useMemo(() => isMacPlatform(), []);

  const directNodesSig = useMemo(
    () =>
      snapshot.directNodes
        .map((dn, idx) => `${dn.id ?? ""}:${dn.label}:${dn.url}:${idx}`)
        .join("|"),
    [snapshot.directNodes],
  );

  useEffect(() => {
    if (initialTab && initialTab !== prevInitialTabRef.current) {
      setTab(initialTab);
    }
    prevInitialTabRef.current = initialTab;
  }, [initialTab]);
  useEffect(() => {
    if (initialNodeId) {
      setNodeId(initialNodeId);
    }
  }, [initialNodeId]);
  useEffect(() => {
    if (initialFocusEngineId) {
      setTab("models");
    }
  }, [initialFocusEngineId]);
  useEffect(() => {
    setConfirmRemoveId(null);
    setConfirmRemoveDirectKey(null);
    setSubModalOpen(false);
  }, [tab]);
  useEffect(() => {
    setConfirmRemoveDirectKey(null);
  }, [directNodesSig]);
  useEffect(
    () => () => {
      for (const id of Object.values(timersRef.current)) clearTimeout(id);
      timersRef.current = {};
    },
    [],
  );
  useEffect(() => {
    setHubDraft(snapshot.hubUrl);
  }, [snapshot.hubUrl]);
  useEffect(() => {
    if (snapshot.deviceLabel) setDeviceLabelDraft(snapshot.deviceLabel);
  }, [snapshot.deviceLabel]);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (subModalOpen) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose, subModalOpen]);

  const hiddenSet = useMemo(
    () => new Set(snapshot.hiddenHostIds),
    [snapshot.hiddenHostIds],
  );
  const visibleHosts = useMemo(
    () =>
      snapshot.hosts.filter(
        (h) => !hiddenSet.has(h.id) && h.lifecycle !== "hidden",
      ),
    [snapshot.hosts, hiddenSet],
  );
  const hiddenHosts = useMemo(
    () =>
      snapshot.hosts.filter(
        (h) => hiddenSet.has(h.id) || h.lifecycle === "hidden",
      ),
    [snapshot.hosts, hiddenSet],
  );
  const effectiveNodeId = snapshot.hosts.some((h) => h.id === nodeId)
    ? nodeId
    : (visibleHosts[0]?.id ?? snapshot.hosts[0]?.id ?? nodeId);
  const schemas = useMemo(
    () => snapshot.settingsByNode[effectiveNodeId] ?? [],
    [snapshot.settingsByNode, effectiveNodeId],
  );
  const currentSchema = useMemo(
    () => schemas.find((s) => s.namespace === activeNs) ?? schemas[0] ?? null,
    [schemas, activeNs],
  );
  const currentNav = NAV_ITEMS.find((item) => item.id === tab) ?? NAV_ITEMS[0];
  const deviceId =
    snapshot.deviceId || snapshot.identityFingerprint.replace(/^ed25519:/, "");

  const flash = (field: "pair" | "hub") => {
    const prev = timersRef.current[field];
    if (prev !== undefined) clearTimeout(prev);
    setCopied((c) => ({ ...c, [field]: true }));
    timersRef.current[field] = setTimeout(() => {
      delete timersRef.current[field];
      setCopied((c) => ({ ...c, [field]: false }));
    }, 1800);
  };
  const handleSelectTheme = (pref: ThemePreference) => {
    onChangeTheme(resolveThemeMode(pref));
    void bridge.setThemePreference(pref);
  };
  const handleSelectAtmosphere = (next: DesktopAtmosphere) => {
    if (onChangeAtmosphere) {
      onChangeAtmosphere(next);
      return;
    }
    applyAtmosphereToDocument(next, true);
    if (typeof window !== "undefined") {
      writeAppearanceStorageItem(
        window.localStorage,
        ATMOSPHERE_STORAGE_KEY,
        next,
      );
      void window.metisDesktop?.config
        ?.update({ atmosphere: next })
        .catch(() => undefined);
    }
  };
  const handleSelectFontPreset = (next: DesktopFontPreset) => {
    if (onChangeFontPreset) {
      onChangeFontPreset(next);
      return;
    }
    applyFontPresetToDocument(next);
    if (typeof window !== "undefined") {
      writeAppearanceStorageItem(
        window.localStorage,
        FONT_PRESET_STORAGE_KEY,
        next,
      );
      void window.metisDesktop?.config
        ?.update({ fontPreset: next })
        .catch(() => undefined);
    }
  };
  const handleGeneratePair = async () => {
    const label = deviceLabelDraft.trim();
    if (!label || !snapshot.publicKeyPem || !deviceId) {
      setPairStatus("error");
      return;
    }
    if (!navigator.clipboard?.writeText) {
      setPairStatus("error");
      return;
    }
    try {
      if (label !== (snapshot.deviceLabel ?? "")) {
        await bridge.updateHubConfig({ deviceLabel: label });
      }
      const command = buildPairCommand(deviceId, label, snapshot.publicKeyPem);
      await navigator.clipboard.writeText(command);
      setPairStatus("copied");
      flash("pair");
    } catch {
      setPairStatus("error");
    }
  };
  const handleSaveHub = async () => {
    await bridge.updateHubConfig({ hubUrl: hubDraft.trim() });
    flash("hub");
  };
  const handleAddDirect = async () => {
    const label = newDirect.label.trim(),
      url = newDirect.url.trim();
    if (!label || !url) return;
    await bridge.updateHubConfig({
      directNodes: [...snapshot.directNodes, { label, url }],
    });
    setNewDirect({ label: "", url: "" });
  };
  const handleConnectSsh = async () => {
    const host = newSsh.host.trim();
    const portText = newSsh.port.trim();
    const port = portText ? Number(portText) : undefined;
    if (!host) return;
    if (
      port !== undefined &&
      (!Number.isInteger(port) || port < 1 || port > 65535)
    ) {
      setSshStatus({ ok: false, message: "SSH 端口必须是 1–65535 之间的整数" });
      return;
    }
    setSshPending(true);
    setSshStatus(null);
    try {
      const result = await bridge.connectSshNode({
        host,
        user: newSsh.user.trim() || undefined,
        port,
        identityFile: newSsh.identityFile.trim() || undefined,
      });
      setSshStatus(
        result.ok
          ? { ok: true, message: "已连接并加入节点列表" }
          : { ok: false, message: result.error || "SSH 节点连接失败" },
      );
    } finally {
      setSshPending(false);
    }
  };
  const navIcon = (id: SettingsTab) =>
    id === "models" ? (
      <Cpu size={14} />
    ) : id === "roles" ? (
      <Shield size={14} />
    ) : id === "skills" ? (
      <BookOpen size={14} />
    ) : id === "environment" ? (
      <Terminal size={14} />
    ) : id === "appearance" ? (
      <Palette size={14} />
    ) : id === "hosts" ? (
      <Server size={14} />
    ) : id === "workspaces" ? (
      <Folder size={14} />
    ) : id === "identity" ? (
      <KeyRound size={14} />
    ) : (
      <SlidersHorizontal size={14} />
    );

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="设置"
      onClick={onClose}
    >
      <div
        className="settings-shell settings-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <nav className="settings-nav" aria-label="设置分类">
          <div className="settings-nav-head">
            <div className="settings-nav-title">设置</div>
          </div>
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`settings-nav-item ${tab === item.id ? "active" : ""}`}
              onClick={() => setTab(item.id)}
            >
              {navIcon(item.id)}
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
        <div className="settings-main">
          <header className="settings-header">
            <h2>{currentNav?.label}</h2>
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              aria-label="关闭设置"
              title="关闭 (Esc)"
            >
              <X size={15} />
            </button>
          </header>
          <div
            className={`settings-body ${tab === "skills" ? "is-skills-tab" : ""}`}
          >
            {tab === "models" && (
              <ModelSettingsTab
                snapshot={snapshot}
                nodeId={effectiveNodeId}
                onChangeNodeId={setNodeId}
                initialProvider={initialProvider}
                focusEngineId={initialFocusEngineId}
                onFocusEngineHandled={onFocusEngineHandled}
              />
            )}
            {tab === "roles" && (
              <SettingsRolesTab
                snapshot={snapshot}
                nodeId={effectiveNodeId}
                onChangeNodeId={setNodeId}
              />
            )}
            {tab === "skills" && (
              <SettingsSkillsTab
                snapshot={snapshot}
                nodeId={effectiveNodeId}
                onChangeNodeId={setNodeId}
              />
            )}
            {tab === "environment" && (
              <SettingsEnvironmentTab
                snapshot={snapshot}
                nodeId={effectiveNodeId}
                onChangeNodeId={setNodeId}
              />
            )}
            {tab === "appearance" && (
              <>
                <section className="st-section">
                  <div className="st-section-title">主题</div>
                  <div className="st-theme-grid">
                    {THEME_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className={`st-theme-card ${snapshot.themePreference === opt.id ? "active" : ""}`}
                        onClick={() => handleSelectTheme(opt.id)}
                      >
                        <span
                          className={`st-theme-swatch swatch-${opt.id}`}
                          aria-hidden="true"
                        >
                          <span className="swatch-rail" />
                          <span className="swatch-canvas">
                            <span className="swatch-bar" />
                          </span>
                        </span>
                        <span className="st-row-label">{opt.label}</span>
                      </button>
                    ))}
                  </div>
                </section>
                <section className="st-section">
                  <div className="st-section-title">氛围主题</div>
                  <div
                    className="st-atmosphere-grid"
                    role="radiogroup"
                    aria-label="氛围主题"
                    data-testid="appearance-atmosphere-group"
                  >
                    {ATMOSPHERE_OPTIONS.map((opt) => {
                      const active = atmosphere === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          data-testid={`atmosphere-option-${opt.id}`}
                          data-atmosphere-option={opt.id}
                          className={`st-appearance-card st-atmo-card ${active ? "active" : ""}`}
                          onClick={() => handleSelectAtmosphere(opt.id)}
                        >
                          <span className="st-atmo-head">
                            <span className="st-row-label">{opt.label}</span>
                            <span
                              className={`st-atmo-dots st-atmo-swatch-${opt.id}`}
                              aria-hidden="true"
                            >
                              <span className="st-atmo-dot dot-bg" />
                              <span className="st-atmo-dot dot-surface" />
                              <span className="st-atmo-dot dot-accent" />
                            </span>
                          </span>
                          <span className="st-appearance-desc">
                            {opt.description}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
                <section className="st-section">
                  <div className="st-section-title">字体预设</div>
                  <div
                    className="st-font-grid"
                    role="radiogroup"
                    aria-label="字体预设"
                    data-testid="appearance-font-preset-group"
                  >
                    {FONT_PRESET_OPTIONS.map((opt) => {
                      const active = fontPreset === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          data-testid={`font-preset-option-${opt.id}`}
                          data-font-preset-option={opt.id}
                          className={`st-appearance-card st-font-card ${active ? "active" : ""}`}
                          onClick={() => handleSelectFontPreset(opt.id)}
                        >
                          <span className="st-font-head">
                            <span className="st-row-label">{opt.label}</span>
                            {active ? (
                              <Check
                                size={12}
                                className="st-appearance-check"
                                aria-hidden="true"
                              />
                            ) : null}
                          </span>
                          <span className="st-appearance-desc">
                            {opt.description}
                          </span>
                          <span
                            className={`st-font-specimen st-font-specimen-${opt.id}`}
                          >
                            <span className="st-font-specimen-prose">
                              {opt.specimenProse}
                            </span>{" "}
                            <span className="st-font-specimen-mono">
                              {opt.specimenMono}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
                <section className="st-section">
                  <div className="st-list">
                    <div className="st-row">
                      <div className="st-row-meta">
                        <span className="st-row-label">缩放比例</span>
                        <span className="st-row-desc mono">
                          {isMac ? "⌘ +/-/0" : "Ctrl +/-/0"}
                        </span>
                      </div>
                      <div
                        className="st-seg"
                        role="group"
                        aria-label="缩放比例"
                      >
                        {ZOOM_PRESETS.map((z) => {
                          const pct = Math.round(z * 100);
                          return (
                            <button
                              key={z}
                              type="button"
                              className={`tnum ${Math.round(snapshot.zoomFactor * 100) === pct ? "active" : ""}`}
                              onClick={() => void bridge.setZoomFactor(z)}
                            >
                              {pct}%
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <div className="st-row">
                      <span className="st-row-label">默认显示密度</span>
                      <div
                        className="st-seg"
                        role="group"
                        aria-label="默认显示密度"
                      >
                        {DENSITY_OPTIONS.map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            className={
                              snapshot.defaultDensity === opt.id ? "active" : ""
                            }
                            onClick={() =>
                              void bridge.setDefaultDensity(opt.id)
                            }
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                </section>
              </>
            )}
            {tab === "hosts" && (
              <>
                <div className="st-hint-banner">
                  本机已自动就绪；如需连接远程节点，可接入中转网关（Hub）、通过
                  SSH 自举，或添加直连地址（支持 http:// 与 https://）。
                </div>
                <section className="st-section">
                  <div className="st-section-head">
                    <span className="st-section-title">中转网关（Hub）</span>
                    <span
                      className={`st-pill ${snapshot.hubConnected ? "online" : "offline"}`}
                    >
                      {snapshot.hubConnected ? "已连接" : "未连接"}
                    </span>
                  </div>
                  <div className="st-inline-form">
                    <input
                      type="text"
                      className="st-input st-input-grow mono"
                      aria-label="Hub 地址"
                      value={hubDraft}
                      onChange={(e) => setHubDraft(e.target.value)}
                      placeholder="https://hub.example.com 或 http://192.168.1.10:4780"
                    />
                    <button
                      type="button"
                      className="btn-primary st-btn-sm"
                      disabled={hubDraft.trim() === snapshot.hubUrl}
                      onClick={() => void handleSaveHub()}
                    >
                      {copied.hub ? <Check size={12} /> : null}
                      <span>{copied.hub ? "已保存" : "保存"}</span>
                    </button>
                  </div>
                </section>
                <section className="st-section">
                  <div className="st-section-title">SSH 节点</div>
                  <div className="st-row-desc">
                    使用系统 OpenSSH
                    探测现有节点；没有可复用节点时自动自举临时节点。远程目标支持
                    Linux / macOS。
                  </div>
                  <div className="st-inline-form">
                    <input
                      type="text"
                      className="st-input st-input-grow mono"
                      aria-label="SSH 主机"
                      placeholder="主机或 ~/.ssh/config 别名"
                      value={newSsh.host}
                      onChange={(e) =>
                        setNewSsh((p) => ({ ...p, host: e.target.value }))
                      }
                    />
                    <input
                      type="text"
                      className="st-input mono"
                      style={{ width: 120 }}
                      aria-label="SSH 用户"
                      placeholder="用户（可选）"
                      value={newSsh.user}
                      onChange={(e) =>
                        setNewSsh((p) => ({ ...p, user: e.target.value }))
                      }
                    />
                    <input
                      type="number"
                      className="st-input mono"
                      style={{ width: 104 }}
                      aria-label="SSH 端口"
                      placeholder="端口 22"
                      min={1}
                      max={65535}
                      value={newSsh.port}
                      onChange={(e) =>
                        setNewSsh((p) => ({ ...p, port: e.target.value }))
                      }
                    />
                    <input
                      type="text"
                      className="st-input st-input-grow mono"
                      aria-label="SSH Identity 文件"
                      placeholder="Identity 文件（可选）"
                      value={newSsh.identityFile}
                      onChange={(e) =>
                        setNewSsh((p) => ({
                          ...p,
                          identityFile: e.target.value,
                        }))
                      }
                    />
                    <button
                      type="button"
                      className="btn-secondary st-btn-sm"
                      disabled={sshPending || !newSsh.host.trim()}
                      onClick={() => void handleConnectSsh()}
                    >
                      <Plus size={12} />
                      <span>{sshPending ? "连接中…" : "连接"}</span>
                    </button>
                  </div>
                  {sshStatus ? (
                    <div className="st-row-desc" role="status">
                      {sshStatus.message}
                    </div>
                  ) : null}
                </section>
                <section className="st-section">
                  <div className="st-section-title">直连节点</div>
                  <div className="st-list">
                    {snapshot.directNodes.length === 0 ? (
                      <div className="st-row">
                        <span className="st-muted">暂无直连节点</span>
                      </div>
                    ) : (
                      snapshot.directNodes.map((dn, idx) => {
                        const directKey = dn.id ?? `${dn.label}-${idx}`;
                        return (
                          <div key={directKey} className="st-row">
                            <div className="st-row-meta">
                              <span className="st-row-label">{dn.label}</span>
                              <span className="st-row-desc mono">{dn.url}</span>
                            </div>
                            <div className="st-row-ctrl">
                              {confirmRemoveDirectKey === directKey ? (
                                <>
                                  <button
                                    type="button"
                                    className="btn-danger st-btn-sm"
                                    aria-label={`确认移除直连节点 ${dn.label}`}
                                    onClick={() => {
                                      setConfirmRemoveDirectKey(null);
                                      void bridge.updateHubConfig({
                                        directNodes:
                                          snapshot.directNodes.filter(
                                            (_, i) => i !== idx,
                                          ),
                                      });
                                    }}
                                  >
                                    确认移除
                                  </button>
                                  <button
                                    type="button"
                                    className="st-ghost-btn"
                                    aria-label={`取消移除直连节点 ${dn.label}`}
                                    onClick={() =>
                                      setConfirmRemoveDirectKey(null)
                                    }
                                  >
                                    取消
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="icon-btn icon-btn-sm"
                                  aria-label={`移除直连节点 ${dn.label}`}
                                  title="移除"
                                  onClick={() =>
                                    setConfirmRemoveDirectKey(directKey)
                                  }
                                >
                                  <Trash2 size={13} />
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                  <div className="st-inline-form">
                    <input
                      type="text"
                      className="st-input"
                      style={{ width: 136 }}
                      aria-label="节点名称"
                      placeholder="名称"
                      value={newDirect.label}
                      onChange={(e) =>
                        setNewDirect((p) => ({ ...p, label: e.target.value }))
                      }
                    />
                    <input
                      type="text"
                      className="st-input st-input-grow mono"
                      aria-label="节点 URL"
                      placeholder="http://192.168.1.20:4790"
                      value={newDirect.url}
                      onChange={(e) =>
                        setNewDirect((p) => ({ ...p, url: e.target.value }))
                      }
                    />
                    <button
                      type="button"
                      className="btn-secondary st-btn-sm"
                      disabled={
                        !newDirect.label.trim() || !newDirect.url.trim()
                      }
                      onClick={() => void handleAddDirect()}
                    >
                      <Plus size={12} />
                      <span>添加</span>
                    </button>
                  </div>
                </section>
                <section className="st-section">
                  <div className="st-section-title">已发现与在线节点</div>
                  <div className="st-list">
                    {visibleHosts.map((host) => (
                      <div key={host.id} className="st-row">
                        <div className="st-row-meta">
                          <div className="st-row-ctrl">
                            <span
                              className={`status-dot ${hostStatusDotClass(host.status)}`}
                            />
                            <span className="st-row-label">{host.name}</span>
                            <span
                              className={`st-pill tnum ${isHostConnecting(host.status) ? "connecting" : host.status}`}
                            >
                              {formatHostStatus(host)}
                            </span>
                          </div>
                          <span className="st-row-desc mono">
                            {host.endpoint}
                          </span>
                        </div>
                        <div className="st-row-ctrl">
                          {confirmRemoveId === host.id ? (
                            <>
                              <button
                                type="button"
                                className="btn-danger st-btn-sm"
                                aria-label={`确认移除节点 ${host.name}`}
                                onClick={() => {
                                  setConfirmRemoveId(null);
                                  void bridge.removeHost(host.id);
                                }}
                              >
                                确认移除
                              </button>
                              <button
                                type="button"
                                className="st-ghost-btn"
                                aria-label={`取消移除节点 ${host.name}`}
                                onClick={() => setConfirmRemoveId(null)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="st-ghost-btn"
                                onClick={() => onReconnectHost(host.id)}
                              >
                                <RefreshCw size={12} />
                                <span>重连</span>
                              </button>
                              {!host.isLocal && (
                                <>
                                  <button
                                    type="button"
                                    className="st-ghost-btn"
                                    onClick={() =>
                                      void bridge.hideHost(host.id)
                                    }
                                  >
                                    <EyeOff size={12} />
                                    <span>隐藏</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="st-ghost-btn danger"
                                    aria-label={`移除节点 ${host.name}`}
                                    onClick={() => setConfirmRemoveId(host.id)}
                                  >
                                    移除
                                  </button>
                                </>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                  {hiddenHosts.length > 0 && (
                    <div className="st-hidden-block">
                      <button
                        type="button"
                        className="st-hidden-toggle"
                        aria-expanded={hiddenOpen}
                        onClick={() => setHiddenOpen((v) => !v)}
                      >
                        {hiddenOpen ? (
                          <ChevronDown size={13} />
                        ) : (
                          <ChevronRight size={13} />
                        )}
                        <span>已隐藏节点 ({hiddenHosts.length})</span>
                      </button>
                      {hiddenOpen && (
                        <div className="st-list">
                          {hiddenHosts.map((host) => (
                            <div key={host.id} className="st-row">
                              <div className="st-row-meta">
                                <span className="st-row-label">
                                  {host.name}
                                </span>
                                <span className="st-row-desc mono">
                                  {host.endpoint}
                                </span>
                              </div>
                              <button
                                type="button"
                                className="st-ghost-btn"
                                onClick={() => void bridge.unhideHost(host.id)}
                              >
                                <Eye size={12} />
                                <span>恢复显示</span>
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </section>
              </>
            )}
            {tab === "workspaces" && (
              <WorkspaceSettingsSection
                snapshot={snapshot}
                onSubModalOpenChange={setSubModalOpen}
                onCloseSettings={onClose}
              />
            )}
            {tab === "identity" && (
              <>
                <div className="st-hint-banner">
                  用于把当前 Desktop 连接到 Hub/Server。填写一个自己能认出的设备名称并生成配对命令，再粘贴到 Hub 主机终端执行一次即可。
                </div>
                <section className="st-section">
                  <div className="st-section-title">配对授权</div>
                  <div className="st-pair-form">
                    <label className="st-pair-label" htmlFor="metis-pair-device-label">
                      设备名称
                    </label>
                    <input
                      id="metis-pair-device-label"
                      type="text"
                      className="st-input"
                      aria-label="设备名称"
                      placeholder="例如：我的 Linux 工作站"
                      value={deviceLabelDraft}
                      onChange={(e) => {
                        setDeviceLabelDraft(e.target.value);
                        setPairStatus("idle");
                      }}
                    />
                    <div className="st-pair-id-row">
                      <span className="st-pair-label">设备 ID</span>
                      <code className="st-pair-id mono">{deviceId}</code>
                    </div>
                    <div className="st-row-desc">
                      设备名称会显示在 Hub 的已授权设备和节点列表中；设备 ID 由系统自动生成，用于唯一标识本机。
                    </div>
                    <div className="st-pair-actions">
                      <button
                        type="button"
                        className="btn-primary st-btn-sm st-copy-command-btn"
                        disabled={
                          !deviceLabelDraft.trim() ||
                          !snapshot.publicKeyPem ||
                          !deviceId
                        }
                        onClick={() => void handleGeneratePair()}
                      >
                        {copied.pair ? <Check size={12} /> : <Copy size={12} />}
                        <span>{copied.pair ? "已复制" : "生成并复制配对命令"}</span>
                      </button>
                      {pairStatus === "copied" ? (
                        <span className="st-pair-status ok" role="status">
                          <Check size={12} />
                          已复制到剪贴板，请到 Hub 主机终端粘贴执行一次
                        </span>
                      ) : null}
                      {pairStatus === "error" ? (
                        <span className="st-pair-status error" role="alert">
                          生成或复制失败，请检查剪贴板权限后重试
                        </span>
                      ) : null}
                    </div>
                  </div>
                </section>
              </>
            )}
            {tab === "runtime" && (
              <>
                <div className="st-hint-banner">
                  调整当前节点上 Agent 的工具沙箱、MCP 服务与运行限制。
                </div>
                <section className="st-section">
                  {snapshot.hosts.length > 1 && (
                    <div className="st-row st-row-top">
                      <span className="st-row-label">目标节点</span>
                      <MetisSelect
                        className="st-select"
                        aria-label="目标节点"
                        size="sm"
                        value={effectiveNodeId}
                        options={snapshot.hosts.map((h) => ({
                          value: h.id,
                          label: `${h.name} (${formatHostStatusShort(h.status)})`,
                        }))}
                        onChange={(nextNodeId) => {
                          setNodeId(nextNodeId);
                          setActiveNs("");
                        }}
                      />
                    </div>
                  )}
                  {schemas.length > 0 && (
                    <div
                      className="st-ns-tabs"
                      role="tablist"
                      aria-label="配置分组"
                    >
                      {schemas.map((s) => (
                        <button
                          key={s.namespace}
                          type="button"
                          role="tab"
                          aria-selected={
                            currentSchema?.namespace === s.namespace
                          }
                          className={`st-ns-tab ${currentSchema?.namespace === s.namespace ? "active" : ""}`}
                          onClick={() => setActiveNs(s.namespace)}
                        >
                          <span>{s.title || s.namespace}</span>
                          {s.namespace.startsWith("plugin.") && (
                            <span className="st-pill">插件</span>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </section>
                {currentSchema ? (
                  <SchemaForm
                    key={`${effectiveNodeId}:${currentSchema.namespace}`}
                    schema={currentSchema}
                    onSave={(vals, rev) =>
                      bridge.updateSettingsNamespace(
                        effectiveNodeId,
                        currentSchema.namespace,
                        vals,
                        rev,
                      )
                    }
                  />
                ) : (
                  <div className="st-muted">
                    当前节点暂无可调整的高级配置项。
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
