import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, RotateCcw } from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type {
  FastModelConfigDto,
  FastModelConfigResponse,
  FastModelConfigUpdateRequest,
  FastModelEndpointProfile,
  FastModelTier,
  HostStatus,
} from "../bridge/types";
import { formatHostStatusFull, isHostConnecting } from "./host-status-utils";

export interface FastModelSettingsCardProps {
  readonly nodeId: string;
  readonly hostStatus?: HostStatus;
  readonly hostName?: string;
  readonly fallbackCredentialRefs?: readonly string[];
}

export type FastModelCredentialMode = "none" | "env" | "ref";

export interface FastModelProfileDraft {
  readonly baseUrl: string;
  readonly model: string;
  readonly credentialMode: FastModelCredentialMode;
  readonly apiKeyEnvVar: string;
  readonly credentialRef: string;
  readonly allowPrivateHttp: boolean;
  readonly label: string;
  readonly timeoutMs: string;
  readonly engineId?: string;
}

export interface FastModelFormDraft {
  readonly decisionTier: FastModelTier;
  readonly decisionUseOverride: boolean;
  readonly decisionOverride: FastModelProfileDraft;
  readonly decisionTimeoutMs?: number;
  readonly askTier: FastModelTier;
  readonly askUseOverride: boolean;
  readonly askOverride: FastModelProfileDraft;
  readonly askTimeoutMs?: number;
  readonly sharedProfile: FastModelProfileDraft;
}

const DECISION_TIER_OPTIONS: ReadonlyArray<{
  readonly value: FastModelTier;
  readonly label: string;
}> = [
  { value: "off", label: "关闭（纯本地规则）" },
  { value: "local", label: "本机或局域网小模型" },
  { value: "fast_cloud", label: "云端快捷模型" },
  { value: "engine_reuse", label: "复用当前引擎" },
];

const ASK_TIER_OPTIONS: ReadonlyArray<{
  readonly value: FastModelTier;
  readonly label: string;
}> = [
  { value: "engine_reuse", label: "复用当前引擎" },
  { value: "local", label: "本机或局域网小模型" },
  { value: "fast_cloud", label: "云端快捷模型" },
  { value: "off", label: "关闭" },
];

const CREDENTIAL_MODE_OPTIONS: ReadonlyArray<{
  readonly value: FastModelCredentialMode;
  readonly label: string;
}> = [
  { value: "none", label: "无凭据" },
  { value: "env", label: "环境变量名" },
  { value: "ref", label: "已配置凭证引用" },
];

function defaultFastModelConfig(): FastModelConfigDto {
  return {
    schemaVersion: 1,
    decision: { tier: "off" },
    ask: { tier: "engine_reuse" },
  };
}

function isEndpointTier(tier: FastModelTier): boolean {
  return tier === "local" || tier === "fast_cloud";
}

function hasAnyProfileData(
  profile: FastModelEndpointProfile | null | undefined,
): boolean {
  if (!profile) return false;
  return Boolean(
    profile.baseUrl ||
      profile.model ||
      profile.apiKeyEnvVar ||
      profile.credentialRef ||
      profile.allowPrivateHttp ||
      profile.label ||
      profile.timeoutMs !== undefined ||
      profile.engineId,
  );
}

export function profileToDraft(
  profile?: FastModelEndpointProfile | null,
): FastModelProfileDraft {
  const credentialMode: FastModelCredentialMode = profile?.credentialRef
    ? "ref"
    : profile?.apiKeyEnvVar
      ? "env"
      : "none";
  return {
    baseUrl: profile?.baseUrl ?? "",
    model: profile?.model ?? "",
    credentialMode,
    apiKeyEnvVar: profile?.apiKeyEnvVar ?? "",
    credentialRef: profile?.credentialRef ?? "",
    allowPrivateHttp: profile?.allowPrivateHttp === true,
    label: profile?.label ?? "",
    timeoutMs:
      profile?.timeoutMs !== undefined ? String(profile.timeoutMs) : "",
    ...(profile?.engineId ? { engineId: profile.engineId } : {}),
  };
}

export function configToDraft(config: FastModelConfigDto): FastModelFormDraft {
  return {
    decisionTier: config.decision.tier,
    decisionUseOverride: hasAnyProfileData(config.decision.profileOverride),
    decisionOverride: profileToDraft(config.decision.profileOverride),
    ...(config.decision.timeoutMs !== undefined
      ? { decisionTimeoutMs: config.decision.timeoutMs }
      : {}),
    askTier: config.ask.tier,
    askUseOverride: hasAnyProfileData(config.ask.profileOverride),
    askOverride: profileToDraft(config.ask.profileOverride),
    ...(config.ask.timeoutMs !== undefined
      ? { askTimeoutMs: config.ask.timeoutMs }
      : {}),
    sharedProfile: profileToDraft(config.sharedProfile),
  };
}

function buildProfilePayload(
  draft: FastModelProfileDraft,
  scope: "shared" | "decision" | "ask",
): { readonly profile: FastModelEndpointProfile | null; readonly error?: string } {
  const baseUrl = draft.baseUrl.trim();
  const model = draft.model.trim();
  const apiKeyEnvVar =
    draft.credentialMode === "env" ? draft.apiKeyEnvVar.trim() : "";
  const credentialRef =
    draft.credentialMode === "ref" ? draft.credentialRef.trim() : "";
  const label = draft.label.trim();
  const rawTimeout = draft.timeoutMs.trim();
  let timeoutMs: number | undefined;
  if (rawTimeout.length > 0) {
    const parsed = Number(rawTimeout);
    if (!Number.isInteger(parsed) || parsed < 100 || parsed > 120_000) {
      return {
        profile: null,
        error: "超时时间需为 100 至 120000 之间的整数毫秒。",
      };
    }
    timeoutMs = parsed;
  }

  const hasFields = Boolean(
    baseUrl ||
      model ||
      apiKeyEnvVar ||
      credentialRef ||
      draft.allowPrivateHttp ||
      label ||
      timeoutMs !== undefined ||
      draft.engineId,
  );
  if (!hasFields) {
    return { profile: null };
  }
  const omitAllowPrivateHttp =
    scope !== "shared" && !baseUrl && !draft.allowPrivateHttp;
  return {
    profile: {
      ...(baseUrl ? { baseUrl } : {}),
      ...(model ? { model } : {}),
      ...(apiKeyEnvVar ? { apiKeyEnvVar } : {}),
      ...(credentialRef ? { credentialRef } : {}),
      ...(omitAllowPrivateHttp
        ? {}
        : { allowPrivateHttp: draft.allowPrivateHttp }),
      ...(label ? { label } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(draft.engineId ? { engineId: draft.engineId } : {}),
    },
  };
}

export function draftToUpdateRequest(
  draft: FastModelFormDraft,
): { readonly patch?: FastModelConfigUpdateRequest; readonly error?: string } {
  const sharedRes = buildProfilePayload(draft.sharedProfile, "shared");
  if (sharedRes.error) return { error: sharedRes.error };

  let decisionOverride: FastModelEndpointProfile | null = null;
  if (draft.decisionUseOverride) {
    const decRes = buildProfilePayload(draft.decisionOverride, "decision");
    if (decRes.error) return { error: decRes.error };
    decisionOverride = decRes.profile;
  }

  let askOverride: FastModelEndpointProfile | null = null;
  if (draft.askUseOverride) {
    const askRes = buildProfilePayload(draft.askOverride, "ask");
    if (askRes.error) return { error: askRes.error };
    askOverride = askRes.profile;
  }

  return {
    patch: {
      schemaVersion: 1,
      sharedProfile: sharedRes.profile,
      decision: {
        tier: draft.decisionTier,
        profileOverride: decisionOverride,
        ...(draft.decisionTimeoutMs !== undefined
          ? { timeoutMs: draft.decisionTimeoutMs }
          : {}),
      },
      ask: {
        tier: draft.askTier,
        profileOverride: askOverride,
        ...(draft.askTimeoutMs !== undefined
          ? { timeoutMs: draft.askTimeoutMs }
          : {}),
      },
    },
  };
}

function summarizeCardStatus(
  draft: FastModelFormDraft,
  hostOffline: boolean,
  hostConnecting: boolean,
  supported: boolean,
  loadState: "loading" | "ready" | "error",
): { readonly label: string; readonly tone: "online" | "muted" | "connecting" } {
  if (hostConnecting) return { label: "连接中", tone: "connecting" };
  if (hostOffline) return { label: "节点离线", tone: "muted" };
  if (!supported) return { label: "暂不支持", tone: "muted" };
  if (loadState === "error") return { label: "读取失败", tone: "muted" };
  if (loadState === "loading") return { label: "读取中", tone: "connecting" };
  if (
    isEndpointTier(draft.decisionTier) ||
    isEndpointTier(draft.askTier)
  ) {
    return { label: "自定义端点", tone: "online" };
  }
  if (draft.decisionTier === "off" && draft.askTier === "off") {
    return { label: "已关闭", tone: "muted" };
  }
  return { label: "默认配置", tone: "online" };
}

interface EndpointProfileFieldsProps {
  readonly scope: "shared" | "decision" | "ask";
  readonly title: string;
  readonly draft: FastModelProfileDraft;
  readonly availableCredentialRefs: readonly string[];
  readonly disabled: boolean;
  readonly onChange: (
    updater: (prev: FastModelProfileDraft) => FastModelProfileDraft,
  ) => void;
}

function EndpointProfileFields({
  scope,
  title,
  draft,
  availableCredentialRefs,
  disabled,
  onChange,
}: EndpointProfileFieldsProps) {
  const idPrefix = `fast-model-${scope}`;
  const isHttpUrl = /^http:\/\//i.test(draft.baseUrl.trim());
  const selectedRefInList = availableCredentialRefs.includes(
    draft.credentialRef.trim(),
  );

  return (
    <div
      className="st-field-stack"
      data-testid={`fast-model-${scope}-profile`}
      style={{
        padding: "10px 12px",
        borderRadius: "8px",
        border: "1px solid var(--metis-border-hairline)",
        background: "var(--metis-bg-surface)",
        gap: "10px",
      }}
    >
      <div className="st-row-label" style={{ fontSize: "12px" }}>
        {title}
      </div>
      <div className="st-field-grid">
        <label className="st-field-label" htmlFor={`${idPrefix}-base-url`}>
          端点地址
        </label>
        <input
          id={`${idPrefix}-base-url`}
          type="text"
          className="st-input st-field-grow mono"
          data-testid={`fast-model-${scope}-base-url`}
          disabled={disabled}
          value={draft.baseUrl}
          onChange={(e) => {
            const value = e.target.value;
            onChange((prev) => ({ ...prev, baseUrl: value }));
          }}
          placeholder="http://127.0.0.1:11434/v1 或 https://api.example.com/v1"
        />

        <label className="st-field-label" htmlFor={`${idPrefix}-model`}>
          模型名称
        </label>
        <input
          id={`${idPrefix}-model`}
          type="text"
          className="st-input st-field-grow mono"
          data-testid={`fast-model-${scope}-model`}
          disabled={disabled}
          value={draft.model}
          onChange={(e) => {
            const value = e.target.value;
            onChange((prev) => ({ ...prev, model: value }));
          }}
          placeholder="如 qwen2.5:7b / gpt-4o-mini / deepseek-chat"
        />

        <span className="st-field-label">凭据方式</span>
        <div className="st-field-stack" style={{ gap: "6px" }}>
          <div
            className="st-seg"
            role="group"
            aria-label={`${title} 凭据方式`}
          >
            {CREDENTIAL_MODE_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                disabled={disabled}
                data-testid={`fast-model-${scope}-cred-mode-${opt.value}`}
                className={draft.credentialMode === opt.value ? "active" : ""}
                onClick={() => {
                  onChange((prev) => {
                    const nextRef =
                      opt.value === "ref" &&
                      !prev.credentialRef.trim() &&
                      availableCredentialRefs[0]
                        ? availableCredentialRefs[0]
                        : prev.credentialRef;
                    return {
                      ...prev,
                      credentialMode: opt.value,
                      credentialRef: nextRef,
                    };
                  });
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {draft.credentialMode === "env" && (
            <input
              id={`${idPrefix}-env-var`}
              type="text"
              className="st-input st-field-grow mono"
              data-testid={`fast-model-${scope}-env-var`}
              aria-label={`${title} 环境变量名`}
              disabled={disabled}
              autoComplete="off"
              value={draft.apiKeyEnvVar}
              onChange={(e) => {
                const value = e.target.value;
                onChange((prev) => ({ ...prev, apiKeyEnvVar: value }));
              }}
              placeholder="环境变量名，如 OPENAI_API_KEY"
            />
          )}

          {draft.credentialMode === "ref" && (
            <div className="st-field-stack" style={{ gap: "6px" }}>
              {availableCredentialRefs.length > 0 && (
                <select
                  className="st-select st-field-grow mono"
                  data-testid={`fast-model-${scope}-cred-ref-select`}
                  aria-label={`${title} 已配置凭证引用`}
                  disabled={disabled}
                  value={selectedRefInList ? draft.credentialRef.trim() : ""}
                  onChange={(e) => {
                    const value = e.target.value;
                    if (value) {
                      onChange((prev) => ({ ...prev, credentialRef: value }));
                    }
                  }}
                >
                  <option value="">选择节点已配置凭证…</option>
                  {availableCredentialRefs.map((ref) => (
                    <option key={ref} value={ref}>
                      {ref}
                    </option>
                  ))}
                </select>
              )}
              <input
                id={`${idPrefix}-cred-ref`}
                type="text"
                className="st-input st-field-grow mono"
                data-testid={`fast-model-${scope}-cred-ref`}
                aria-label={`${title} 凭证引用标识`}
                disabled={disabled}
                autoComplete="off"
                value={draft.credentialRef}
                onChange={(e) => {
                  const value = e.target.value;
                  onChange((prev) => ({ ...prev, credentialRef: value }));
                }}
                placeholder="输入已配置凭证引用标识，如 OPENAI_API_KEY"
              />
            </div>
          )}

          <span className="st-row-desc">
            仅保存环境变量名或已配置凭证引用，绝不存储明文密钥。
          </span>
        </div>

        <label className="st-field-label" htmlFor={`${idPrefix}-label`}>
          显示名称
        </label>
        <input
          id={`${idPrefix}-label`}
          type="text"
          className="st-input st-field-grow"
          data-testid={`fast-model-${scope}-label`}
          disabled={disabled}
          value={draft.label}
          onChange={(e) => {
            const value = e.target.value;
            onChange((prev) => ({ ...prev, label: value }));
          }}
          placeholder="可选，如 本机 Ollama"
        />

        <label className="st-field-label" htmlFor={`${idPrefix}-timeout`}>
          超时（毫秒）
        </label>
        <input
          id={`${idPrefix}-timeout`}
          type="text"
          inputMode="numeric"
          className="st-input st-input-num mono"
          data-testid={`fast-model-${scope}-timeout`}
          disabled={disabled}
          value={draft.timeoutMs}
          onChange={(e) => {
            const value = e.target.value;
            onChange((prev) => ({ ...prev, timeoutMs: value }));
          }}
          placeholder="默认"
        />
      </div>

      <label
        className="st-row-inline"
        style={{ cursor: disabled ? "default" : "pointer", gap: "8px" }}
      >
        <input
          type="checkbox"
          data-testid={`fast-model-${scope}-allow-private-http`}
          disabled={disabled}
          checked={draft.allowPrivateHttp}
          onChange={(e) => {
            const checked = e.target.checked;
            onChange((prev) => ({ ...prev, allowPrivateHttp: checked }));
          }}
        />
        <span className="st-row-desc" style={{ color: "var(--metis-text-secondary)" }}>
          允许访问本机或局域网 HTTP 推理端点（如 Ollama / vLLM）
        </span>
      </label>

      {isHttpUrl && !draft.allowPrivateHttp && (
        <div className="st-field-warn">
          当前端点使用 HTTP 协议，保存并启用前需勾选上方显式允许开关。
        </div>
      )}
    </div>
  );
}

export function FastModelSettingsCard({
  nodeId,
  hostStatus,
  hostName,
  fallbackCredentialRefs,
}: FastModelSettingsCardProps) {
  const { bridge } = useMetisBridge();
  const hostConnecting = isHostConnecting(hostStatus);
  const hostOffline = Boolean(
    hostStatus && hostStatus !== "online" && !hostConnecting,
  );

  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [supported, setSupported] = useState(true);
  const [config, setConfig] = useState<FastModelConfigDto>(() =>
    defaultFastModelConfig(),
  );
  const [slotStatus, setSlotStatus] =
    useState<FastModelConfigResponse["status"]>(undefined);
  const [serverCredentialRefs, setServerCredentialRefs] = useState<
    readonly string[]
  >([]);
  const [draft, setDraft] = useState<FastModelFormDraft>(() =>
    configToDraft(defaultFastModelConfig()),
  );
  const [sharedManualOpen, setSharedManualOpen] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const aliveRef = useRef(true);
  const activeNodeIdRef = useRef(nodeId);
  const saveSeqRef = useRef(0);
  const savedTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(
    null,
  );

  const clearSavedTimer = useCallback(() => {
    if (savedTimerRef.current !== null) {
      globalThis.clearTimeout(savedTimerRef.current);
      savedTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      saveSeqRef.current += 1;
      clearSavedTimer();
    };
  }, [clearSavedTimer]);

  useEffect(() => {
    activeNodeIdRef.current = nodeId;
    saveSeqRef.current += 1;
    clearSavedTimer();
    const def = defaultFastModelConfig();
    setConfig(def);
    setDraft(configToDraft(def));
    setSlotStatus(undefined);
    setServerCredentialRefs([]);
    setSupported(true);
    setDirty(false);
    setSaving(false);
    setSaved(false);
    setError(null);
    setSharedManualOpen(false);

    if (hostOffline || hostConnecting) {
      setLoadState("ready");
      return;
    }

    if (!bridge.getFastModelConfig) {
      setSupported(false);
      setLoadState("ready");
      return;
    }

    let alive = true;
    setLoadState("loading");
    void bridge
      .getFastModelConfig(nodeId)
      .then((res) => {
        if (!alive || !aliveRef.current) return;
        if (!res.ok) {
          if (res.supported === false) {
            setSupported(false);
            setLoadState("ready");
            setError(null);
            return;
          }
          setError(res.error ?? "读取快捷模型配置失败");
          setLoadState("error");
          return;
        }
        const nextConfig = res.config ?? defaultFastModelConfig();
        setSupported(res.supported !== false);
        setConfig(nextConfig);
        setDraft(configToDraft(nextConfig));
        setSlotStatus(res.status);
        setServerCredentialRefs(res.availableCredentialRefs ?? []);
        setLoadState("ready");
      })
      .catch((err) => {
        if (!alive || !aliveRef.current) return;
        setError(err instanceof Error ? err.message : "读取快捷模型配置失败");
        setLoadState("error");
      });

    return () => {
      alive = false;
      saveSeqRef.current += 1;
    };
  }, [
    bridge,
    nodeId,
    hostOffline,
    hostConnecting,
    reloadNonce,
    clearSavedTimer,
  ]);

  const availableCredentialRefs = useMemo(() => {
    const merged = new Set<string>();
    for (const ref of serverCredentialRefs) {
      if (ref.trim()) merged.add(ref.trim());
    }
    for (const ref of fallbackCredentialRefs ?? []) {
      if (ref.trim()) merged.add(ref.trim());
    }
    return [...merged];
  }, [serverCredentialRefs, fallbackCredentialRefs]);

  const readOnly =
    hostOffline ||
    hostConnecting ||
    !supported ||
    !bridge.saveFastModelConfig ||
    loadState === "loading" ||
    loadState === "error";

  const needsSharedProfile =
    isEndpointTier(draft.decisionTier) ||
    isEndpointTier(draft.askTier) ||
    hasAnyProfileData(config.sharedProfile);
  const showSharedProfile = needsSharedProfile || sharedManualOpen;

  const updateDraft = (updater: (prev: FastModelFormDraft) => FastModelFormDraft) => {
    if (readOnly) return;
    clearSavedTimer();
    setDraft(updater);
    setDirty(true);
    setSaved(false);
    setError(null);
  };

  const handleReset = () => {
    if (readOnly) return;
    clearSavedTimer();
    setDraft(configToDraft(config));
    setDirty(false);
    setSaved(false);
    setError(null);
  };

  const handleSave = async () => {
    if (!bridge.saveFastModelConfig || saving || readOnly) return;
    const built = draftToUpdateRequest(draft);
    if (built.error || !built.patch) {
      setError(built.error ?? "快捷模型配置参数无效");
      return;
    }
    const requestNodeId = nodeId;
    const saveSeq = saveSeqRef.current + 1;
    saveSeqRef.current = saveSeq;
    const isCurrentSave = () =>
      aliveRef.current &&
      activeNodeIdRef.current === requestNodeId &&
      saveSeqRef.current === saveSeq;

    clearSavedTimer();
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const res = await bridge.saveFastModelConfig(requestNodeId, built.patch);
      if (!isCurrentSave()) return;
      if (!res.ok) {
        if (res.supported === false) {
          setSupported(false);
        }
        setError(res.error ?? "保存快捷模型配置失败");
        return;
      }
      const nextConfig = res.config ?? config;
      setConfig(nextConfig);
      setDraft(configToDraft(nextConfig));
      setSlotStatus(res.status);
      if (res.availableCredentialRefs) {
        setServerCredentialRefs(res.availableCredentialRefs);
      }
      setDirty(false);
      setSaved(true);
      savedTimerRef.current = globalThis.setTimeout(() => {
        savedTimerRef.current = null;
        if (!isCurrentSave()) return;
        setSaved(false);
      }, 2000);
    } catch (err) {
      if (!isCurrentSave()) return;
      setError(err instanceof Error ? err.message : "保存快捷模型配置失败");
    } finally {
      if (isCurrentSave()) {
        setSaving(false);
      }
    }
  };

  const statusBadge = summarizeCardStatus(
    draft,
    hostOffline,
    hostConnecting,
    supported,
    loadState,
  );

  return (
    <section
      className="st-section"
      data-testid="fast-model-settings-card"
      aria-label="即时语义辅助（快捷模型）"
    >
      <div className="st-provider-card expanded">
        <div
          className="st-section-head"
          style={{
            padding: "10px 12px",
            borderBottom: "1px solid var(--metis-border-hairline)",
          }}
        >
          <div className="st-row-meta">
            <span className="st-row-label">即时语义辅助（快捷模型）</span>
            <span className="st-row-desc">
              可选配置低延迟辅助模型，用于随手唤起时的输入分拣与临时便签问答；不绑定特定服务商，默认零额外密钥即可工作。
            </span>
          </div>
          <span
            className={`st-pill ${statusBadge.tone === "online" ? "online" : statusBadge.tone === "connecting" ? "connecting" : ""}`}
            data-testid="fast-model-status-pill"
          >
            {statusBadge.label}
          </span>
        </div>

        <div className="st-provider-body" style={{ gap: "10px" }}>
          {hostConnecting && (
            <div
              className="st-hint-banner"
              role="status"
              data-testid="fast-model-connecting"
            >
              {hostName
                ? `${hostName} ${formatHostStatusFull(hostStatus ?? "connecting")}，就绪后将自动加载快捷模型配置。`
                : "节点正在连接，就绪后将自动加载快捷模型配置。"}
            </div>
          )}

          {hostOffline && (
            <div
              className="st-hint-banner"
              role="status"
              data-testid="fast-model-offline"
            >
              当前节点处于离线状态，恢复连接后可调整快捷模型配置。
            </div>
          )}

          {!hostOffline && !hostConnecting && !supported && (
            <div
              className="st-hint-banner"
              role="status"
              data-testid="fast-model-unsupported"
            >
              当前节点暂不支持快捷模型配置，升级或启用宿主服务后即可使用。
            </div>
          )}

          {!hostOffline && !hostConnecting && loadState === "loading" && (
            <div
              className="st-muted"
              role="status"
              data-testid="fast-model-loading"
            >
              正在读取快捷模型配置…
            </div>
          )}

          {!hostOffline && !hostConnecting && loadState === "error" && (
            <div className="st-row-inline" style={{ justifyContent: "space-between" }}>
              <div
                className="st-error"
                role="alert"
                data-testid="fast-model-error"
              >
                {error ?? "读取快捷模型配置失败"}
              </div>
              <button
                type="button"
                className="st-ghost-btn"
                data-testid="fast-model-retry-btn"
                onClick={() => setReloadNonce((n) => n + 1)}
              >
                <RotateCcw size={12} />
                <span>重试</span>
              </button>
            </div>
          )}

          {loadState !== "loading" && (
            <>
              <div className="st-list">
                <div className="st-row align-start">
                  <div className="st-row-meta">
                    <label
                      className="st-row-label"
                      htmlFor="fast-model-decision-tier"
                    >
                      意图与收件箱分拣
                    </label>
                    <span className="st-row-desc">
                      在随手唤起时辅助判断工作区归属，并在收件箱入库后提供非破坏性重复或冲突建议。
                    </span>
                    {slotStatus?.decision.warning && (
                      <span className="st-field-warn">
                        {slotStatus.decision.warning}
                      </span>
                    )}
                  </div>
                  <div className="st-row-ctrl">
                    <select
                      id="fast-model-decision-tier"
                      className="st-select"
                      data-testid="fast-model-decision-tier"
                      aria-label="意图与收件箱分拣模式"
                      disabled={readOnly}
                      value={draft.decisionTier}
                      onChange={(e) => {
                        const nextTier = e.target.value as FastModelTier;
                        updateDraft((prev) => ({
                          ...prev,
                          decisionTier: nextTier,
                        }));
                      }}
                    >
                      {DECISION_TIER_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="st-row align-start">
                  <div className="st-row-meta">
                    <label
                      className="st-row-label"
                      htmlFor="fast-model-ask-tier"
                    >
                      临时便签问答
                    </label>
                    <span className="st-row-desc">
                      用于轻量追问与临时查阅，不打断当前对话线程；默认复用已配置引擎，无需额外密钥。
                    </span>
                    {slotStatus?.ask.warning && (
                      <span className="st-field-warn">
                        {slotStatus.ask.warning}
                      </span>
                    )}
                  </div>
                  <div className="st-row-ctrl">
                    <select
                      id="fast-model-ask-tier"
                      className="st-select"
                      data-testid="fast-model-ask-tier"
                      aria-label="临时便签问答模式"
                      disabled={readOnly}
                      value={draft.askTier}
                      onChange={(e) => {
                        const nextTier = e.target.value as FastModelTier;
                        updateDraft((prev) => ({
                          ...prev,
                          askTier: nextTier,
                        }));
                      }}
                    >
                      {ASK_TIER_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              {!needsSharedProfile && (
                <button
                  type="button"
                  className="st-hidden-toggle"
                  data-testid="fast-model-shared-toggle"
                  aria-expanded={showSharedProfile}
                  disabled={readOnly}
                  onClick={() => setSharedManualOpen((v) => !v)}
                >
                  {showSharedProfile ? (
                    <ChevronDown size={12} />
                  ) : (
                    <ChevronRight size={12} />
                  )}
                  <span>
                    {showSharedProfile
                      ? "收起共享快捷模型端点"
                      : "预配置共享快捷模型端点（可选）"}
                  </span>
                </button>
              )}

              {showSharedProfile && (
                <EndpointProfileFields
                  scope="shared"
                  title="共享快捷模型端点（两项共用，除非下方单独覆盖）"
                  draft={draft.sharedProfile}
                  availableCredentialRefs={availableCredentialRefs}
                  disabled={readOnly}
                  onChange={(updater) =>
                    updateDraft((prev) => ({
                      ...prev,
                      sharedProfile: updater(prev.sharedProfile),
                    }))
                  }
                />
              )}

              {(isEndpointTier(draft.decisionTier) ||
                draft.decisionUseOverride) && (
                <div className="st-field-stack" style={{ gap: "8px" }}>
                  <label
                    className="st-row-inline"
                    style={{ cursor: readOnly ? "default" : "pointer", gap: "8px" }}
                  >
                    <input
                      type="checkbox"
                      data-testid="fast-model-decision-override-toggle"
                      disabled={readOnly}
                      checked={draft.decisionUseOverride}
                      onChange={(e) =>
                        updateDraft((prev) => ({
                          ...prev,
                          decisionUseOverride: e.target.checked,
                        }))
                      }
                    />
                    <span className="st-row-desc" style={{ color: "var(--metis-text-secondary)" }}>
                      为「意图与收件箱分拣」单独指定端点（覆盖共享配置）
                    </span>
                  </label>
                  {draft.decisionUseOverride && (
                    <EndpointProfileFields
                      scope="decision"
                      title="意图与收件箱分拣 · 独立端点"
                      draft={draft.decisionOverride}
                      availableCredentialRefs={availableCredentialRefs}
                      disabled={readOnly}
                      onChange={(updater) =>
                        updateDraft((prev) => ({
                          ...prev,
                          decisionOverride: updater(prev.decisionOverride),
                        }))
                      }
                    />
                  )}
                </div>
              )}

              {(isEndpointTier(draft.askTier) || draft.askUseOverride) && (
                <div className="st-field-stack" style={{ gap: "8px" }}>
                  <label
                    className="st-row-inline"
                    style={{ cursor: readOnly ? "default" : "pointer", gap: "8px" }}
                  >
                    <input
                      type="checkbox"
                      data-testid="fast-model-ask-override-toggle"
                      disabled={readOnly}
                      checked={draft.askUseOverride}
                      onChange={(e) =>
                        updateDraft((prev) => ({
                          ...prev,
                          askUseOverride: e.target.checked,
                        }))
                      }
                    />
                    <span className="st-row-desc" style={{ color: "var(--metis-text-secondary)" }}>
                      为「临时便签问答」单独指定端点（覆盖共享配置）
                    </span>
                  </label>
                  {draft.askUseOverride && (
                    <EndpointProfileFields
                      scope="ask"
                      title="临时便签问答 · 独立端点"
                      draft={draft.askOverride}
                      availableCredentialRefs={availableCredentialRefs}
                      disabled={readOnly}
                      onChange={(updater) =>
                        updateDraft((prev) => ({
                          ...prev,
                          askOverride: updater(prev.askOverride),
                        }))
                      }
                    />
                  )}
                </div>
              )}

              {error && loadState !== "error" && (
                <div
                  className="st-error"
                  role="alert"
                  data-testid="fast-model-error"
                >
                  {error}
                </div>
              )}

              <div className="st-action-bar" style={{ paddingTop: "4px" }}>
                <div>
                  {saved && (
                    <span
                      className="st-saved-badge"
                      data-testid="fast-model-saved"
                    >
                      <Check size={12} />
                      <span>已保存</span>
                    </span>
                  )}
                </div>
                <div className="st-row-ctrl">
                  {dirty && (
                    <button
                      type="button"
                      className="st-ghost-btn"
                      data-testid="fast-model-reset-btn"
                      disabled={saving || readOnly}
                      onClick={handleReset}
                    >
                      <RotateCcw size={12} />
                      <span>重置</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-primary st-btn-sm"
                    data-testid="fast-model-save-btn"
                    disabled={!dirty || saving || readOnly}
                    onClick={() => void handleSave()}
                  >
                    <span>{saving ? "保存中…" : "保存快捷模型设置"}</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
