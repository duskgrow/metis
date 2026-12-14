import { validateApiKeyValue } from "./dsh-model-normalizers";
import { hydrateNodeModelsAndSettings } from "./electron-hydrate";
import {
  safeInvoke,
  type ElectronDesktopApi,
  type ElectronIpcResult,
} from "./electron-ipc-types";
import { formatUserError } from "./error-messages";
import type {
  DesktopSnapshot,
  ExternalEngineInfo,
  ExternalQuotaSnapshot,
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

export type ElectronProviderActions = Pick<
  RendererBridge,
  | "saveProviderConfig"
  | "saveCustomProvider"
  | "deleteCustomProvider"
  | "discoverProviderModels"
  | "browseRemoteDirectory"
  | "listExternalEngines"
  | "connectExternalEngine"
  | "disconnectExternalEngine"
  | "saveCustomExternalEngine"
  | "deleteCustomExternalEngine"
  | "refreshExternalQuota"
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

export function createElectronProviderActions(
  deps: ElectronProviderActionDeps,
): ElectronProviderActions {
  const { api, state, emit, recordError } = deps;

  return {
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
            !ready.some(
              (m) =>
                m.id === state.draftSession?.model &&
                (!state.draftSession?.provider ||
                  m.provider === state.draftSession.provider),
            ))
        ) {
          state.draftSession.provider = pick.provider;
          state.draftSession.model = pick.id;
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
      await hydrateNodeModelsAndSettings(api, state, nodeId);
      emit();
      return {
        ok: true,
        engine: data.engine as ExternalEngineInfo | undefined,
      };
    },
    async disconnectExternalEngine(nodeId, driverId) {
      if (!api.acp?.engineDisconnect)
        return { ok: false, error: "当前宿主暂不支持外部智能体引擎。" };
      const res = await safeInvoke(() =>
        api.acp?.engineDisconnect({ nodeId, driverId }),
      );
      if (!res?.ok) return { ok: false, error: formatUserError(res?.error) };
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
      return {
        ok: true,
        engine: data.engine as ExternalEngineInfo | undefined,
      };
    },
    async deleteCustomExternalEngine(nodeId, driverId) {
      if (!api.acp?.engineCustom)
        return { ok: false, error: "当前宿主暂不支持外部智能体引擎。" };
      const res = await safeInvoke(() =>
        api.acp?.engineCustom({ nodeId, action: "delete", driverId }),
      );
      if (!res?.ok) return { ok: false, error: formatUserError(res?.error) };
      return { ok: true };
    },
    async refreshExternalQuota(nodeId, driverId) {
      if (!api.acp?.quota)
        return {
          ok: false,
          quotas: {},
          error: "当前宿主暂不支持外部智能体引擎。",
        };
      const res = await safeInvoke(() => api.acp?.quota({ nodeId, driverId }));
      if (!res?.ok)
        return { ok: false, quotas: {}, error: formatUserError(res?.error) };
      const data = isRec(res.data) ? res.data : {};
      const quotas = isRec(data.quotas)
        ? (data.quotas as Record<string, ExternalQuotaSnapshot | null>)
        : {};
      return { ok: true, quotas };
    },
  };
}
