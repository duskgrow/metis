import { useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Pencil,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import { formatUserError } from "../bridge/error-messages";
import type {
  ConfigurableProviderInfo,
  DesktopSnapshot,
  ModelCatalogEntry,
} from "../bridge/types";
import { CustomProviderForm } from "./CustomProviderForm";
import { ExternalEnginesSection } from "./ExternalEnginesSection";
import { FastModelSettingsCard } from "./FastModelSettingsCard";
import { MetisSelect } from "./primitives/index";
import {
  formatHostStatusFull,
  formatHostStatusShort,
  isHostConnecting,
} from "./host-status-utils";

export interface ModelSettingsTabProps {
  snapshot: DesktopSnapshot;
  nodeId: string;
  onChangeNodeId: (nodeId: string) => void;
  initialProvider?: string;
  focusEngineId?: string | null;
  onFocusEngineHandled?: () => void;
}

const OFFICIAL_META: ReadonlyArray<{ keys: readonly string[]; label: string }> =
  [
    { keys: ["anthropic"], label: "Anthropic (Claude)" },
    { keys: ["openai"], label: "OpenAI" },
    { keys: ["google", "gemini"], label: "Google (Gemini)" },
    { keys: ["kimi", "moonshot", "moonshotai"], label: "Kimi (Moonshot)" },
    { keys: ["deepseek-official", "deepseek"], label: "DeepSeek" },
    { keys: ["openrouter"], label: "OpenRouter" },
  ];
const isCustom = (p: ConfigurableProviderInfo): boolean =>
  p.isCustom === true || p.settingsPath[0] === "customProviders";
const friendlyLabel = (p: ConfigurableProviderInfo): string =>
  OFFICIAL_META.find((m) => m.keys.includes(p.provider.toLowerCase()))?.label ??
  p.displayName;
const fmtCtx = (n?: number): string | null =>
  !n || !Number.isFinite(n)
    ? null
    : n >= 1_000_000
      ? `${Math.round(n / 100_000) / 10}M`
      : `${Math.round(n / 1000)}k`;
const defaultEffortFor = (entry: ModelCatalogEntry): string | undefined =>
  entry.reasoning.kind === "levels"
    ? entry.reasoning.defaultLevel
    : entry.reasoning.kind === "toggle"
      ? entry.reasoning.defaultEnabled
        ? "on"
        : "off"
      : undefined;

function ProviderCard({
  nodeId,
  provider,
  label,
  expanded,
  onToggle,
  onEditCustom,
}: {
  nodeId: string;
  provider: ConfigurableProviderInfo;
  label: string;
  expanded: boolean;
  onToggle: () => void;
  onEditCustom?: () => void;
}) {
  const { bridge } = useMetisBridge();
  const custom = isCustom(provider);
  const [apiKey, setApiKey] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [advOpen, setAdvOpen] = useState(false);
  const [baseURL, setBaseURL] = useState(provider.baseURL ?? "");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingRemove, setConfirmingRemove] = useState(false);

  useEffect(() => {
    setBaseURL(provider.baseURL ?? "");
    setApiKey("");
    setError(null);
    setConfirmingRemove(false);
  }, [nodeId, provider.provider, provider.baseURL]);
  useEffect(() => {
    if (!expanded) setConfirmingRemove(false);
  }, [expanded]);

  const handleSave = async () => {
    if (busy) return;
    setConfirmingRemove(false);
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const urlChanged = baseURL.trim() !== (provider.baseURL ?? "");
      const res = await bridge.saveProviderConfig(nodeId, {
        settingsNs: provider.settingsNs,
        settingsPath: provider.settingsPath,
        apiKeyRef: provider.apiKeyRef,
        apiKey: apiKey.trim() || undefined,
        baseURL: urlChanged ? baseURL : undefined,
      });
      if (!res.ok) {
        setError(res.error ?? "保存失败");
        return;
      }
      setApiKey("");
      setSaved(true);
      window.setTimeout(() => setSaved(false), 1800);
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res =
        custom && bridge.deleteCustomProvider
          ? await bridge.deleteCustomProvider(
              nodeId,
              provider.provider,
              provider.apiKeyRef,
            )
          : await bridge.saveProviderConfig(nodeId, {
              settingsNs: provider.settingsNs,
              settingsPath: provider.settingsPath,
              apiKeyRef: provider.apiKeyRef,
              unsetApiKey: true,
            });
      if (!res.ok) setError(res.error ?? "操作失败");
      else setApiKey("");
    } finally {
      setConfirmingRemove(false);
      setBusy(false);
    }
  };

  const canSave = Boolean(
    apiKey.trim() || baseURL.trim() !== (provider.baseURL ?? ""),
  );
  return (
    <div className={`st-provider-card ${expanded ? "expanded" : ""}`}>
      <button
        type="button"
        className="st-provider-head"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <span className="st-row-ctrl">
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span className="st-row-label">{label}</span>
          {custom && <span className="st-pill">自定义</span>}
        </span>
        <span className="st-row-ctrl">
          <span
            className={`status-dot ${provider.hasKey ? "dot-online" : "dot-offline"}`}
          />
          <span className="st-muted">
            {provider.hasKey ? "已配置" : "未配置"}
          </span>
        </span>
      </button>
      {expanded && (
        <div className="st-provider-body">
          <div className="st-inline-form">
            <div className="st-secret-wrap st-input-grow">
              <input
                type={revealed ? "text" : "password"}
                className="st-input mono"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                autoComplete="off"
                aria-label={`${label} API Key`}
                placeholder={
                  provider.hasKey
                    ? "已保存密钥（输入新密钥可更新）"
                    : `粘贴 ${label} API Key`
                }
              />
              <button
                type="button"
                className="icon-btn icon-btn-sm st-secret-btn"
                aria-label={revealed ? "隐藏密钥" : "显示密钥"}
                onClick={() => setRevealed((v) => !v)}
              >
                {revealed ? <EyeOff size={13} /> : <Eye size={13} />}
              </button>
            </div>
            <button
              type="button"
              className="btn-primary st-btn-sm"
              disabled={!canSave || busy}
              onClick={() => void handleSave()}
            >
              <span>{busy ? "保存中…" : "保存"}</span>
            </button>
          </div>
          <button
            type="button"
            className="st-hidden-toggle"
            aria-expanded={advOpen}
            onClick={() => setAdvOpen((v) => !v)}
          >
            {advOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span>高级：自定义代理地址</span>
          </button>
          {advOpen && (
            <input
              type="text"
              className="st-input st-field-grow mono"
              value={baseURL}
              onChange={(e) => setBaseURL(e.target.value)}
              placeholder={
                provider.defaultBaseURL ||
                "https://api.example.com/v1（留空使用官方默认地址）"
              }
            />
          )}
          {(error || provider.error) && (
            <div className="st-error">
              {error ?? formatUserError(provider.error)}
            </div>
          )}
          <div className="st-provider-actions">
            <div>
              {saved && (
                <span className="st-saved-badge">
                  <Check size={12} />
                  <span>已保存</span>
                </span>
              )}
            </div>
            <div className="st-row-ctrl">
              {confirmingRemove ? (
                <>
                  <button
                    type="button"
                    className="btn-danger st-btn-sm"
                    disabled={busy}
                    aria-label={
                      custom
                        ? `确认删除自定义 Provider ${label}`
                        : `确认清除 ${label} 密钥`
                    }
                    onClick={() => void handleRemove()}
                  >
                    <span>
                      {busy
                        ? custom
                          ? "删除中…"
                          : "清除中…"
                        : custom
                          ? "确认删除"
                          : "确认清除"}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="st-ghost-btn"
                    disabled={busy}
                    aria-label={
                      custom
                        ? `取消删除自定义 Provider ${label}`
                        : `取消清除 ${label} 密钥`
                    }
                    onClick={() => setConfirmingRemove(false)}
                  >
                    取消
                  </button>
                </>
              ) : (
                <>
                  {custom && onEditCustom && (
                    <button
                      type="button"
                      className="st-ghost-btn"
                      onClick={onEditCustom}
                    >
                      <Pencil size={12} />
                      <span>编辑详情</span>
                    </button>
                  )}
                  {(provider.hasKey || custom) && (
                    <button
                      type="button"
                      className="st-ghost-btn danger"
                      disabled={busy}
                      aria-label={
                        custom
                          ? `删除自定义 Provider ${label}`
                          : `清除 ${label} 密钥`
                      }
                      onClick={() => setConfirmingRemove(true)}
                    >
                      <Trash2 size={12} />
                      <span>{custom ? "删除" : "清除密钥"}</span>
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function ModelSettingsTab({
  snapshot,
  nodeId,
  onChangeNodeId,
  initialProvider,
  focusEngineId,
  onFocusEngineHandled,
}: ModelSettingsTabProps) {
  const { bridge } = useMetisBridge();
  const providers = useMemo(
    () => snapshot.providersByNode[nodeId] ?? [],
    [snapshot.providersByNode, nodeId],
  );
  const readyModels = useMemo(
    () =>
      (snapshot.modelCatalogByNode[nodeId] ?? []).filter((m) => m.configured),
    [snapshot.modelCatalogByNode, nodeId],
  );
  const [expandedKey, setExpandedKey] = useState<string | null>(
    () => initialProvider ?? null,
  );
  const [selecting, setSelecting] = useState<string | null>(null);
  const [defaultError, setDefaultError] = useState<string | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [editingCustom, setEditingCustom] =
    useState<ConfigurableProviderInfo | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [moreQuery, setMoreQuery] = useState("");

  useEffect(() => {
    if (initialProvider) setExpandedKey(initialProvider);
  }, [initialProvider]);
  useEffect(() => {
    setDefaultError(null);
    setCustomOpen(false);
    setEditingCustom(null);
  }, [nodeId]);

  const configuredProviders = useMemo(
    () => providers.filter((p) => p.hasKey || isCustom(p)),
    [providers],
  );
  const fallbackCredentialRefs = useMemo(
    () =>
      [
        ...new Set(
          providers
            .filter((p) => p.hasKey && Boolean(p.apiKeyRef?.trim()))
            .map((p) => p.apiKeyRef!.trim()),
        ),
      ],
    [providers],
  );
  const { officialList, moreList } = useMemo(() => {
    const used = new Set<string>();
    const official: Array<{
      provider: ConfigurableProviderInfo;
      label: string;
    }> = [];
    for (const meta of OFFICIAL_META) {
      const found = providers.find(
        (p) => meta.keys.includes(p.provider.toLowerCase()) && !isCustom(p),
      );
      if (found) {
        used.add(found.provider);
        official.push({ provider: found, label: meta.label });
      }
    }
    const more = providers
      .filter((p) => !used.has(p.provider) && !isCustom(p))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
    return { officialList: official, moreList: more };
  }, [providers]);

  const filteredMore = useMemo(() => {
    const q = moreQuery.trim().toLowerCase();
    return q
      ? moreList.filter(
          (p) =>
            p.displayName.toLowerCase().includes(q) ||
            p.provider.toLowerCase().includes(q),
        )
      : moreList;
  }, [moreList, moreQuery]);

  const configuredDefault = snapshot.defaultModelByNode?.[nodeId] ?? null;
  const defaultModelSupported =
    snapshot.defaultModelSupportedByNode?.[nodeId] !== false;

  const handleSelectDefault = async (entry: ModelCatalogEntry) => {
    if (!defaultModelSupported || !bridge.setDefaultModel) return;
    const key = `${entry.provider}/${entry.id}`;
    const effort = defaultEffortFor(entry);
    setSelecting(key);
    setDefaultError(null);
    try {
      const ok = await bridge.setDefaultModel(nodeId, {
        provider: entry.provider,
        model: entry.id,
        ...(effort ? { effort } : {}),
      });
      if (!ok) {
        setDefaultError("保存全局默认模型失败，请稍后重试。");
      }
    } finally {
      setSelecting(null);
    }
  };

  const selectedHost = snapshot.hosts.find((h) => h.id === nodeId);
  const hostHydration = snapshot.hostHydrationByNode?.[nodeId];
  const modelsLoaded = !snapshot.isLiveMode
    ? true
    : snapshot.hostHydrationByNode === undefined
      ? true
      : Boolean(hostHydration?.modelsLoaded);
  const hostOnline = selectedHost
    ? selectedHost.status === "online"
    : !snapshot.isLiveMode;
  const isWaitingForModels =
    snapshot.isLiveMode &&
    (snapshot.bootStatus === "booting" ||
      isHostConnecting(selectedHost?.status) ||
      (hostOnline && !modelsLoaded));

  return (
    <>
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
      <FastModelSettingsCard
        key={nodeId}
        nodeId={nodeId}
        hostStatus={selectedHost?.status}
        hostName={selectedHost?.name}
        fallbackCredentialRefs={fallbackCredentialRefs}
      />
      <section className="st-section">
        <div className="st-section-head">
          <span className="st-section-title">当前默认模型与可用模型</span>
          <button
            type="button"
            className="btn-primary st-btn-sm"
            onClick={() => {
              setEditingCustom(null);
              setCustomOpen((v) => !v);
            }}
          >
            <Plus size={12} />
            <span>自定义 Provider</span>
          </button>
        </div>
        <div className="st-muted" style={{ marginBottom: 8 }}>
          仅在角色与会话均未显式指定模型时作为兜底使用；在对话中切换模型不会改动此项。
        </div>
        {!defaultModelSupported && (
          <div className="st-hint-banner" role="status">
            该宿主机版本暂不支持独立全局默认模型，请升级宿主机后再配置。
          </div>
        )}
        {defaultError && (
          <div className="st-inline-err" role="alert">
            {defaultError}
          </div>
        )}
        {(customOpen || editingCustom) && (
          <CustomProviderForm
            key={
              editingCustom
                ? `edit:${nodeId}:${editingCustom.provider}`
                : `new:${nodeId}`
            }
            nodeId={nodeId}
            initial={editingCustom}
            onSaved={() => {
              setCustomOpen(false);
              setEditingCustom(null);
            }}
            onCancel={() => {
              setCustomOpen(false);
              setEditingCustom(null);
            }}
          />
        )}
        {readyModels.length === 0 ? (
          isWaitingForModels ? (
            <div
              className="st-hint-banner"
              role="status"
              data-testid="models-loading-banner"
            >
              {selectedHost && isHostConnecting(selectedHost.status)
                ? `${selectedHost.name} ${formatHostStatusFull(selectedHost.status)}，就绪后将自动加载可用模型。`
                : "正在加载可用模型列表…"}
            </div>
          ) : !hostOnline && selectedHost ? (
            <div className="st-hint-banner" role="status">
              节点 {selectedHost.name} 当前
              {formatHostStatusFull(selectedHost.status)}
              ，重连后将自动同步可用模型。
            </div>
          ) : (
            <div className="st-hint-banner">
              尚未配置可用模型，请在下方填入任意一家 API Key 或添加自定义
              Provider。
            </div>
          )
        ) : (
          <>
            {defaultModelSupported && configuredDefault === null && (
              <div
                className="st-hint-banner"
                role="status"
                data-testid="default-model-unset-banner"
              >
                尚未指定全局默认模型，未配置角色模型时将自动回退至首个可用模型。
              </div>
            )}
            <div className="st-list">
              {readyModels.map((entry) => {
                const key = `${entry.provider}/${entry.id}`,
                  ctx = fmtCtx(entry.contextWindow);
                const isDef = Boolean(
                  configuredDefault &&
                    configuredDefault.provider.toLowerCase() ===
                      entry.provider.toLowerCase() &&
                    configuredDefault.model.toLowerCase() ===
                      entry.id.toLowerCase(),
                );
                return (
                  <div key={key} className="st-row st-model-row">
                    <div className="st-row-ctrl">
                      <span className="st-row-label">{entry.displayName}</span>
                      <span className="st-pill">{entry.providerName}</span>
                      {ctx && <span className="st-muted mono">{ctx}</span>}
                    </div>
                    <div className="st-row-ctrl">
                      {isDef ? (
                        <span className="st-pill online">当前默认</span>
                      ) : (
                        <button
                          type="button"
                          className="st-ghost-btn"
                          disabled={
                            selecting === key ||
                            !defaultModelSupported ||
                            !bridge.setDefaultModel
                          }
                          onClick={() => void handleSelectDefault(entry)}
                        >
                          {selecting === key ? "保存中…" : "设为默认"}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </section>
      {configuredProviders.length > 0 && (
        <section className="st-section">
          <div className="st-section-title">
            已配置 Provider ({configuredProviders.length})
          </div>
          <div className="st-provider-list">
            {configuredProviders.map((p) => (
              <ProviderCard
                key={`cfg:${nodeId}:${p.provider}`}
                nodeId={nodeId}
                provider={p}
                label={friendlyLabel(p)}
                expanded={expandedKey === `cfg:${p.provider}`}
                onToggle={() =>
                  setExpandedKey((cur) =>
                    cur === `cfg:${p.provider}` ? null : `cfg:${p.provider}`,
                  )
                }
                onEditCustom={
                  isCustom(p)
                    ? () => {
                        setEditingCustom(p);
                        setCustomOpen(true);
                      }
                    : undefined
                }
              />
            ))}
          </div>
        </section>
      )}
      <section className="st-section">
        <div className="st-section-title">快速接入官方 Provider</div>
        {officialList.length === 0 ? (
          <div className="st-muted">当前节点暂未上报内置 Provider。</div>
        ) : (
          <div className="st-provider-list">
            {officialList.map(({ provider, label }) => (
              <ProviderCard
                key={`${nodeId}:${provider.provider}`}
                nodeId={nodeId}
                provider={provider}
                label={label}
                expanded={expandedKey === provider.provider}
                onToggle={() =>
                  setExpandedKey((cur) =>
                    cur === provider.provider ? null : provider.provider,
                  )
                }
              />
            ))}
          </div>
        )}
        {moreList.length > 0 && (
          <div className="st-hidden-block">
            <button
              type="button"
              className="st-hidden-toggle"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
            >
              {moreOpen ? (
                <ChevronDown size={13} />
              ) : (
                <ChevronRight size={13} />
              )}
              <span>更多内置 Provider ({moreList.length})</span>
            </button>
            {moreOpen && (
              <div className="st-provider-list">
                <div className="model-search-box">
                  <Search
                    size={12}
                    style={{ color: "var(--metis-text-muted)", flexShrink: 0 }}
                  />
                  <input
                    type="text"
                    className="model-search-input"
                    value={moreQuery}
                    onChange={(e) => setMoreQuery(e.target.value)}
                    placeholder="筛选更多 Provider…"
                  />
                </div>
                {filteredMore.map((p) => (
                  <ProviderCard
                    key={`more:${nodeId}:${p.provider}`}
                    nodeId={nodeId}
                    provider={p}
                    label={p.displayName}
                    expanded={expandedKey === p.provider}
                    onToggle={() =>
                      setExpandedKey((cur) =>
                        cur === p.provider ? null : p.provider,
                      )
                    }
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </section>
      <ExternalEnginesSection
        nodeId={nodeId}
        onOpenGoogleApiKey={() => setExpandedKey("google")}
        focusEngineId={focusEngineId}
        onFocusEngineHandled={onFocusEngineHandled}
      />
    </>
  );
}
