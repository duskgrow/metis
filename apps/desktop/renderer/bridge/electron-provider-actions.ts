import { validateApiKeyValue } from "./dsh-model-normalizers";
import { hydrateNodeModelsAndSettings } from "./electron-hydrate";
import {
  safeInvoke,
  type ElectronDesktopApi,
  type ElectronIpcResult,
} from "./electron-ipc-types";
import { formatUserError } from "./error-messages";
import { getAttachedScopedErrorStore } from "./scoped-error-store";
import {
  convertExternalEngineToProviderQuota,
  removeNodeQuota,
  replaceNodeQuotas,
  setNodeQuotaRefreshing,
  upsertEngineAuthStatusInState,
  upsertExternalEngineInState,
  upsertNodeQuotaSnapshot,
} from "./quota-store";
import type {
  DesktopSnapshot,
  ExternalEngineInfo,
  ExternalQuotaSnapshot,
  FastModelConfigDto,
  HostEngineMcpBudgetState,
  HostMcpCatalogResponse,
  HostQuotasResponse,
  ProviderQuotaSnapshot,
  RemoteDirectoryListing,
  RendererBridge,
} from "./types";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

export interface ElectronProviderActionDeps {
  readonly api: ElectronDesktopApi;
  readonly state: DesktopSnapshot;
  readonly emit: () => void;
  readonly recordError: (
    res: ElectronIpcResult | undefined,
    fallback: string,
  ) => void;
}

export type ElectronFastModelActions = Required<
  Pick<
    RendererBridge,
    "getFastModelConfig" | "saveFastModelConfig" | "suggestFastSlots"
  >
>;

export type ElectronProviderActions = Pick<
  RendererBridge,
  | "saveProviderConfig"
  | "saveCustomProvider"
  | "deleteCustomProvider"
  | "discoverProviderModels"
  | "browseRemoteDirectory"
  | "pickDirectory"
  | "pickFile"
  | "getMcpCatalog"
  | "setEngineMcpDefaults"
  | "listExternalEngines"
  | "connectExternalEngine"
  | "disconnectExternalEngine"
  | "saveCustomExternalEngine"
  | "deleteCustomExternalEngine"
  | "getEngineAuthStatus"
  | "authenticateEngine"
  | "logoutEngine"
  | "pollAuthTerminal"
  | "writeAuthTerminal"
  | "cancelAuthTerminal"
  | "refreshExternalQuota"
  | "refreshQuota"
  | "getFastModelConfig"
  | "saveFastModelConfig"
  | "suggestFastSlots"
>;

function normalizeDiscoveredModels(
  raw: unknown,
): { id: string; name?: string }[] {
  const list = Array.isArray(raw)
    ? raw
    : isRec(raw) && Array.isArray(raw.models)
      ? raw.models
      : [];
  const out: { id: string; name?: string }[] = [];
  for (const item of list) {
    if (typeof item === "string" && item.trim()) {
      out.push({ id: item.trim() });
    } else if (isRec(item)) {
      const id = str(item.id);
      if (id)
        out.push({ id, ...(str(item.name) ? { name: str(item.name) } : {}) });
    }
  }
  return out;
}

function normalizeRemoteListing(
  raw: unknown,
): RemoteDirectoryListing | undefined {
  if (!isRec(raw)) return undefined;
  const path = str(raw.path) ?? "";
  const home = str(raw.home) ?? path;
  const rawCrumbs = Array.isArray(raw.crumbs) ? raw.crumbs : [];
  const crumbs = rawCrumbs
    .filter(
      (c): c is Rec =>
        isRec(c) && typeof c.name === "string" && typeof c.path === "string",
    )
    .map((c) => ({ name: c.name as string, path: c.path as string }));
  const rawEntries = Array.isArray(raw.entries) ? raw.entries : [];
  const entries = rawEntries
    .filter(
      (e): e is Rec =>
        isRec(e) && typeof e.name === "string" && typeof e.path === "string",
    )
    .map((e) => ({
      name: e.name as string,
      path: e.path as string,
      hidden: e.hidden === true,
    }));
  return { path, home, crumbs, entries, truncated: raw.truncated === true };
}

function isFastModelUnsupportedError(
  code?: string,
  rawError?: string,
): boolean {
  const combined = `${code ?? ""} ${rawError ?? ""}`;
  return (
    code === "UNSUPPORTED_OPERATION" ||
    code === "ROUTE_NOT_FOUND" ||
    code === "HTTP_503" ||
    code === "ERR_FAST_MODEL_UNAVAILABLE" ||
    /\b(?:503|NOT_IMPLEMENTED|UNSUPPORTED_OPERATION|FAST_MODEL_UNSUPPORTED)\b|暂不支持/i.test(
      combined,
    )
  );
}

function formatFastModelError(
  code?: string,
  rawError?: string,
  fallback = "操作失败，请稍后重试。",
): string {
  const text = rawError?.trim() ?? "";
  if (
    code === "ERR_PLAINTEXT_SECRET_FORBIDDEN" ||
    /ERR_PLAINTEXT_SECRET_FORBIDDEN|plaintext\s+secret|store\s+only\s+apiKeyEnvVar|must\s+not\s+embed\s+credentials/i.test(
      text,
    )
  ) {
    return "不允许提交明文 API Key 或令牌，请改用环境变量名（如 OPENAI_API_KEY）或已配置凭证引用。";
  }
  if (
    code === "ERR_FAST_MODEL_SSRF_BLOCKED" ||
    /ERR_FAST_MODEL_SSRF_BLOCKED/i.test(text)
  ) {
    return "端点地址被安全策略拦截，如需访问本机或局域网 HTTP 推理端点，请勾选显式允许开关。";
  }
  if (
    code === "ERR_FAST_MODEL_CREDENTIAL_MISSING" ||
    /ERR_FAST_MODEL_CREDENTIAL_MISSING/i.test(text)
  ) {
    return "未能解析所选环境变量或凭证引用，请确认目标节点已配置对应凭据。";
  }
  if (
    code === "ERR_FAST_MODEL_INVALID_CONFIG" ||
    /ERR_FAST_MODEL_INVALID_CONFIG/i.test(text)
  ) {
    if (/apiKeyEnvVar/i.test(text)) {
      return "环境变量名格式无效，请输入合法的环境变量名（如 OPENAI_API_KEY）。";
    }
    if (/credentialRef/i.test(text)) {
      return "凭证引用标识无效，请从已配置凭证中选择或输入合法标识。";
    }
    if (/baseUrl/i.test(text)) {
      return "端点地址无效，请输入合法的 http:// 或 https:// 地址（不含查询参数或片段）。";
    }
    if (/timeoutMs/i.test(text)) {
      return "超时时间需为 100 至 120000 之间的整数毫秒。";
    }
    return text || "快捷模型配置参数无效，请检查后重试。";
  }
  if (isFastModelUnsupportedError(code, text)) {
    return "当前节点暂不支持快捷模型配置，升级或启用宿主服务后即可使用。";
  }
  return text ? formatUserError(text) : fallback;
}

function defaultFastModelConfig(): FastModelConfigDto {
  return {
    schemaVersion: 1,
    decision: { tier: "off" },
    ask: { tier: "engine_reuse" },
  };
}

export function createElectronFastModelActions(
  deps: Pick<ElectronProviderActionDeps, "api">,
): ElectronFastModelActions {
  const { api } = deps;
  return {
    async getFastModelConfig(nodeId) {
      if (!api.runtime?.getFastModel) {
        return {
          ok: true,
          config: defaultFastModelConfig(),
          supported: false,
        };
      }
      const res = await safeInvoke(() =>
        api.runtime?.getFastModel?.({ nodeId }),
      );
      if (!res?.ok || !res.data) {
        const unsupported = isFastModelUnsupportedError(res?.code, res?.error);
        return {
          ok: false,
          ...(unsupported ? { supported: false } : {}),
          ...(res?.code ? { code: res.code } : {}),
          error: formatFastModelError(
            res?.code,
            res?.error,
            "读取快捷模型配置失败",
          ),
        };
      }
      return {
        ok: true,
        config: res.data.config,
        ...(res.data.status ? { status: res.data.status } : {}),
        ...(res.data.availableCredentialRefs
          ? { availableCredentialRefs: res.data.availableCredentialRefs }
          : {}),
        supported: res.data.supported !== false,
      };
    },
    async saveFastModelConfig(nodeId, patch) {
      if (!api.runtime?.saveFastModel) {
        return {
          ok: false,
          supported: false,
          code: "UNSUPPORTED_OPERATION",
          error: "当前宿主暂不支持保存快捷模型配置",
        };
      }
      const res = await safeInvoke(() =>
        api.runtime?.saveFastModel?.({
          nodeId,
          ...patch,
          config: patch,
        }),
      );
      if (!res?.ok || !res.data) {
        const unsupported = isFastModelUnsupportedError(res?.code, res?.error);
        return {
          ok: false,
          ...(unsupported ? { supported: false } : {}),
          ...(res?.code ? { code: res.code } : {}),
          error: formatFastModelError(
            res?.code,
            res?.error,
            "保存快捷模型配置失败",
          ),
        };
      }
      return {
        ok: true,
        config: res.data.config,
        ...(res.data.status ? { status: res.data.status } : {}),
        ...(res.data.availableCredentialRefs
          ? { availableCredentialRefs: res.data.availableCredentialRefs }
          : {}),
        supported: true,
      };
    },
    async suggestFastSlots(nodeId, req) {
      if (!api.runtime?.suggestFastSlots) {
        return {
          ok: true,
          supported: false,
          data: {
            ok: true,
            enabled: false,
            degraded: true,
            reason: "UNSUPPORTED_OPERATION",
            suggestion: null,
          },
        };
      }
      const res = await safeInvoke(() =>
        api.runtime?.suggestFastSlots?.({
          nodeId,
          ...req,
        }),
      );
      if (!res?.ok || !res.data) {
        const unsupported = isFastModelUnsupportedError(res?.code, res?.error);
        return {
          ok: false,
          ...(unsupported ? { supported: false } : {}),
          ...(res?.code ? { code: res.code } : {}),
          error: formatFastModelError(
            res?.code,
            res?.error,
            "获取快捷模型建议失败",
          ),
        };
      }
      return {
        ok: true,
        supported: true,
        data: res.data,
      };
    },
  };
}

export function createElectronProviderActions(
  deps: ElectronProviderActionDeps,
): ElectronProviderActions {
  const { api, state, emit, recordError } = deps;
  const fastModelActions = createElectronFastModelActions({ api });

  const normalizeDriverId = (engineId: string): string =>
    engineId.replace(/^acp:/u, "").trim();

  const findEngineAuthState = (
    nodeId: string,
    engineId: string,
  ): string | undefined => {
    const driverId = normalizeDriverId(engineId);
    const engine = (state.externalEnginesByNode?.[nodeId] ?? []).find(
      (item) => item.id === driverId || `acp:${item.id}` === engineId,
    );
    return engine?.authStatus?.state;
  };

  const actions: ElectronProviderActions = {
    ...fastModelActions,
    async saveProviderConfig(nodeId, input) {
      const ops: Array<{
        op: "set" | "unset";
        path: string[];
        value?: unknown;
      }> = [];
      if (input.unsetApiKey && input.apiKeyRef) {
        const r = await safeInvoke(() =>
          api.credentials?.unset({ nodeId, ref: input.apiKeyRef! }),
        );
        if (!r?.ok) {
          recordError(r, "清除 API Key 失败");
          return { ok: false, error: formatUserError(r?.error) };
        }
      } else if (input.apiKey && input.apiKeyRef) {
        const checked = validateApiKeyValue(input.apiKey);
        if (!checked.ok) return { ok: false, error: checked.error };
        const r = await safeInvoke(() =>
          api.credentials?.set({
            nodeId,
            ref: input.apiKeyRef!,
            value: checked.value,
          }),
        );
        if (!r?.ok) {
          recordError(r, "保存 API Key 失败");
          return { ok: false, error: formatUserError(r?.error) };
        }
        if (input.settingsPath.length > 0) {
          ops.push({
            op: "set",
            path: [...input.settingsPath, "apiKeyEnv"],
            value: input.apiKeyRef,
          });
        }
      }
      if (input.baseURL !== undefined) {
        const trimmed = input.baseURL.trim();
        ops.push(
          trimmed
            ? {
                op: "set",
                path: [...input.settingsPath, "baseURL"],
                value: trimmed,
              }
            : { op: "unset", path: [...input.settingsPath, "baseURL"] },
        );
      }
      if (input.customModelId?.trim()) {
        const customId = input.customModelId.trim();
        const existing =
          (state.providersByNode[nodeId] ?? []).find(
            (p) =>
              p.settingsNs === input.settingsNs &&
              p.settingsPath.join("/") === input.settingsPath.join("/"),
          )?.models ?? [];
        const nextModels = existing.some((m) => m.id === customId)
          ? existing
          : [...existing, { id: customId }];
        ops.push({
          op: "set",
          path: [...input.settingsPath, "models"],
          value: nextModels,
        });
      }
      if (ops.length > 0) {
        const r = await safeInvoke(() =>
          api.settings?.mutate({ nodeId, namespace: input.settingsNs, ops }),
        );
        if (!r?.ok) {
          recordError(r, "更新模型提供商配置失败");
          return { ok: false, error: formatUserError(r?.error) };
        }
      }
      await hydrateNodeModelsAndSettings(api, state, nodeId);
      const ready = (state.modelCatalogByNode[nodeId] ?? []).filter(
        (m) => m.configured,
      );
      const matched = (state.providersByNode[nodeId] ?? []).find(
        (p) =>
          p.settingsNs === input.settingsNs &&
          p.settingsPath.join("/") === input.settingsPath.join("/"),
      );
      if (ready.length > 0) {
        const store = getAttachedScopedErrorStore(state);
        if (store) {
          store.clearActionErrors(state.activeSessionId ?? undefined);
        }
        state.lastError = null;
        const active = state.sessions.find(
          (s) => s.id === state.activeSessionId && s.hostId === nodeId,
        );
        const pick =
          (matched
            ? ready.find((m) => m.provider === matched.provider)
            : undefined) ?? ready[0];
        if (
          pick &&
          (!state.activeProvider ||
            !ready.some((m) => m.provider === state.activeProvider))
        ) {
          state.activeProvider = pick.provider;
        }
        if (
          active &&
          pick &&
          (!active.model ||
            !ready.some(
              (m) =>
                m.id === active.model &&
                (!active.provider || m.provider === active.provider),
            ))
        ) {
          const sel = await safeInvoke(() =>
            api.models?.select({
              nodeId,
              sessionId: active.id,
              provider: pick.provider,
              model: pick.id,
            }),
          );
          if (sel?.ok) {
            active.provider = pick.provider;
            active.model = pick.id;
          }
        }
        if (
          state.draftSession &&
          state.draftSession.hostId === nodeId &&
          pick &&
          (!state.draftSession.model ||
            (!ready.some(
              (m) =>
                m.id === state.draftSession?.model &&
                (!state.draftSession?.provider ||
                  m.provider === state.draftSession.provider),
            ) &&
              !(
                state.draftSession.provider &&
                ready.some((m) => m.provider === state.draftSession?.provider)
              )))
        ) {
          const modelChanged =
            state.draftSession.provider !== pick.provider ||
            state.draftSession.model !== pick.id;
          state.draftSession.provider = pick.provider;
          state.draftSession.model = pick.id;
          if (modelChanged) {
            state.draftSession.effort = undefined;
          }
        }
      }
      emit();
      if (matched?.error)
        return { ok: false, error: formatUserError(matched.error) };
      return { ok: true };
    },
    async saveCustomProvider(nodeId, input) {
      const raw = input as {
        routeId?: string;
        provider?: string;
        id?: string;
        displayName?: string;
        name?: string;
      };
      const routeId = (raw.routeId ?? raw.provider ?? raw.id ?? "").trim();
      const baseURL = input.baseURL.trim();
      const displayName = (raw.displayName ?? raw.name ?? "").trim() || routeId;
      if (!routeId || !baseURL)
        return { ok: false, error: "请填写完整的 Route ID 和 Base URL。" };
      const rawKey = input.apiKey?.trim();
      let apiKey: string | undefined;
      if (rawKey) {
        const checked = validateApiKeyValue(rawKey);
        if (!checked.ok) return { ok: false, error: checked.error };
        apiKey = checked.value;
      }
      const apiKeyEnv = `CUSTOM_${routeId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`;
      if (apiKey) {
        const credRes = await safeInvoke(() =>
          api.credentials?.set({ nodeId, ref: apiKeyEnv, value: apiKey }),
        );
        if (!credRes?.ok) {
          recordError(credRes, "保存 API Key 失败");
          return { ok: false, error: formatUserError(credRes?.error) };
        }
      }
      const models = input.models
        .map((id) => id.trim())
        .filter(Boolean)
        .map((id) => ({ id }));
      const value = {
        displayName,
        api: input.api,
        baseURL,
        ...(apiKey ? { apiKeyEnv } : {}),
        models,
      };
      const res = await safeInvoke(() =>
        api.settings?.mutate({
          nodeId,
          namespace: "llm-pi-ai",
          ops: [{ op: "set", path: ["providers", routeId], value }],
        }),
      );
      if (!res?.ok) {
        recordError(res, "保存自定义提供商失败");
        return { ok: false, error: formatUserError(res?.error) };
      }
      await hydrateNodeModelsAndSettings(api, state, nodeId);
      emit();
      return { ok: true };
    },
    async deleteCustomProvider(nodeId, routeId, apiKeyRef) {
      const id = routeId.trim();
      if (!id) return { ok: false, error: "缺少自定义提供商标识。" };
      const res = await safeInvoke(() =>
        api.settings?.mutate({
          nodeId,
          namespace: "llm-pi-ai",
          ops: [{ op: "unset", path: ["providers", id] }],
        }),
      );
      if (!res?.ok) {
        recordError(res, "删除自定义提供商失败");
        return { ok: false, error: formatUserError(res?.error) };
      }
      if (apiKeyRef?.trim()) {
        await safeInvoke(() =>
          api.credentials?.unset({ nodeId, ref: apiKeyRef.trim() }),
        );
      }
      await hydrateNodeModelsAndSettings(api, state, nodeId);
      emit();
      return { ok: true };
    },
    async discoverProviderModels(nodeId, input) {
      const settingsNs = input.settingsNs?.trim() || "llm-pi-ai";
      const res = await safeInvoke(() =>
        api.models?.discover({ nodeId, ...input, settingsNs }),
      );
      if (!res?.ok)
        return { ok: false, models: [], error: formatUserError(res?.error) };
      return { ok: true, models: normalizeDiscoveredModels(res.data) };
    },
    async browseRemoteDirectory(nodeId, path) {
      if (!api.workspaces?.browseDir) {
        return {
          ok: false,
          error: "当前宿主暂不支持远程目录浏览，请手动输入路径。",
        };
      }
      const res = await safeInvoke(() =>
        api.workspaces?.browseDir?.({ nodeId, ...(path ? { path } : {}) }),
      );
      if (!res?.ok) return { ok: false, error: formatUserError(res?.error) };
      const listing = normalizeRemoteListing(res.data);
      if (!listing) return { ok: false, error: "无法解析远程目录列表。" };
      return { ok: true, listing, ...listing };
    },
    async pickDirectory(nodeId, opts) {
      if (!api.workspaces?.pickDir) {
        return {
          ok: false,
          code: "UNSUPPORTED",
          error: "当前宿主暂不支持本地目录选择",
        };
      }
      const res = await safeInvoke(() =>
        api.workspaces?.pickDir({
          nodeId,
          ...(opts?.defaultPath ? { defaultPath: opts.defaultPath } : {}),
          ...(opts?.title ? { title: opts.title } : {}),
        }),
      );
      if (!res?.ok) {
        return {
          ok: false,
          code: res?.code,
          error: formatUserError(res?.error),
        };
      }
      const rec = isRec(res.data) ? res.data : null;
      const selectedPath =
        typeof res.data === "string"
          ? res.data.trim() || null
          : typeof rec?.path === "string"
            ? rec.path.trim() || null
            : null;
      return { ok: true, path: selectedPath };
    },
    async pickFile(nodeId, opts) {
      if (!api.workspaces?.pickFile) {
        return {
          ok: false,
          code: "UNSUPPORTED",
          error: "当前宿主暂不支持系统文件选择",
        };
      }
      const res = await safeInvoke(() =>
        api.workspaces?.pickFile?.({
          nodeId,
          ...(opts?.defaultPath ? { defaultPath: opts.defaultPath } : {}),
          ...(opts?.title ? { title: opts.title } : {}),
        }),
      );
      if (!res?.ok) {
        return {
          ok: false,
          code: res?.code,
          error: formatUserError(res?.code || res?.error),
        };
      }
      const selectedPath =
        typeof res.data?.path === "string"
          ? res.data.path.trim() || null
          : null;
      return { ok: true, path: selectedPath };
    },
    async getMcpCatalog(nodeId) {
      if (!api.runtime?.mcpCatalog) {
        const empty: HostMcpCatalogResponse = { servers: [], engines: {} };
        return { ok: true, catalog: empty };
      }
      const res = await safeInvoke(() =>
        api.runtime?.mcpCatalog?.({ nodeId }),
      );
      if (!res?.ok || !res.data) {
        return { ok: false, error: formatUserError(res?.error) };
      }
      const catalog = res.data;
      if (!state.mcpCatalogByNode) state.mcpCatalogByNode = {};
      state.mcpCatalogByNode[nodeId] = catalog;
      const enginesList = state.externalEnginesByNode?.[nodeId];
      if (enginesList && enginesList.length > 0) {
        let changed = false;
        const nextEngines = enginesList.map((engine) => {
          const budget =
            catalog.engines[`acp:${engine.id}`] ?? catalog.engines[engine.id];
          if (!budget) return engine;
          const nextMax =
            budget.maxMcpSchemaBytes !== undefined
              ? budget.maxMcpSchemaBytes
              : engine.maxMcpSchemaBytes;
          const nextDefaults = [...budget.defaultServerNames];
          if (
            engine.maxMcpSchemaBytes === nextMax &&
            JSON.stringify(engine.defaultMcpServerNames ?? []) ===
              JSON.stringify(nextDefaults)
          ) {
            return engine;
          }
          changed = true;
          return {
            ...engine,
            ...(nextMax !== undefined ? { maxMcpSchemaBytes: nextMax } : {}),
            defaultMcpServerNames: nextDefaults,
          };
        });
        if (changed) {
          state.externalEnginesByNode[nodeId] = nextEngines;
        }
      }
      emit();
      return { ok: true, catalog };
    },
    async setEngineMcpDefaults(nodeId, engineId, serverNames) {
      if (!api.runtime?.setEngineMcpDefaults) {
        return {
          ok: false,
          error: "当前宿主暂不支持引擎默认 MCP 配置",
        };
      }
      const trimmedId = engineId.trim();
      if (!trimmedId) {
        return { ok: false, error: "缺少引擎标识" };
      }
      const wireEngineId =
        trimmedId.includes(":") || trimmedId.toLowerCase() === "dsh"
          ? trimmedId
          : `acp:${trimmedId}`;
      const res = await safeInvoke(() =>
        api.runtime?.setEngineMcpDefaults?.({
          nodeId,
          engineId: wireEngineId,
          serverNames,
        }),
      );
      if (!res?.ok || !res.data) {
        return { ok: false, error: formatUserError(res?.error) };
      }
      const data = res.data;
      if (!data.ok) {
        return {
          ok: false,
          response: data,
          error: data.message ?? "保存默认 MCP 配置失败",
        };
      }
      const savedNames = [...data.serverNames];
      const driverId = normalizeDriverId(data.engineId || wireEngineId);
      const canonicalKey = driverId ? `acp:${driverId}` : wireEngineId;
      if (!state.mcpCatalogByNode) state.mcpCatalogByNode = {};
      const prevCatalog = state.mcpCatalogByNode[nodeId] ?? {
        servers: [],
        engines: {},
      };
      const prevEngineBudget =
        prevCatalog.engines[canonicalKey] ??
        prevCatalog.engines[driverId] ??
        prevCatalog.engines[data.engineId];
      const nextMax =
        data.maxMcpSchemaBytes !== undefined
          ? data.maxMcpSchemaBytes
          : prevEngineBudget?.maxMcpSchemaBytes;
      const nextBudgetState: HostEngineMcpBudgetState = {
        ...(nextMax !== undefined ? { maxMcpSchemaBytes: nextMax } : {}),
        defaultServerNames: savedNames,
      };
      const nextEnginesMap: Record<string, HostEngineMcpBudgetState> = {
        ...prevCatalog.engines,
        [canonicalKey]: nextBudgetState,
      };
      if (data.engineId && data.engineId !== canonicalKey) {
        nextEnginesMap[data.engineId] = nextBudgetState;
      }
      state.mcpCatalogByNode[nodeId] = {
        servers: prevCatalog.servers,
        engines: nextEnginesMap,
      };

      const enginesList = state.externalEnginesByNode?.[nodeId];
      if (enginesList && enginesList.length > 0 && driverId) {
        const idx = enginesList.findIndex(
          (item) => item.id === driverId || `acp:${item.id}` === canonicalKey,
        );
        if (idx >= 0) {
          const prev = enginesList[idx]!;
          const copy = [...enginesList];
          copy[idx] = {
            ...prev,
            ...(nextMax !== undefined ? { maxMcpSchemaBytes: nextMax } : {}),
            defaultMcpServerNames: savedNames,
          };
          state.externalEnginesByNode[nodeId] = copy;
        }
      }
      emit();
      return { ok: true, response: data };
    },
    async listExternalEngines(nodeId, opts) {
      if (!api.acp?.enginesList)
        return {
          ok: false,
          engines: [],
          hasEnabled: false,
          error: "当前宿主暂不支持外部智能体引擎。",
        };
      const res = await safeInvoke(() =>
        api.acp?.enginesList({ nodeId, probe: opts?.probe === true }),
      );
      if (!res?.ok)
        return {
          ok: false,
          engines: [],
          hasEnabled: false,
          error: formatUserError(res?.error),
        };
      const data = isRec(res.data) ? res.data : {};
      const engines = Array.isArray(data.engines)
        ? (data.engines as ExternalEngineInfo[])
        : [];
      if (!state.externalEnginesByNode) state.externalEnginesByNode = {};
      state.externalEnginesByNode[nodeId] = engines;
      for (const engine of engines) {
        const snap = convertExternalEngineToProviderQuota(engine);
        if (snap) {
          upsertNodeQuotaSnapshot(state, nodeId, snap, { onlyIfNewer: true });
        }
      }
      emit();
      return { ok: true, engines, hasEnabled: data.hasEnabled === true };
    },
    async connectExternalEngine(nodeId, driverId, commandOverride) {
      if (!api.acp?.engineConnect)
        return { ok: false, error: "当前宿主暂不支持外部智能体引擎。" };
      const res = await safeInvoke(() =>
        api.acp?.engineConnect({ nodeId, driverId, commandOverride }),
      );
      if (!res?.ok) return { ok: false, error: formatUserError(res?.error) };
      const data = isRec(res.data) ? res.data : {};
      const engine = data.engine as ExternalEngineInfo | undefined;
      await hydrateNodeModelsAndSettings(api, state, nodeId);
      if (engine) {
        upsertExternalEngineInState(state, nodeId, engine);
        const snap = convertExternalEngineToProviderQuota(engine);
        if (snap) {
          upsertNodeQuotaSnapshot(state, nodeId, snap, { onlyIfNewer: true });
        }
      }
      emit();
      return {
        ok: true,
        engine,
      };
    },
    async disconnectExternalEngine(nodeId, driverId) {
      if (!api.acp?.engineDisconnect)
        return { ok: false, error: "当前宿主暂不支持外部智能体引擎。" };
      const res = await safeInvoke(() =>
        api.acp?.engineDisconnect({ nodeId, driverId }),
      );
      if (!res?.ok) return { ok: false, error: formatUserError(res?.error) };
      removeNodeQuota(state, nodeId, `acp:${driverId}`);
      await hydrateNodeModelsAndSettings(api, state, nodeId);
      emit();
      return { ok: true };
    },
    async saveCustomExternalEngine(nodeId, input) {
      if (!api.acp?.engineCustom)
        return { ok: false, error: "当前宿主暂不支持外部智能体引擎。" };
      const res = await safeInvoke(() =>
        api.acp?.engineCustom({ nodeId, action: "save", ...input }),
      );
      if (!res?.ok) return { ok: false, error: formatUserError(res?.error) };
      const data = isRec(res.data) ? res.data : {};
      const engine = data.engine as ExternalEngineInfo | undefined;
      if (engine) {
        upsertExternalEngineInState(state, nodeId, engine);
      }
      await hydrateNodeModelsAndSettings(api, state, nodeId);
      emit();
      return {
        ok: true,
        engine,
      };
    },
    async deleteCustomExternalEngine(nodeId, driverId) {
      if (!api.acp?.engineCustom)
        return { ok: false, error: "当前宿主暂不支持外部智能体引擎。" };
      const res = await safeInvoke(() =>
        api.acp?.engineCustom({ nodeId, action: "delete", driverId }),
      );
      if (!res?.ok) return { ok: false, error: formatUserError(res?.error) };
      removeNodeQuota(state, nodeId, `acp:${driverId}`);
      await hydrateNodeModelsAndSettings(api, state, nodeId);
      emit();
      return { ok: true };
    },
    async getEngineAuthStatus(nodeId, engineId, refresh) {
      if (!api.runtime?.engineAuthStatus) {
        return {
          ok: true,
          supported: false,
          status: {
            engineId,
            supported: false,
            state: "unknown",
            accounts: [],
            authMethods: [],
            checkedAtMs: Date.now(),
          },
        };
      }
      const res = await safeInvoke(() =>
        api.runtime?.engineAuthStatus?.({
          nodeId,
          engineId,
          ...(refresh ? { refresh: true } : {}),
        }),
      );
      if (!res?.ok) {
        return {
          ok: false,
          code: res?.code,
          error: formatUserError(res?.error),
        };
      }
      const status = res.data?.status;
      if (status) {
        const prevAuthState = findEngineAuthState(nodeId, engineId);
        if (upsertEngineAuthStatusInState(state, nodeId, engineId, status)) {
          emit();
        }
        if (
          status.state === "authenticated" &&
          prevAuthState !== "authenticated"
        ) {
          const driverId = normalizeDriverId(engineId);
          if (driverId) {
            void actions.refreshQuota(nodeId, `acp:${driverId}`, "auto");
            void actions.listExternalEngines?.(nodeId, { probe: false });
          }
        }
      }
      return {
        ok: true,
        supported: status?.supported ?? false,
        ...(status ? { status } : {}),
      };
    },
    async authenticateEngine(nodeId, engineId, methodId) {
      if (!api.runtime?.engineAuthenticate) {
        return {
          ok: true,
          response: {
            ok: false,
            supported: false,
            mode: "agent",
            message: "当前宿主暂不支持应用内一键登录，请复制命令在终端执行",
          },
        };
      }
      const prevAuthState = findEngineAuthState(nodeId, engineId);
      const res = await safeInvoke(() =>
        api.runtime?.engineAuthenticate?.({ nodeId, engineId, methodId }),
      );
      if (!res?.ok || !res.data) {
        return {
          ok: false,
          code: res?.code,
          error: formatUserError(res?.error),
        };
      }
      const data = res.data;
      if (data.status) {
        if (upsertEngineAuthStatusInState(state, nodeId, engineId, data.status)) {
          emit();
        }
        if (
          data.status.state === "authenticated" &&
          prevAuthState !== "authenticated"
        ) {
          const driverId = normalizeDriverId(engineId);
          if (driverId) {
            void actions.refreshQuota(nodeId, `acp:${driverId}`, "auto");
            void actions.listExternalEngines?.(nodeId, { probe: false });
          }
        }
      }
      return { ok: true, response: data };
    },
    async logoutEngine(nodeId, engineId) {
      if (!api.runtime?.engineLogout) {
        return {
          ok: true,
          response: {
            ok: false,
            supported: false,
            message: "当前宿主暂不支持应用内退出登录",
          },
        };
      }
      const res = await safeInvoke(() =>
        api.runtime?.engineLogout?.({ nodeId, engineId }),
      );
      if (!res?.ok || !res.data) {
        return {
          ok: false,
          code: res?.code,
          error:
            res?.code === "ENGINE_BUSY"
              ? "该引擎有正在运行的会话，请先停止会话后再退出登录"
              : formatUserError(res?.error),
        };
      }
      const data = res.data;
      const driverId = normalizeDriverId(engineId);
      let mutated = false;
      if (data.ok && driverId) {
        if (removeNodeQuota(state, nodeId, `acp:${driverId}`)) {
          mutated = true;
        }
      }
      if (data.status) {
        if (
          upsertEngineAuthStatusInState(state, nodeId, engineId, data.status, {
            clearQuota: data.ok,
          })
        ) {
          mutated = true;
        }
      } else if (data.ok && driverId) {
        const list = state.externalEnginesByNode?.[nodeId];
        const existing = list?.find((item) => item.id === driverId);
        if (existing?.quota) {
          upsertExternalEngineInState(state, nodeId, {
            ...existing,
            quota: undefined,
          });
          mutated = true;
        }
      }
      if (mutated) {
        emit();
      }
      if (data.ok) {
        void actions.listExternalEngines?.(nodeId, { probe: false });
      }
      return { ok: true, response: data };
    },
    async pollAuthTerminal(nodeId, loginSessionId, afterSeq) {
      if (!api.runtime?.authTerminalPoll) {
        return {
          ok: false,
          supported: false,
          error: "当前宿主暂不支持内置登录终端",
        };
      }
      const res = await safeInvoke(() =>
        api.runtime?.authTerminalPoll?.({
          nodeId,
          loginSessionId,
          ...(afterSeq !== undefined ? { afterSeq } : {}),
        }),
      );
      if (!res?.ok || !res.data) {
        return {
          ok: false,
          code: res?.code,
          error: formatUserError(res?.error),
        };
      }
      const data = res.data;
      const rawSupported = (data as { readonly supported?: boolean }).supported;
      const targetEngineId =
        data.authStatus?.engineId || data.terminalSession.engineId;
      if (data.authStatus && targetEngineId) {
        const prevAuthState = findEngineAuthState(nodeId, targetEngineId);
        if (
          upsertEngineAuthStatusInState(
            state,
            nodeId,
            targetEngineId,
            data.authStatus,
          )
        ) {
          emit();
        }
        const transitionedToAuthed =
          data.authStatus.state === "authenticated" &&
          (prevAuthState !== "authenticated" ||
            (data.terminalSession.state === "exited" &&
              data.terminalSession.exitCode === 0));
        if (transitionedToAuthed) {
          const driverId = normalizeDriverId(targetEngineId);
          if (driverId) {
            void actions.refreshQuota(nodeId, `acp:${driverId}`, "auto");
            void actions.listExternalEngines?.(nodeId, { probe: false });
          }
        }
      } else if (
        data.terminalSession.state === "exited" &&
        data.terminalSession.exitCode === 0 &&
        targetEngineId
      ) {
        const driverId = normalizeDriverId(targetEngineId);
        if (driverId) {
          void actions.refreshQuota(nodeId, `acp:${driverId}`, "auto");
          void actions.listExternalEngines?.(nodeId, { probe: false });
        }
      }
      return {
        ok: true,
        response: data,
        ...(rawSupported !== undefined ? { supported: rawSupported } : {}),
      };
    },
    async writeAuthTerminal(nodeId, loginSessionId, input) {
      if (!api.runtime?.authTerminalWrite) {
        return { ok: false, error: "当前宿主暂不支持内置登录终端" };
      }
      const res = await safeInvoke(() =>
        api.runtime?.authTerminalWrite?.({ nodeId, loginSessionId, input }),
      );
      if (!res?.ok || !res.data) {
        return {
          ok: false,
          code: res?.code,
          error: formatUserError(res?.error),
        };
      }
      return { ok: true, response: res.data };
    },
    async cancelAuthTerminal(nodeId, loginSessionId) {
      if (!api.runtime?.authTerminalCancel) {
        return { ok: false, error: "当前宿主暂不支持内置登录终端" };
      }
      const res = await safeInvoke(() =>
        api.runtime?.authTerminalCancel?.({ nodeId, loginSessionId }),
      );
      if (!res?.ok || !res.data) {
        return {
          ok: false,
          code: res?.code,
          error: formatUserError(res?.error),
        };
      }
      return { ok: true, response: res.data };
    },
    async refreshExternalQuota(nodeId, driverId) {
      const invokeQuota:
        | (() => Promise<ElectronIpcResult<HostQuotasResponse>> | undefined)
        | undefined = api.runtime?.quotaRefresh
        ? () =>
            api.runtime?.quotaRefresh?.({
              nodeId,
              ...(driverId ? { sourceKey: `acp:${driverId}` } : {}),
              mode: "manual",
            })
        : api.runtime?.quotas
          ? () => api.runtime?.quotas?.({ nodeId })
          : undefined;
      if (!invokeQuota)
        return {
          ok: false,
          quotas: {},
          error: "当前宿主暂不支持刷新外部引擎额度。",
        };
      const targetSourceKey = driverId ? `acp:${driverId}` : undefined;
      if (setNodeQuotaRefreshing(state, nodeId, targetSourceKey, true)) {
        emit();
      }
      try {
        const res = await safeInvoke(invokeQuota);
        if (!res?.ok)
          return { ok: false, quotas: {}, error: formatUserError(res?.error) };
        const returnedQuotas: readonly ProviderQuotaSnapshot[] = Array.isArray(
          res.data?.quotas,
        )
          ? res.data.quotas
          : [];
        replaceNodeQuotas(state, nodeId, returnedQuotas, {
          pruneMissing: !targetSourceKey,
        });
        const quotas: Record<string, ExternalQuotaSnapshot | null> = {};
        const existingEngines = state.externalEnginesByNode?.[nodeId] ?? [];
        for (const snap of returnedQuotas) {
          const engineId =
            snap.engineId?.trim() ||
            (snap.sourceKey.startsWith("acp:")
              ? snap.sourceKey.slice("acp:".length).trim()
              : "");
          if (!engineId) continue;
          if (driverId && engineId !== driverId) continue;
          const externalSource: ExternalQuotaSnapshot["source"] =
            snap.source === "acp_protocol" || snap.source === "local_estimate"
              ? snap.source
              : "cli_probe";
          const externalQuota: ExternalQuotaSnapshot = {
            source: externalSource,
            capturedAtMs: snap.capturedAtMs ?? snap.fetchedAt,
            pools: snap.pools.map((pool) => ({
              poolId: pool.poolId,
              ...(pool.label ? { label: pool.label } : {}),
              ...(pool.description ? { description: pool.description } : {}),
              state: pool.state,
              meters: pool.meters.map((meter) => ({
                meterId: meter.meterId,
                ...(meter.label ? { label: meter.label } : {}),
                ...(meter.usedPercent !== undefined
                  ? { usedPercent: meter.usedPercent }
                  : {}),
                ...(meter.usedAmount !== undefined
                  ? { used: meter.usedAmount }
                  : {}),
                ...(meter.limitAmount !== undefined
                  ? { limit: meter.limitAmount }
                  : {}),
                ...(meter.remainingAmount !== undefined
                  ? { remaining: meter.remainingAmount }
                  : {}),
                ...(meter.unit ? { unit: meter.unit } : {}),
                ...(meter.window ? { window: meter.window } : {}),
                ...(meter.resetsAt ? { resetsAt: meter.resetsAt } : {}),
                ...(meter.status === "ok" ||
                meter.status === "warning" ||
                meter.status === "exceeded"
                  ? { status: meter.status }
                  : {}),
              })),
            })),
          };
          quotas[engineId] = externalQuota;
          const matchedEngine = existingEngines.find((e) => e.id === engineId);
          if (matchedEngine) {
            upsertExternalEngineInState(state, nodeId, {
              ...matchedEngine,
              ...(snap.tier ? { tier: { ...snap.tier } } : {}),
              quota: externalQuota,
            });
          }
        }
        return { ok: true, quotas };
      } finally {
        setNodeQuotaRefreshing(state, nodeId, targetSourceKey, false);
        emit();
      }
    },
    async refreshQuota(nodeId, sourceKey, mode = "manual") {
      if (!nodeId) return;
      const trimmedSourceKey = sourceKey?.trim() || undefined;
      if (setNodeQuotaRefreshing(state, nodeId, trimmedSourceKey, true)) {
        emit();
      }
      try {
        if (api.runtime?.quotaRefresh) {
          const res = await safeInvoke(() =>
            api.runtime?.quotaRefresh?.({
              nodeId,
              ...(trimmedSourceKey ? { sourceKey: trimmedSourceKey } : {}),
              mode,
            }),
          );
          if (res?.ok && Array.isArray(res.data?.quotas)) {
            replaceNodeQuotas(state, nodeId, res.data.quotas, {
              pruneMissing: !trimmedSourceKey,
            });
          }
          return;
        }
        if (api.runtime?.quotas) {
          const res = await safeInvoke(() => api.runtime?.quotas?.({ nodeId }));
          if (res?.ok && Array.isArray(res.data?.quotas)) {
            replaceNodeQuotas(state, nodeId, res.data.quotas, {
              pruneMissing: !trimmedSourceKey,
            });
          }
        }
      } finally {
        setNodeQuotaRefreshing(state, nodeId, trimmedSourceKey, false);
        emit();
      }
    },
  };

  return actions;
}
