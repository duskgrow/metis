import { useEffect, useState } from "react";
import { Check, Eye, EyeOff, Loader2, Radar, Trash2 } from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type {
  ConfigurableProviderInfo,
  CustomProviderWireApi,
} from "../bridge/types";
import { MetisSelect } from "./primitives/index";

export interface CustomProviderFormProps {
  nodeId: string;
  initial?: ConfigurableProviderInfo | null;
  onSaved: () => void;
  onCancel: () => void;
}

const API_OPTIONS: ReadonlyArray<{
  value: CustomProviderWireApi;
  label: string;
  sampleUrl: string;
}> = [
  {
    value: "openai-completions",
    label: "OpenAI 兼容",
    sampleUrl: "http://127.0.0.1:11434/v1",
  },
  {
    value: "anthropic-messages",
    label: "Anthropic 兼容",
    sampleUrl: "https://api.example.com/anthropic",
  },
  {
    value: "openai-responses",
    label: "OpenAI Responses",
    sampleUrl: "https://api.openai.com/v1",
  },
  {
    value: "google-generative-ai",
    label: "Google Gemini",
    sampleUrl: "https://generativelanguage.googleapis.com",
  },
];

function slugifyProvider(name: string): string {
  const ascii = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return ascii || `custom-${Date.now().toString(36)}`;
}

function parseModelIds(raw: string): string[] {
  return [
    ...new Set(
      raw
        .split(/[\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

export function CustomProviderForm({
  nodeId,
  initial,
  onSaved,
  onCancel,
}: CustomProviderFormProps) {
  const { bridge } = useMetisBridge();
  const [name, setName] = useState(initial?.displayName ?? "");
  const [api, setApi] = useState<CustomProviderWireApi>(
    initial?.api ?? "openai-completions",
  );
  const [baseURL, setBaseURL] = useState(
    initial?.baseURL ?? initial?.defaultBaseURL ?? "",
  );
  const [apiKey, setApiKey] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [modelsText, setModelsText] = useState(
    (initial?.models ?? []).map((m) => m.id).join(", "),
  );
  const [discovered, setDiscovered] = useState<
    readonly { id: string; name?: string }[]
  >([]);
  const [discovering, setDiscovering] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setConfirmingDelete(false);
  }, [nodeId, initial?.provider]);

  const selectedIds = new Set(parseModelIds(modelsText));
  const sampleUrl =
    API_OPTIONS.find((o) => o.value === api)?.sampleUrl ??
    "http://127.0.0.1:11434/v1";

  const toggleModelId = (id: string) => {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setModelsText([...next].join(", "));
  };

  const handleDiscover = async () => {
    const cleanUrl = baseURL.trim();
    if (!cleanUrl) {
      setError("请先填写 Base URL 再探测模型");
      return;
    }
    if (!bridge.discoverProviderModels) {
      setError("当前节点桥接暂不支持自动探测，请手动输入模型 ID。");
      return;
    }
    setDiscovering(true);
    setError(null);
    try {
      const res = await bridge.discoverProviderModels(nodeId, {
        settingsNs: initial?.settingsNs ?? "llm-pi-ai",
        provider:
          initial?.provider ??
          (name.trim() ? slugifyProvider(name) : undefined),
        baseURL: cleanUrl,
        api,
        apiKey: apiKey.trim() || undefined,
      });
      if (!res.ok) {
        setError(res.error ?? "探测模型失败");
        return;
      }
      setDiscovered(res.models);
      if (res.models.length === 0)
        setError("已连接端点，但未返回模型列表，可手动输入模型 ID。");
    } catch (e) {
      setError(e instanceof Error ? e.message : "探测模型失败");
    } finally {
      setDiscovering(false);
    }
  };

  const handleSave = async () => {
    const displayName = name.trim(),
      cleanUrl = baseURL.trim(),
      models = parseModelIds(modelsText);
    if (!displayName || !cleanUrl) {
      setError("请填写 Provider 名称与 Base URL");
      return;
    }
    if (models.length === 0) {
      setError("请至少填写或勾选一个模型 ID");
      return;
    }
    if (!bridge.saveCustomProvider) {
      setError("当前节点暂不支持保存自定义 Provider");
      return;
    }
    setConfirmingDelete(false);
    setBusy(true);
    setError(null);
    try {
      const routeId = initial?.provider ?? slugifyProvider(displayName);
      const res = await bridge.saveCustomProvider(nodeId, {
        routeId,
        displayName,
        api,
        baseURL: cleanUrl,
        apiKey: apiKey.trim() || undefined,
        models,
      });
      if (!res.ok) {
        setError(res.error ?? "保存自定义 Provider 失败");
        return;
      }
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存自定义 Provider 失败");
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!initial || !bridge.deleteCustomProvider) return;
    setBusy(true);
    setError(null);
    try {
      const res = await bridge.deleteCustomProvider(
        nodeId,
        initial.provider,
        initial.apiKeyRef,
      );
      if (!res.ok) {
        setError(res.error ?? "删除自定义 Provider 失败");
        return;
      }
      onSaved();
    } finally {
      setConfirmingDelete(false);
      setBusy(false);
    }
  };

  return (
    <div className="st-custom-card" data-testid="custom-provider-form">
      <div className="st-section-head">
        <span className="st-row-label">
          {initial
            ? `编辑自定义 Provider · ${initial.displayName}`
            : "添加自定义 Provider"}
        </span>
        <span className="st-muted">
          支持 Ollama、OneAPI、OpenRouter、vLLM 等
        </span>
      </div>
      <div className="st-field-grid">
        <label className="st-field-label" htmlFor="cp-name">
          Provider 名称
        </label>
        <input
          id="cp-name"
          type="text"
          className="st-input st-field-grow"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="如 Ollama / 公司网关"
        />
        <label className="st-field-label" htmlFor="cp-api">
          接口协议
        </label>
        <MetisSelect
          id="cp-api"
          className="st-select st-field-grow"
          aria-label="接口协议"
          size="sm"
          value={api}
          options={API_OPTIONS.map((opt) => ({
            value: opt.value,
            label: opt.label,
          }))}
          onChange={(nextApi) => setApi(nextApi)}
        />
        <label className="st-field-label" htmlFor="cp-url">
          Base URL
        </label>
        <input
          id="cp-url"
          type="text"
          className="st-input st-field-grow mono"
          value={baseURL}
          onChange={(e) => setBaseURL(e.target.value)}
          placeholder={sampleUrl}
        />
        <label className="st-field-label" htmlFor="cp-key">
          API Key
        </label>
        <div className="st-secret-wrap st-field-grow">
          <input
            id="cp-key"
            type={revealed ? "text" : "password"}
            className="st-input mono"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            autoComplete="off"
            placeholder={
              initial?.hasKey ? "已保存（留空保持不变）" : "本地模型可留空"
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
        <label className="st-field-label" htmlFor="cp-models">
          模型 ID
        </label>
        <div className="st-inline-form st-field-grow">
          <input
            id="cp-models"
            type="text"
            className="st-input st-input-grow mono"
            value={modelsText}
            onChange={(e) => setModelsText(e.target.value)}
            placeholder="多个用逗号分隔，如 qwen2.5-coder:32b, llama3.3"
          />
          <button
            type="button"
            className="btn-secondary st-btn-sm"
            disabled={discovering || !baseURL.trim()}
            onClick={() => void handleDiscover()}
          >
            {discovering ? (
              <Loader2 size={12} className="spin-icon" />
            ) : (
              <Radar size={12} />
            )}
            <span>{discovering ? "探测中…" : "探测模型"}</span>
          </button>
        </div>
      </div>
      {discovered.length > 0 && (
        <div className="st-discovered-box">
          <div className="st-muted">
            探测到 {discovered.length} 个模型（点击勾选）：
          </div>
          <div className="st-model-chips">
            {discovered.slice(0, 40).map((m) => {
              const checked = selectedIds.has(m.id);
              return (
                <button
                  key={m.id}
                  type="button"
                  className={`st-model-chip mono ${checked ? "active" : ""}`}
                  onClick={() => toggleModelId(m.id)}
                >
                  {checked && <Check size={11} />}
                  <span>{m.name ?? m.id}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
      {error && <div className="st-error">{error}</div>}
      <div className="st-provider-actions">
        <div className="st-row-ctrl">
          {initial &&
            (confirmingDelete ? (
              <>
                <button
                  type="button"
                  className="btn-danger st-btn-sm"
                  disabled={busy}
                  aria-label={`确认删除自定义 Provider ${initial.displayName}`}
                  onClick={() => void handleDelete()}
                >
                  <span>{busy ? "删除中…" : "确认删除"}</span>
                </button>
                <button
                  type="button"
                  className="st-ghost-btn"
                  disabled={busy}
                  aria-label={`取消删除自定义 Provider ${initial.displayName}`}
                  onClick={() => setConfirmingDelete(false)}
                >
                  取消
                </button>
              </>
            ) : (
              <button
                type="button"
                className="st-ghost-btn danger"
                disabled={busy}
                aria-label={`删除自定义 Provider ${initial.displayName}`}
                onClick={() => setConfirmingDelete(true)}
              >
                <Trash2 size={12} />
                <span>删除 Provider</span>
              </button>
            ))}
        </div>
        <div className="st-row-ctrl">
          <button
            type="button"
            className="btn-secondary st-btn-sm"
            disabled={busy}
            onClick={() => {
              setConfirmingDelete(false);
              onCancel();
            }}
          >
            取消
          </button>
          <button
            type="button"
            className="btn-primary st-btn-sm"
            disabled={busy}
            onClick={() => void handleSave()}
          >
            <span>{busy ? "保存中…" : "保存 Provider"}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
