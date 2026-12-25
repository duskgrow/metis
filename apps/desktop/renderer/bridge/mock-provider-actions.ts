import {
  quotaNodeSourceKey,
  removeNodeQuota,
  setNodeQuotaRefreshing,
  upsertEngineAuthStatusInState,
} from './quota-store'
import type {
  ConfigurableProviderInfo,
  DesktopSnapshot,
  FastModelConfigDto,
  FastModelConfigResponse,
  FastModelConfigUpdateRequest,
  FastModelEndpointProfile,
  FastModelErrorCode,
  FastModelSlotConfig,
  FastModelSlotStatusDto,
  FastModelTier,
  FastSlotsRequest,
  HostEngineAuthStatus,
  HostMcpCatalogResponse,
  ModelCatalogEntry,
  RemoteDirectoryListing,
  RendererBridge,
} from './types'

export type MockFastModelActions = Required<
  Pick<
    RendererBridge,
    'getFastModelConfig' | 'saveFastModelConfig' | 'suggestFastSlots'
  >
>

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
  | 'getFastModelConfig'
  | 'saveFastModelConfig'
  | 'suggestFastSlots'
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

const MOCK_FAST_MODEL_TIERS: ReadonlySet<FastModelTier> = new Set([
  'off',
  'local',
  'fast_cloud',
  'engine_reuse',
])

const MOCK_FORBIDDEN_SECRET_KEYS: ReadonlySet<string> = new Set([
  'apikey',
  'api_key',
  'secret',
  'secretkey',
  'secret_key',
  'token',
  'accesstoken',
  'access_token',
  'authtoken',
  'auth_token',
  'bearertoken',
  'bearer_token',
  'password',
  'passwd',
  'authorization',
  'privatekey',
  'private_key',
  'headers',
])

const MOCK_PLAINTEXT_SECRET_RE =
  /(?:^|\s)(?:bearer\s+\S+|sk-[A-Za-z0-9_-]{8,}|sk_(?:live|test|proj)_[A-Za-z0-9_-]{8,}|pk_(?:live|test)_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----)/i

const MOCK_ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const MOCK_CREDENTIAL_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/

class MockFastModelError extends Error {
  readonly code: FastModelErrorCode
  constructor(code: FastModelErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

function defaultMockFastModelConfig(): FastModelConfigDto {
  return {
    schemaVersion: 1,
    decision: { tier: 'off' },
    ask: { tier: 'engine_reuse' },
  }
}

function assertNoMockPlaintextSecrets(raw: unknown, depth = 0): void {
  if (depth > 8 || raw === null || raw === undefined) return
  if (typeof raw === 'string') {
    if (MOCK_PLAINTEXT_SECRET_RE.test(raw.trim())) {
      throw new MockFastModelError(
        'ERR_PLAINTEXT_SECRET_FORBIDDEN',
        '不允许提交明文 API Key 或令牌，请改用环境变量名（如 OPENAI_API_KEY）或已配置凭证引用。',
      )
    }
    return
  }
  if (Array.isArray(raw)) {
    for (const item of raw) assertNoMockPlaintextSecrets(item, depth + 1)
    return
  }
  if (typeof raw !== 'object') return
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (MOCK_FORBIDDEN_SECRET_KEYS.has(key.toLowerCase())) {
      throw new MockFastModelError(
        'ERR_PLAINTEXT_SECRET_FORBIDDEN',
        '不允许提交明文 API Key 或令牌，请改用环境变量名（如 OPENAI_API_KEY）或已配置凭证引用。',
      )
    }
    assertNoMockPlaintextSecrets(value, depth + 1)
  }
}

function validateMockProfile(
  profile: FastModelEndpointProfile,
): FastModelEndpointProfile {
  assertNoMockPlaintextSecrets(profile)
  let baseUrl: string | undefined
  if (profile.baseUrl !== undefined && profile.baseUrl.trim() !== '') {
    const trimmed = profile.baseUrl.trim()
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      throw new MockFastModelError(
        'ERR_FAST_MODEL_INVALID_CONFIG',
        '端点地址无效，请输入合法的 http:// 或 https:// 地址（不含查询参数或片段）。',
      )
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new MockFastModelError(
        'ERR_FAST_MODEL_INVALID_CONFIG',
        '端点地址无效，请输入合法的 http:// 或 https:// 地址（不含查询参数或片段）。',
      )
    }
    if (parsed.username || parsed.password) {
      throw new MockFastModelError(
        'ERR_PLAINTEXT_SECRET_FORBIDDEN',
        '不允许在端点地址中嵌入明文凭据，请改用环境变量名或已配置凭证引用。',
      )
    }
    if (parsed.search || parsed.hash || trimmed.includes('?') || trimmed.includes('#')) {
      throw new MockFastModelError(
        'ERR_FAST_MODEL_INVALID_CONFIG',
        '端点地址无效，请输入合法的 http:// 或 https:// 地址（不含查询参数或片段）。',
      )
    }
    baseUrl = trimmed
  }

  let apiKeyEnvVar: string | undefined
  if (profile.apiKeyEnvVar !== undefined && profile.apiKeyEnvVar.trim() !== '') {
    const trimmed = profile.apiKeyEnvVar.trim()
    if (!MOCK_ENV_VAR_RE.test(trimmed)) {
      throw new MockFastModelError(
        'ERR_FAST_MODEL_INVALID_CONFIG',
        '环境变量名格式无效，请输入合法的环境变量名（如 OPENAI_API_KEY）。',
      )
    }
    apiKeyEnvVar = trimmed
  }

  let credentialRef: string | undefined
  if (profile.credentialRef !== undefined && profile.credentialRef.trim() !== '') {
    const trimmed = profile.credentialRef.trim()
    if (trimmed.includes('..') || !MOCK_CREDENTIAL_REF_RE.test(trimmed)) {
      throw new MockFastModelError(
        'ERR_FAST_MODEL_INVALID_CONFIG',
        '凭证引用标识无效，请从已配置凭证中选择或输入合法标识。',
      )
    }
    credentialRef = trimmed
  }

  let timeoutMs: number | undefined
  if (profile.timeoutMs !== undefined) {
    if (!Number.isInteger(profile.timeoutMs) || profile.timeoutMs < 100 || profile.timeoutMs > 120_000) {
      throw new MockFastModelError(
        'ERR_FAST_MODEL_INVALID_CONFIG',
        '超时时间需为 100 至 120000 之间的整数毫秒。',
      )
    }
    timeoutMs = profile.timeoutMs
  }

  const model = profile.model?.trim() || undefined
  const label = profile.label?.trim() || undefined
  const engineId = profile.engineId?.trim() || undefined

  return {
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(apiKeyEnvVar !== undefined ? { apiKeyEnvVar } : {}),
    ...(credentialRef !== undefined ? { credentialRef } : {}),
    ...(profile.allowPrivateHttp !== undefined
      ? { allowPrivateHttp: Boolean(profile.allowPrivateHttp) }
      : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(engineId !== undefined ? { engineId } : {}),
    ...(label !== undefined ? { label } : {}),
  }
}

function validateMockSlot(slot: FastModelSlotConfig): FastModelSlotConfig {
  assertNoMockPlaintextSecrets(slot)
  if (!MOCK_FAST_MODEL_TIERS.has(slot.tier)) {
    throw new MockFastModelError(
      'ERR_FAST_MODEL_INVALID_CONFIG',
      '快捷模型模式参数无效。',
    )
  }
  const profileOverride =
    slot.profileOverride === null
      ? null
      : slot.profileOverride !== undefined
        ? validateMockProfile(slot.profileOverride)
        : undefined
  return {
    tier: slot.tier,
    ...(profileOverride !== undefined ? { profileOverride } : {}),
    ...(slot.timeoutMs !== undefined ? { timeoutMs: slot.timeoutMs } : {}),
  }
}

function mergeMockFastModelConfig(
  current: FastModelConfigDto,
  patch: FastModelConfigUpdateRequest,
  updatedAt: string,
): FastModelConfigDto {
  assertNoMockPlaintextSecrets(patch)
  const nextShared =
    patch.sharedProfile === null
      ? undefined
      : patch.sharedProfile !== undefined
        ? validateMockProfile(patch.sharedProfile)
        : current.sharedProfile ?? undefined
  const nextDecision =
    patch.decision !== undefined
      ? validateMockSlot(patch.decision)
      : current.decision
  const nextAsk =
    patch.ask !== undefined ? validateMockSlot(patch.ask) : current.ask
  return {
    schemaVersion: 1,
    ...(nextShared !== undefined ? { sharedProfile: nextShared } : {}),
    decision: nextDecision,
    ask: nextAsk,
    updatedAt,
  }
}

function computeMockSlotStatus(
  slot: FastModelSlotConfig,
  shared?: FastModelEndpointProfile | null,
): FastModelSlotStatusDto {
  if (slot.tier === 'off') {
    return {
      tier: 'off',
      configured: false,
      effectiveLabel: '关闭（纯本地规则）',
    }
  }
  if (slot.tier === 'engine_reuse') {
    return {
      tier: 'engine_reuse',
      configured: true,
      effectiveLabel: '复用当前引擎',
    }
  }
  const effective = slot.profileOverride ?? shared ?? undefined
  const configured = Boolean(effective?.baseUrl && effective?.model)
  const effectiveLabel =
    effective?.label ||
    effective?.model ||
    (slot.tier === 'local' ? '本机或局域网小模型' : '云端快捷模型')
  let warning: string | undefined
  if (!configured) {
    warning = '请填写端点地址与模型名称'
  } else if (
    effective?.baseUrl?.startsWith('http://') &&
    effective.allowPrivateHttp !== true
  ) {
    warning = '使用 HTTP 端点需显式允许访问本机或局域网 HTTP 推理端点'
  }
  return {
    tier: slot.tier,
    configured,
    effectiveLabel,
    ...(warning ? { warning } : {}),
  }
}

function buildMockFastModelStatus(
  config: FastModelConfigDto,
): NonNullable<FastModelConfigResponse['status']> {
  return {
    decision: computeMockSlotStatus(config.decision, config.sharedProfile),
    ask: computeMockSlotStatus(config.ask, config.sharedProfile),
  }
}

export function createMockFastModelActions(
  state: DesktopSnapshot,
  emit: () => void,
): MockFastModelActions {
  const configsByNode = new Map<string, FastModelConfigDto>()

  const getStoredConfig = (nodeId: string): FastModelConfigDto => {
    const existing = configsByNode.get(nodeId)
    if (existing) return existing
    const initial = defaultMockFastModelConfig()
    configsByNode.set(nodeId, initial)
    return initial
  }

  const collectCredentialRefs = (nodeId: string): string[] => {
    const refs = new Set<string>()
    for (const provider of state.providersByNode[nodeId] ?? []) {
      if (provider.hasKey && provider.apiKeyRef?.trim()) {
        refs.add(provider.apiKeyRef.trim())
      }
    }
    return [...refs]
  }

  return {
    async getFastModelConfig(nodeId) {
      const host = state.hosts.find((h) => h.id === nodeId)
      if (host && host.status === 'offline') {
        return {
          ok: false,
          code: 'NODE_OFFLINE',
          error: '当前节点处于离线状态，恢复连接后可配置快捷模型。',
        }
      }
      const config = getStoredConfig(nodeId)
      return {
        ok: true,
        supported: true,
        config: structuredClone(config),
        status: buildMockFastModelStatus(config),
        availableCredentialRefs: collectCredentialRefs(nodeId),
      }
    },
    async saveFastModelConfig(nodeId, patch) {
      const host = state.hosts.find((h) => h.id === nodeId)
      if (host && host.status === 'offline') {
        return {
          ok: false,
          code: 'NODE_OFFLINE',
          error: '当前节点处于离线状态，无法保存快捷模型配置。',
        }
      }
      const current = getStoredConfig(nodeId)
      try {
        const next = mergeMockFastModelConfig(
          current,
          patch,
          new Date().toISOString(),
        )
        configsByNode.set(nodeId, next)
        emit()
        return {
          ok: true,
          supported: true,
          config: structuredClone(next),
          status: buildMockFastModelStatus(next),
          availableCredentialRefs: collectCredentialRefs(nodeId),
        }
      } catch (err) {
        if (err instanceof MockFastModelError) {
          return {
            ok: false,
            code: err.code,
            error: err.message,
          }
        }
        return {
          ok: false,
          code: 'ERR_FAST_MODEL_INVALID_CONFIG',
          error: err instanceof Error ? err.message : '保存快捷模型配置失败',
        }
      }
    },
    async suggestFastSlots(nodeId, req: FastSlotsRequest) {
      const text = typeof req.text === 'string' ? req.text.trim() : ''
      if (!text) {
        return {
          ok: false,
          code: 'ERR_FAST_MODEL_INVALID_CONFIG',
          error: '槽位建议请求缺少输入文本',
        }
      }
      const config = getStoredConfig(nodeId)
      if (config.decision.tier === 'off') {
        return {
          ok: true,
          supported: true,
          data: {
            ok: true,
            enabled: false,
            reason: 'FAST_DECISION_DISABLED',
            suggestion: null,
          },
        }
      }
      const lowerText = text.toLowerCase()
      const matchedWorkspace =
        req.workspaces?.find(
          (ws) =>
            lowerText.includes(ws.projectKey.toLowerCase()) ||
            (ws.label ? lowerText.includes(ws.label.toLowerCase()) : false),
        ) ??
        req.workspaces?.find(
          (ws) =>
            req.currentProjectKey &&
            ws.projectKey === req.currentProjectKey,
        ) ??
        req.workspaces?.[0]
      const suggestedRoleId =
        req.availableRoles?.includes('orchestrator')
          ? 'orchestrator'
          : req.availableRoles?.[0] ?? null
      return {
        ok: true,
        supported: true,
        data: {
          ok: true,
          enabled: true,
          latencyMs: 12,
          suggestion: {
            projectKey:
              matchedWorkspace?.projectKey ??
              req.currentProjectKey ??
              null,
            workspaceCwd:
              matchedWorkspace?.cwd ?? req.currentCwd ?? null,
            suggestedRoleId,
            suggestedIntent: req.currentIntent ?? 'capture',
            suggestedTitle: text.slice(0, 60),
            confidence: matchedWorkspace ? 0.86 : 0.62,
            reason: matchedWorkspace
              ? `匹配工作区 ${matchedWorkspace.label ?? matchedWorkspace.projectKey}`
              : '保持当前上下文',
          },
        },
      }
    },
  }
}

export function createMockProviderActions(
  state: DesktopSnapshot,
  emit: () => void,
): MockProviderActions {
  const fastModelActions = createMockFastModelActions(state, emit)
  return {
    ...fastModelActions,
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
