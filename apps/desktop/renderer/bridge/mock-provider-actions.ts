import {
  quotaNodeSourceKey,
  removeNodeQuota,
  setNodeQuotaRefreshing,
  upsertEngineAuthStatusInState,
} from './quota-store'
import type {
  ConfigurableProviderInfo,
  DesktopSnapshot,
  HostEngineAuthStatus,
  HostMcpCatalogResponse,
  ModelCatalogEntry,
  RemoteDirectoryListing,
  RendererBridge,
} from './types'

export type MockProviderActions = Pick<
  RendererBridge,
  | 'saveCustomProvider'
  | 'deleteCustomProvider'
  | 'discoverProviderModels'
  | 'browseRemoteDirectory'
  | 'pickDirectory'
  | 'pickFile'
  | 'getMcpCatalog'
  | 'setEngineMcpDefaults'
  | 'getEngineAuthStatus'
  | 'authenticateEngine'
  | 'logoutEngine'
  | 'pollAuthTerminal'
  | 'writeAuthTerminal'
  | 'cancelAuthTerminal'
  | 'refreshQuota'
>

function buildMockListing(path?: string): RemoteDirectoryListing {
  const home = '/home/dev'
  const current = path?.trim() || home
  const parts = current.split('/').filter(Boolean)
  const crumbs: Array<{ name: string; path: string }> = [{ name: '/', path: '/' }]
  let acc = ''
  for (const seg of parts) {
    acc += `/${seg}`
    crumbs.push({ name: seg, path: acc })
  }
  const base = current === '/' ? '' : current.replace(/\/+$/, '')
  return {
    path: current,
    home,
    crumbs,
    entries: [
      { name: 'projects', path: `${base}/projects`, hidden: false },
      { name: 'metis', path: `${base}/metis`, hidden: false },
      { name: '.config', path: `${base}/.config`, hidden: true },
    ],
    truncated: false,
  }
}

export function createMockProviderActions(
  state: DesktopSnapshot,
  emit: () => void,
): MockProviderActions {
  return {
    async saveCustomProvider(nodeId, input) {
      const raw = input as { routeId?: string; provider?: string; id?: string; displayName?: string; name?: string }
      const routeId = (raw.routeId ?? raw.provider ?? raw.id ?? '').trim()
      const baseURL = input.baseURL.trim()
      if (!routeId || !baseURL) return { ok: false, error: '请填写完整的 Route ID 和 Base URL。' }
      const displayName = (raw.displayName ?? raw.name ?? '').trim() || routeId
      const models = input.models.map((id) => id.trim()).filter(Boolean).map((id) => ({ id }))
      const apiKeyRef = `CUSTOM_${routeId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
      const list = state.providersByNode[nodeId] ?? []
      const existing = list.find((p) => p.provider === routeId)
      const nextProv: ConfigurableProviderInfo = {
        provider: routeId,
        displayName,
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', routeId],
        apiKeyRef,
        hasKey: Boolean(input.apiKey?.trim()) || existing?.hasKey === true,
        baseURL,
        models,
        isCustom: true,
        api: input.api,
      }
      state.providersByNode[nodeId] = existing
        ? list.map((p) => (p.provider === routeId ? nextProv : p))
        : [...list, nextProv]
      const cat = (state.modelCatalogByNode[nodeId] ?? []).filter((m) => m.provider !== routeId)
      const added: ModelCatalogEntry[] = models.map((m) => ({
        id: m.id,
        provider: routeId,
        providerName: displayName,
        displayName: m.id,
        supportsTools: true,
        reasoning: { kind: 'none' },
        configured: nextProv.hasKey,
      }))
      state.modelCatalogByNode[nodeId] = [...cat, ...added]
      emit()
      return { ok: true }
    },
    async deleteCustomProvider(nodeId, routeId) {
      const id = routeId.trim()
      state.providersByNode[nodeId] = (state.providersByNode[nodeId] ?? []).filter((p) => p.provider !== id)
      state.modelCatalogByNode[nodeId] = (state.modelCatalogByNode[nodeId] ?? []).filter((m) => m.provider !== id)
      emit()
      return { ok: true }
    },
    async discoverProviderModels(nodeId, input) {
      const cat = state.modelCatalogByNode[nodeId] ?? []
      const matched = input.provider
        ? cat.filter((m) => m.provider === input.provider).map((m) => ({ id: m.id, name: m.displayName }))
        : cat.slice(0, 4).map((m) => ({ id: m.id, name: m.displayName }))
      const models = matched.length > 0 ? matched : [{ id: 'gpt-4o-mini', name: 'GPT-4o Mini' }]
      return { ok: true, models }
    },
    async browseRemoteDirectory(_nodeId, path) {
      const listing = buildMockListing(path)
      return { ok: true, listing, ...listing }
    },
    async pickDirectory(_nodeId, opts) {
      return { ok: true, path: opts?.defaultPath ?? null }
    },
    async pickFile(_nodeId, _opts) {
      return { ok: true, path: '/home/dev/notes/todo.md' }
    },
    async getMcpCatalog(nodeId) {
      const existing: HostMcpCatalogResponse = state.mcpCatalogByNode?.[nodeId] ?? {
        servers: [],
        engines: {},
      }
      return { ok: true, catalog: existing }
    },
    async setEngineMcpDefaults(nodeId, engineId, serverNames) {
      const canonicalKey = engineId.includes(':') ? engineId : `acp:${engineId}`
      const deduped = [...new Set(serverNames.map((s) => s.trim()).filter(Boolean))]
      if (!state.mcpCatalogByNode) state.mcpCatalogByNode = {}
      const prev = state.mcpCatalogByNode[nodeId] ?? { servers: [], engines: {} }
      const prevBudget = prev.engines[canonicalKey] ?? prev.engines[engineId]
      state.mcpCatalogByNode[nodeId] = {
        servers: prev.servers,
        engines: {
          ...prev.engines,
          [canonicalKey]: {
            ...(prevBudget?.maxMcpSchemaBytes !== undefined
              ? { maxMcpSchemaBytes: prevBudget.maxMcpSchemaBytes }
              : {}),
            defaultServerNames: deduped,
          },
        },
      }
      emit()
      return {
        ok: true,
        response: {
          ok: true,
          engineId: canonicalKey,
          serverNames: deduped,
          ...(prevBudget?.maxMcpSchemaBytes !== undefined
            ? { maxMcpSchemaBytes: prevBudget.maxMcpSchemaBytes }
            : {}),
        },
      }
    },
    async getEngineAuthStatus(nodeId, engineId) {
      const driverId = engineId.replace(/^acp:/u, '').trim()
      const engine = (state.externalEnginesByNode?.[nodeId] ?? []).find(
        (item) => item.id === driverId || `acp:${item.id}` === engineId,
      )
      const status: HostEngineAuthStatus = engine?.authStatus ?? {
        engineId: driverId || engineId,
        supported: true,
        state: engine?.status === 'auth_required' ? 'unauthenticated' : 'authenticated',
        accounts:
          engine?.status === 'auth_required'
            ? []
            : [{ label: 'preview@metis.local', email: 'preview@metis.local', active: true }],
        authMethods: engine?.authMethods ?? [],
        checkedAtMs: Date.now(),
      }
      return { ok: true, supported: status.supported, status }
    },
    async authenticateEngine(nodeId, engineId, methodId) {
      const driverId = engineId.replace(/^acp:/u, '').trim()
      const status: HostEngineAuthStatus = {
        engineId: driverId || engineId,
        supported: true,
        state: 'authenticated',
        accounts: [{ label: 'preview@metis.local', email: 'preview@metis.local', active: true }],
        authMethods: [],
        checkedAtMs: Date.now(),
      }
      upsertEngineAuthStatusInState(state, nodeId, engineId, status)
      emit()
      return {
        ok: true,
        response: {
          ok: true,
          supported: true,
          mode: 'agent',
          status,
          message: `已完成预览登录 (${methodId})`,
        },
      }
    },
    async logoutEngine(nodeId, engineId) {
      const driverId = engineId.replace(/^acp:/u, '').trim()
      const status: HostEngineAuthStatus = {
        engineId: driverId || engineId,
        supported: true,
        state: 'unauthenticated',
        accounts: [],
        authMethods: [],
        checkedAtMs: Date.now(),
      }
      if (driverId) {
        removeNodeQuota(state, nodeId, `acp:${driverId}`)
      }
      upsertEngineAuthStatusInState(state, nodeId, engineId, status, { clearQuota: true })
      emit()
      return {
        ok: true,
        response: {
          ok: true,
          supported: true,
          status,
          message: '已退出登录',
        },
      }
    },
    async pollAuthTerminal(_nodeId, loginSessionId) {
      const nowMs = Date.now()
      return {
        ok: true,
        response: {
          terminalSession: {
            loginSessionId,
            engineId: '',
            methodId: '',
            state: 'exited',
            output: '',
            outputSeq: 0,
            exitCode: 0,
            startedAtMs: nowMs,
            updatedAtMs: nowMs,
          },
        },
      }
    },
    async writeAuthTerminal(_nodeId, loginSessionId) {
      const nowMs = Date.now()
      return {
        ok: true,
        response: {
          terminalSession: {
            loginSessionId,
            engineId: '',
            methodId: '',
            state: 'exited',
            output: '',
            outputSeq: 0,
            exitCode: 0,
            startedAtMs: nowMs,
            updatedAtMs: nowMs,
          },
        },
      }
    },
    async cancelAuthTerminal(_nodeId, loginSessionId) {
      const nowMs = Date.now()
      return {
        ok: true,
        response: {
          terminalSession: {
            loginSessionId,
            engineId: '',
            methodId: '',
            state: 'cancelled',
            output: '',
            outputSeq: 0,
            startedAtMs: nowMs,
            updatedAtMs: nowMs,
          },
        },
      }
    },
    async refreshQuota(nodeId, sourceKey, _mode = 'manual') {
      if (!nodeId || !state.quotaByNodeSource) return
      const trimmed = sourceKey?.trim() || undefined
      if (setNodeQuotaRefreshing(state, nodeId, trimmed, true)) {
        emit()
      }
      const nowMs = Date.now()
      if (trimmed) {
        const key = quotaNodeSourceKey(nodeId, trimmed)
        const existing = state.quotaByNodeSource[key]
        if (existing) {
          state.quotaByNodeSource[key] = {
            ...existing,
            fetchedAt: nowMs,
            capturedAtMs: nowMs,
            refreshing: false,
          }
        }
      } else {
        const prefix = `${nodeId}::`
        for (const [key, existing] of Object.entries(state.quotaByNodeSource)) {
          if (key.startsWith(prefix)) {
            state.quotaByNodeSource[key] = {
              ...existing,
              fetchedAt: nowMs,
              capturedAtMs: nowMs,
              refreshing: false,
            }
          }
        }
      }
      emit()
    },
  }
}
