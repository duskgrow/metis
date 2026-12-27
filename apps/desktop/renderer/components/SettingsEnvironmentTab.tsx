import { useEffect, useRef, useState } from "react";
import { Check, RotateCcw } from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type {
  DesktopSnapshot,
  MetisDirenvMode,
  MetisEnvShellSource,
} from "../bridge/types";
import { formatHostStatusShort } from "./host-status-utils";
import { MetisSelect } from "./primitives/index";

export interface SettingsEnvironmentTabProps {
  snapshot: DesktopSnapshot;
  nodeId: string;
  onChangeNodeId: (nodeId: string) => void;
}

const DIRENV_OPTIONS: ReadonlyArray<{
  readonly value: MetisDirenvMode;
  readonly label: string;
}> = [
  { value: "auto", label: "自动" },
  { value: true, label: "强制启用" },
  { value: false, label: "禁用" },
];

function formatShellSource(source: MetisEnvShellSource): string {
  if (source === "override") return "自定义路径";
  if (source === "env") return "环境变量";
  return "系统默认";
}

export function SettingsEnvironmentTab({
  snapshot,
  nodeId,
  onChangeNodeId,
}: SettingsEnvironmentTabProps) {
  const { bridge } = useMetisBridge();
  const host = snapshot.hosts.find((h) => h.id === nodeId);
  const hostOffline = Boolean(host && host.status !== "online");
  const envData = snapshot.envSettingsByNode?.[nodeId];

  const [loading, setLoading] = useState(false);
  const [supported, setSupported] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  const [shellMode, setShellMode] = useState<"auto" | "custom">(() =>
    envData && envData.settings.shell !== "auto" ? "custom" : "auto",
  );
  const [customShellPath, setCustomShellPath] = useState<string>(() =>
    envData && envData.settings.shell !== "auto" ? envData.settings.shell : "",
  );
  const [direnvMode, setDirenvMode] = useState<MetisDirenvMode>(
    () => envData?.settings.direnv.enabled ?? "auto",
  );
  const [dirty, setDirty] = useState(false);
  const savedTimerRef = useRef<number | null>(null);

  const clearSavedTimer = () => {
    if (savedTimerRef.current !== null) {
      window.clearTimeout(savedTimerRef.current);
      savedTimerRef.current = null;
    }
  };

  useEffect(
    () => () => {
      clearSavedTimer();
    },
    [],
  );

  useEffect(() => {
    clearSavedTimer();
    setDirty(false);
    setError(null);
    setSaved(false);
    if (hostOffline) {
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    void bridge
      .getEnvSettings?.(nodeId)
      .then((res) => {
        if (!alive || !res) return;
        setSupported(res.supported !== false);
        if (!res.ok) {
          setError(res.error ?? "读取环境设置失败");
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [bridge, nodeId, hostOffline]);

  useEffect(() => {
    if (dirty || !envData) return;
    if (envData.settings.shell === "auto") {
      setShellMode("auto");
      setCustomShellPath("");
    } else {
      setShellMode("custom");
      setCustomShellPath(envData.settings.shell);
    }
    setDirenvMode(envData.settings.direnv.enabled);
  }, [envData, dirty]);

  const handleReset = () => {
    clearSavedTimer();
    if (!envData || envData.settings.shell === "auto") {
      setShellMode("auto");
      setCustomShellPath("");
    } else {
      setShellMode("custom");
      setCustomShellPath(envData.settings.shell);
    }
    setDirenvMode(envData?.settings.direnv.enabled ?? "auto");
    setDirty(false);
    setError(null);
    setSaved(false);
  };

  const handleSave = async () => {
    if (!bridge.saveEnvSettings || saving || hostOffline || !supported) return;
    const shellValue =
      shellMode === "auto" ? "auto" : customShellPath.trim();
    if (shellMode === "custom" && !shellValue) {
      setError("请输入自定义 Shell 可执行文件路径，或切回自动检测");
      return;
    }
    clearSavedTimer();
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const res = await bridge.saveEnvSettings(nodeId, {
        shell: shellValue,
        direnv: { enabled: direnvMode },
      });
      if (!res.ok) {
        setError(res.error ?? "保存环境设置失败");
        return;
      }
      setDirty(false);
      setSaved(true);
      clearSavedTimer();
      savedTimerRef.current = window.setTimeout(() => {
        savedTimerRef.current = null;
        setSaved(false);
      }, 2000);
    } finally {
      setSaving(false);
    }
  };

  const direnv = envData?.direnv;
  const shell = envData?.shell;
  const readOnly = hostOffline || !supported;

  return (
    <>
      <div className="st-hint-banner" data-testid="settings-environment-tab">
        配置节点上执行命令时使用的 Shell 解释器以及 direnv 动态环境集成。界面仅展示可用性状态，绝不暴露环境变量值。
      </div>

      {snapshot.hosts.length > 1 && (
        <section className="st-section">
          <div className="st-row st-row-top">
            <span className="st-row-label">目标节点</span>
            <MetisSelect
              className="st-select"
              aria-label="目标节点"
              size="sm"
              value={nodeId}
              options={snapshot.hosts.map((h) => ({
                value: h.id,
                label: `${h.name} (${formatHostStatusShort(h.status)})`,
              }))}
              onChange={(nextNodeId) => onChangeNodeId(nextNodeId)}
            />
          </div>
        </section>
      )}

      {hostOffline && (
        <div className="st-hint-banner" role="status">
          当前节点处于离线状态，恢复连接后可调整环境设置。
        </div>
      )}

      {!hostOffline && !supported && (
        <div className="st-hint-banner" role="status">
          当前远端节点版本过旧，暂不支持 Shell 与 direnv 环境配置。
        </div>
      )}

      {loading && !envData ? (
        <div className="st-muted">正在检测节点 Shell 与 direnv 状态…</div>
      ) : (
        <>
          <section
            className="st-section"
            data-testid="settings-env-shell-section"
          >
            <div className="st-section-title">Shell 配置</div>
            <div className="st-list">
              <div className="st-row">
                <div className="st-row-meta">
                  <span className="st-row-label">解析方式</span>
                  <span className="st-row-desc">
                    自动检测宿主默认 Shell，或显式指定解释器绝对路径。
                  </span>
                </div>
                <div className="st-seg" role="group" aria-label="Shell 解析方式">
                  <button
                    type="button"
                    disabled={readOnly}
                    className={shellMode === "auto" ? "active" : ""}
                    onClick={() => {
                      setShellMode("auto");
                      setDirty(true);
                      setSaved(false);
                    }}
                  >
                    自动检测
                  </button>
                  <button
                    type="button"
                    disabled={readOnly}
                    className={shellMode === "custom" ? "active" : ""}
                    onClick={() => {
                      setShellMode("custom");
                      if (!customShellPath && shell?.resolved) {
                        setCustomShellPath(shell.resolved);
                      }
                      setDirty(true);
                      setSaved(false);
                    }}
                  >
                    自定义路径
                  </button>
                </div>
              </div>

              {shellMode === "custom" && (
                <div className="st-row">
                  <div className="st-row-meta">
                    <span className="st-row-label">Shell 路径</span>
                    <span className="st-row-desc">
                      支持 POSIX (bash/zsh)、fish、pwsh 或 cmd 解释器路径。
                    </span>
                  </div>
                  <input
                    type="text"
                    className="st-input mono"
                    aria-label="自定义 Shell 路径"
                    disabled={readOnly}
                    placeholder="/bin/zsh 或 /usr/bin/fish"
                    value={customShellPath}
                    onChange={(e) => {
                      setCustomShellPath(e.target.value);
                      setDirty(true);
                      setSaved(false);
                    }}
                  />
                </div>
              )}

              {shell && (
                <div className="st-row" data-testid="env-shell-status">
                  <div className="st-row-meta">
                    <span className="st-row-label">当前生效 Shell</span>
                    <span className="st-row-desc mono">
                      {shell.resolved || "未解析"}
                    </span>
                  </div>
                  <div className="st-row-ctrl">
                    <span className="st-pill mono">{shell.dialect}</span>
                    <span className="st-pill">
                      {formatShellSource(shell.source)}
                    </span>
                  </div>
                </div>
              )}
            </div>
          </section>

          <section
            className="st-section"
            data-testid="settings-env-direnv-section"
          >
            <div className="st-section-title">direnv 动态环境</div>
            <div className="st-list">
              <div className="st-row">
                <div className="st-row-meta">
                  <span className="st-row-label">加载策略</span>
                  <span className="st-row-desc">
                    进入包含 .envrc 的项目目录时自动应用已放行的项目环境。
                  </span>
                </div>
                <div
                  className="st-seg"
                  role="group"
                  aria-label="direnv 加载策略"
                >
                  {DIRENV_OPTIONS.map((opt) => (
                    <button
                      key={String(opt.value)}
                      type="button"
                      disabled={readOnly}
                      className={direnvMode === opt.value ? "active" : ""}
                      onClick={() => {
                        setDirenvMode(opt.value);
                        setDirty(true);
                        setSaved(false);
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {direnv && (
                <div className="st-row" data-testid="env-direnv-status">
                  <div className="st-row-meta">
                    <div className="st-row-ctrl">
                      <span
                        className={`status-dot ${direnv.available ? "dot-online" : "dot-offline"}`}
                      />
                      <span className="st-row-label">
                        {direnv.available ? "direnv 可用" : "未检测到 direnv"}
                      </span>
                    </div>
                    {direnv.binaryPath && (
                      <span className="st-row-desc mono">
                        {direnv.binaryPath}
                      </span>
                    )}
                    {direnv.error && (
                      <span className="st-row-desc">{direnv.error}</span>
                    )}
                  </div>
                  <div className="st-row-ctrl">
                    {direnv.version && (
                      <span className="st-pill mono">v{direnv.version}</span>
                    )}
                    {direnv.blockedForCwd && (
                      <span className="st-pill degraded">
                        当前目录 .envrc 未放行
                      </span>
                    )}
                    {direnv.activeForCwd && !direnv.blockedForCwd && (
                      <span className="st-pill online">当前目录已生效</span>
                    )}
                  </div>
                </div>
              )}
            </div>
          </section>

          {error && (
            <div className="st-error" role="alert">
              {error}
            </div>
          )}

          <div className="st-action-bar">
            <div>
              {readOnly ? (
                <span className="st-muted">只读</span>
              ) : saved ? (
                <span className="st-saved-badge" role="status">
                  <Check size={13} />
                  <span>已保存</span>
                </span>
              ) : dirty ? (
                <span className="st-muted">未保存</span>
              ) : (
                <span className="st-muted">已同步</span>
              )}
            </div>
            <div className="st-row-ctrl">
              <button
                type="button"
                className="btn-secondary"
                disabled={readOnly || !dirty || saving}
                onClick={handleReset}
              >
                <RotateCcw size={12} />
                <span>重置</span>
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={readOnly || !dirty || saving}
                data-testid="env-settings-save-btn"
                onClick={() => void handleSave()}
              >
                <Check size={12} />
                <span>{saving ? "保存中…" : "保存设置"}</span>
              </button>
            </div>
          </div>
        </>
      )}
    </>
  );
}
