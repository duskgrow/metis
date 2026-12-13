import type {
  ConfigurableProviderInfo,
  CustomProviderWireApi,
  EffortOption,
  ModelCatalogEntry,
  ReasoningCapability,
} from './types'

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

const OFF_IDS = new Set(['off', 'none', 'false', 'disabled'])
const LEGAL_API_KEY = /^[\x21-\x7E]+$/
const WIRE_APIS = new Set<CustomProviderWireApi>([
  'openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai',
])
const parseWireApi = (v: unknown): CustomProviderWireApi | undefined =>
  typeof v === 'string' && WIRE_APIS.has(v as CustomProviderWireApi) ? (v as CustomProviderWireApi) : undefined

export function validateApiKeyValue(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const value = raw.trim()
  if (!value) return { ok: false, error: 'API Key 不能为空。' }
  if (!LEGAL_API_KEY.test(value)) {
    return { ok: false, error: 'API Key 包含换行、空格或非法字符，请仅粘贴纯密钥文本。' }
  }
  return { ok: true, value }
}

function normalizeReasoning(raw: unknown): ReasoningCapability {
  if (raw === true) return { kind: 'toggle', defaultEnabled: true, label: 'thinking' }
  if (!isRec(raw)) return { kind: 'none' }
  const rawEfforts = Array.isArray(raw.efforts) ? raw.efforts : []
  const defaultEffort = str(raw.defaultEffort)
  const opts: EffortOption[] = []
  for (const item of rawEfforts) {
    if (typeof item === 'string' && item.trim()) {
      const id = item.trim()
      const lower = id.toLowerCase()
      const intensive = lower === 'max' || lower === 'xhigh'
      const hint = intensive ? 'intensive' : id === defaultEffort ? 'recommended' : undefined
      opts.push({ id, label: id, ...(hint ? { hint } : {}) })
    } else if (isRec(item)) {
      const id = str(item.id)
      if (!id) continue
      const label = str(item.label) ?? str(item.name) ?? id
      const desc = str(item.description)
      const lower = id.toLowerCase()
      const intensive = lower === 'max' || lower === 'xhigh'
      const hint = intensive ? 'intensive' : id === defaultEffort ? 'recommended' : undefined
      opts.push({ id, label, ...(desc && desc !== label ? { fullLabel: desc } : {}), ...(hint ? { hint } : {}) })
    }
  }
  if (opts.length === 0) return { kind: 'none' }
  if (opts.length === 1) return { kind: 'toggle', defaultEnabled: true, label: opts[0]?.label }
  if (opts.length === 2 && opts.some((o) => OFF_IDS.has(o.id.toLowerCase()))) {
    const onOpt = opts.find((o) => !OFF_IDS.has(o.id.toLowerCase()))
    return {
      kind: 'toggle',
      defaultEnabled: !OFF_IDS.has((defaultEffort ?? '').toLowerCase()),
      label: onOpt?.label ?? 'thinking',
    }
  }
  const defaultLevel =
    defaultEffort && opts.some((o) => o.id === defaultEffort)
      ? defaultEffort
      : (opts[0]?.id ?? 'medium')
  return { kind: 'levels', levels: opts, defaultLevel }
}

export function normalizeModelCatalog(raw: unknown): {
  entries: ModelCatalogEntry[]
  defaultSelection?: { provider: string; model: string; reasoningEffort?: string }
  failuresByProvider: Record<string, string>
} {
  const rec = isRec(raw) ? raw : {}
  const groups = Array.isArray(rec.groups) ? rec.groups : Array.isArray(raw) ? raw : []
  const routable = new Set<string>(
    (Array.isArray(rec.routableProviders) ? rec.routableProviders : []).filter(
      (x): x is string => typeof x === 'string',
    ),
  )
  const failuresByProvider: Record<string, string> = {}
  if (Array.isArray(rec.failures)) {
    for (const f of rec.failures) {
      if (!isRec(f)) continue
      const fid = str(f.id) ?? str(f.provider)
      const fmsg = str(f.message) ?? str(f.error)
      if (fid && fmsg) failuresByProvider[fid] = fmsg
    }
  }
  const hasOfficialDeepSeek = groups.some((g) => isRec(g) && (str(g.id) ?? str(g.provider)) === 'deepseek-official')
  const entries: ModelCatalogEntry[] = []
  for (const grp of groups) {
    if (!isRec(grp)) continue
    const provider = str(grp.id) ?? str(grp.provider) ?? ''
    if (!provider) continue
    if (hasOfficialDeepSeek && provider === 'deepseek') continue
    const providerName = str(grp.name) ?? str(grp.displayName) ?? provider
    const models = Array.isArray(grp.models) ? grp.models : []
    const configured = routable.size > 0 ? routable.has(provider) : models.length > 0
    for (const m of models) {
      if (!isRec(m)) continue
      const id = str(m.id)
      if (!id) continue
      const modalities = Array.isArray(m.modalities) ? m.modalities : []
      entries.push({
        id,
        provider,
        providerName,
        displayName: str(m.name) ?? id,
        contextWindow: num(m.contextWindow) ?? num(m.contextLength),
        supportsTools: typeof m.supportsTools === 'boolean' ? m.supportsTools : undefined,
        supportsVision:
          typeof m.supportsVision === 'boolean'
            ? m.supportsVision
            : modalities.includes('image')
              ? true
              : undefined,
        reasoning: normalizeReasoning(m.reasoning),
        configured,
      })
    }
  }
  const def = isRec(rec.default) ? rec.default : null
  const defProvider = def ? str(def.provider) : undefined
  const defModel = def ? str(def.model) : undefined
  const defaultSelection =
    defProvider && defModel
      ? { provider: defProvider, model: defModel, reasoningEffort: str(def?.reasoningEffort) }
      : undefined
  return { entries, defaultSelection, failuresByProvider }
}

function readNested(root: unknown, path: readonly string[]): unknown {
  let cur: unknown = root
  for (const seg of path) {
    if (!isRec(cur)) return undefined
    cur = cur[seg]
  }
  return cur
}

function defaultKeyRef(provider: string, nativeAuth: unknown): string {
  if (isRec(nativeAuth) && Array.isArray(nativeAuth.env)) {
    const first = nativeAuth.env[0]
    if (typeof first === 'string' && first.trim()) return first.trim()
  }
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
}

export function extractCredentialRefs(rawProviders: unknown, settingsRaw: unknown): string[] {
  const list = Array.isArray(rawProviders)
    ? rawProviders
    : isRec(rawProviders) && Array.isArray(rawProviders.providers)
      ? rawProviders.providers
      : []
  const views = isRec(settingsRaw) && Array.isArray(settingsRaw.namespaces) ? settingsRaw.namespaces : []
  const refs = new Set<string>()
  for (const item of list) {
    if (!isRec(item)) continue
    const provider = str(item.provider)
    const ns = str(item.settingsNs)
    if (!provider || !ns) continue
    const path = Array.isArray(item.settingsPath)
      ? item.settingsPath.filter((x): x is string => typeof x === 'string')
      : []
    const view = views.find((v) => isRec(v) && v.ns === ns)
    const profile = isRec(view) ? readNested(view.value, path) : undefined
    const ref =
      (isRec(profile) ? str(profile.apiKeyRef) ?? str(profile.apiKeyEnv) : undefined) ??
      defaultKeyRef(provider, item.nativeAuth)
    if (ref) refs.add(ref)
  }
  return [...refs]
}

function parseProfileModels(raw: unknown): { id: string; name?: string }[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const parsed = raw
    .map((m) => {
      if (typeof m === 'string' && m.trim()) return { id: m.trim() }
      if (!isRec(m)) return null
      const mid = str(m.id)
      return mid ? { id: mid, name: str(m.name) } : null
    })
    .filter((x): x is { id: string; name?: string } => x !== null)
  return parsed.length > 0 ? parsed : undefined
}

export function normalizeConfigurableProviders(
  rawProviders: unknown,
  settingsRaw: unknown,
  credRaw: unknown,
  routableProviders?: ReadonlySet<string>,
  failuresByProvider?: Readonly<Record<string, string>>,
): ConfigurableProviderInfo[] {
  const list = Array.isArray(rawProviders)
    ? rawProviders
    : isRec(rawProviders) && Array.isArray(rawProviders.providers) ? rawProviders.providers : []
  const views = isRec(settingsRaw) && Array.isArray(settingsRaw.namespaces) ? settingsRaw.namespaces : []
  const credMap = isRec(credRaw) ? (isRec(credRaw.credentials) ? credRaw.credentials : credRaw) : {}
  const hasOfficialDeepSeek = list.some((it) => isRec(it) && str(it.provider) === 'deepseek-official')
  const out: ConfigurableProviderInfo[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!isRec(item)) continue
    const provider = str(item.provider)
    const settingsNs = str(item.settingsNs)
    if (!provider || !settingsNs) continue
    seen.add(provider)
    if (hasOfficialDeepSeek && (provider === 'deepseek' || provider === 'deepseek-account')) continue
    const settingsPath = Array.isArray(item.settingsPath)
      ? item.settingsPath.filter((x): x is string => typeof x === 'string') : []
    const view = views.find((v) => isRec(v) && v.ns === settingsNs)
    const profile = isRec(view) ? readNested(view.value, settingsPath) : undefined
    const apiKeyRef = (isRec(profile) ? str(profile.apiKeyRef) ?? str(profile.apiKeyEnv) : undefined)
      ?? defaultKeyRef(provider, item.nativeAuth)
    const credInfo = isRec(credMap[apiKeyRef]) ? credMap[apiKeyRef] : null
    const secrets = isRec(view) && Array.isArray(view.secrets) ? view.secrets : []
    const secretSet = secrets.some((s) =>
      isRec(s) && s.set === true && Array.isArray(s.path)
      && settingsPath.every((seg, i) => (s.path as readonly unknown[])[i] === seg))
    const hasProfile = isRec(profile)
    const isPiAiBuiltIn = settingsNs === 'llm-pi-ai' && settingsPath[0] === 'providers'
    const keyConfigured = credInfo?.configured === true && (!isPiAiBuiltIn || hasProfile)
    const api = parseWireApi(isRec(profile) ? profile.api : undefined) ?? parseWireApi(item.api)
    const isCustom = item.isCustom === true || item.custom === true || item.builtIn === false || undefined
    const catalogFailure = failuresByProvider?.[provider]
    out.push({
      provider, displayName: str(item.displayName) ?? (isRec(profile) ? str(profile.displayName) : undefined) ?? provider,
      settingsNs, settingsPath, apiKeyRef,
      hasKey: routableProviders?.has(provider) === true || keyConfigured || secretSet,
      baseURL: isRec(profile) ? str(profile.baseURL) : undefined, defaultBaseURL: str(item.defaultBaseURL),
      models: parseProfileModels(isRec(profile) ? profile.models : undefined),
      error: str(item.error) ?? catalogFailure,
      ...(isCustom ? { isCustom: true } : {}), ...(api ? { api } : {}),
    })
  }
  const piAiView = views.find((v) => isRec(v) && v.ns === 'llm-pi-ai')
  const customMap = isRec(piAiView) && isRec(piAiView.value) && isRec(piAiView.value.providers)
    ? piAiView.value.providers : null
  if (customMap) {
    for (const [routeId, prof] of Object.entries(customMap)) {
      if (seen.has(routeId) || !isRec(prof)) continue
      const apiKeyRef = str(prof.apiKeyEnv) ?? str(prof.apiKeyRef) ?? defaultKeyRef(routeId, undefined)
      const credInfo = isRec(credMap[apiKeyRef]) ? credMap[apiKeyRef] : null
      out.push({
        provider: routeId, displayName: str(prof.displayName) ?? routeId,
        settingsNs: 'llm-pi-ai', settingsPath: ['providers', routeId], apiKeyRef,
        hasKey: routableProviders?.has(routeId) === true || credInfo?.configured === true,
        baseURL: str(prof.baseURL), models: parseProfileModels(prof.models),
        error: failuresByProvider?.[routeId], isCustom: true, api: parseWireApi(prof.api),
      })
    }
  }
  return out
}
