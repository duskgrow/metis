import type {
  HostNode,
  McpServerSummary,
  SchemaFieldDescriptor,
  SchemaSelectOption,
  SessionItem,
  SettingsNamespaceSchema,
} from './types'

export {
  extractCredentialRefs,
  normalizeConfigurableProviders,
  normalizeModelCatalog,
  validateApiKeyValue,
} from './dsh-model-normalizers'

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const pathBase = (p: string): string => p.replace(/[/\\]+$/, '').split(/[/\\]/).filter(Boolean).pop() ?? p

export interface NormalizedWorkspaceData {
  readonly projects: string[]
  readonly entries: ReadonlyArray<{ readonly id: string; readonly title: string; readonly path: string }>
  readonly bySessionId: Map<string, { id: string; title: string; path: string }>
  readonly byPath: Map<string, { id: string; title: string; path: string }>
  readonly archivedIds: Set<string>
  readonly pinnedIds: Set<string>
}

export function formatClockTime(value: unknown): string {
  const ts = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN
  if (!Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

export function formatRelativeTime(value: unknown, nowMs = Date.now()): string {
  const ts = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN
  if (!Number.isFinite(ts) || ts <= 0) return ''
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000))
  if (diffSec < 60) return '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`
  return `${Math.floor(diffSec / 86400)}d`
}

export function normalizeWorkspaces(raw: unknown): NormalizedWorkspaceData {
  const rec = isRec(raw) ? raw : {}
  const items = Array.isArray(raw) ? raw : Array.isArray(rec.items) ? rec.items : Array.isArray(rec.workspaces) ? rec.workspaces : []
  const archivedIds = new Set<string>((Array.isArray(rec.archivedSessionIds) ? rec.archivedSessionIds : []).filter((x): x is string => typeof x === 'string'))
  const pinnedIds = new Set<string>((Array.isArray(rec.pinnedSessionIds) ? rec.pinnedSessionIds : []).filter((x): x is string => typeof x === 'string'))
  const projects: string[] = []
  const entries: Array<{ id: string; title: string; path: string }> = []
  const bySessionId = new Map<string, { id: string; title: string; path: string }>()
  const byPath = new Map<string, { id: string; title: string; path: string }>()
  for (const item of items) {
    if (!isRec(item)) continue
    const id = str(item.workspaceId) ?? str(item.id)
    const wsPath = str(item.path) ?? str(item.cwd) ?? ''
    const title = str(item.title) ?? str(item.name) ?? (wsPath ? pathBase(wsPath) : id ?? '')
    if (!id && !title) continue
    const entry = { id: id ?? title, title, path: wsPath }
    entries.push(entry)
    if (!projects.includes(title)) projects.push(title)
    if (wsPath) byPath.set(wsPath, entry)
    if (Array.isArray(item.sessionIds)) {
      for (const sid of item.sessionIds) if (typeof sid === 'string') bySessionId.set(sid, entry)
    }
  }
  return { projects, entries, bySessionId, byPath, archivedIds, pinnedIds }
}

export function normalizeSessions(raw: unknown, host: HostNode, ws: NormalizedWorkspaceData): SessionItem[] {
  const rec = isRec(raw) ? raw : {}
  const rows = Array.isArray(raw) ? raw : Array.isArray(rec.sessions) ? rec.sessions : Array.isArray(rec.items) ? rec.items : []
  const out: SessionItem[] = []
  for (const row of rows) {
    if (!isRec(row)) continue
    const id = str(row.sessionId) ?? str(row.id)
    if (!id) continue
    const proj = isRec(row.projections) && isRec(row.projections.values) ? row.projections.values : {}
    const cwd = str(row.cwd) ?? str(proj.cwd) ?? ''
    const matchedWs = ws.bySessionId.get(id) ?? (cwd ? ws.byPath.get(cwd) : undefined)
    const project = matchedWs?.title ?? (cwd ? pathBase(cwd) : host.name)
    const title = str(row.title) ?? str(proj.title) ?? str(proj.sessionTitle) ?? (cwd ? pathBase(cwd) : `会话 ${id.slice(0, 8)}`)
    const archived = ws.archivedIds.has(id) || row.archived === true
    const pinned = ws.pinnedIds.has(id) || row.pinned === true
    const running = row.running === true || row.status === 'running'
    const branch = str(row.branch) ?? str(proj.gitBranch) ?? str(proj.branch) ?? ''
    const modelObj = isRec(proj.model) ? proj.model : isRec(row.model) ? row.model : null
    const provider = str(row.provider) ?? str(modelObj?.provider)
    const model = str(row.model) ?? str(modelObj?.model)
    const effort = str(row.reasoningEffort) ?? str(modelObj?.reasoningEffort)
    out.push({
      id, title, hostId: host.id, hostName: host.name, isRemote: !host.isLocal,
      project, workspaceId: matchedWs?.id, cwd: cwd || matchedWs?.path || '',
      branch, status: archived ? 'archived' : running ? 'running' : 'idle',
      unread: false, pinned, archived, updatedLabel: formatRelativeTime(row.updatedAt),
      parentSessionId: str(row.parentSessionId), provider, model, effort,
      telemetry: { hostName: host.name, branch, mcpConnected: 0, backgroundJobs: running ? 1 : 0, tokPerSec: 0, cacheHitPct: 0, contextPct: 0, contextTokens: '' },
    })
  }
  return out
}

function schemasteryToField(key: string, node: unknown, secretKeys: ReadonlySet<string>, prefix: string): SchemaFieldDescriptor | null {
  if (!isRec(node)) return null
  const meta = isRec(node.meta) ? node.meta : {}
  const fullPath = prefix ? `${prefix}.${key}` : key
  const rawType = str(node.type) ?? 'string'
  const isSecret = secretKeys.has(fullPath) || meta.role === 'secret'
  const label = str(meta.title) ?? key
  const description = str(meta.description)
  const base = { key, label, description, defaultValue: meta.default }
  if (isSecret) return { ...base, type: 'secret' }
  if (rawType === 'boolean') return { ...base, type: 'boolean' }
  if (rawType === 'number' || rawType === 'natural' || rawType === 'integer') {
    return { ...base, type: 'number', min: num(meta.min), max: num(meta.max), step: num(meta.step) }
  }
  if (rawType === 'union' && Array.isArray(node.list)) {
    const options: SchemaSelectOption[] = node.list
      .filter((x): x is Rec => isRec(x) && x.type === 'const' && (typeof x.value === 'string' || typeof x.value === 'number'))
      .map((x) => ({ value: String(x.value), label: str(isRec(x.meta) ? x.meta.description : undefined) ?? String(x.value) }))
    if (options.length > 0) return { ...base, type: 'select', options }
  }
  if (rawType === 'array') {
    const innerType = isRec(node.inner) ? str(node.inner.type) : undefined
    return { ...base, type: 'array', itemType: innerType === 'number' ? 'number' : 'string' }
  }
  if (rawType === 'object' && isRec(node.dict)) {
    const fields = Object.entries(node.dict)
      .map(([k, v]) => schemasteryToField(k, v, secretKeys, fullPath))
      .filter((f): f is SchemaFieldDescriptor => f !== null)
    return { ...base, type: 'object', fields }
  }
  return { ...base, type: 'string' }
}

const EXCLUDED_NAMESPACES = new Set([
  'locale',
  'agent-default-model',
  'permission',
  'agent-preset-registry',
])

const HOST_NAMESPACE_META: Readonly<Record<string, { readonly title: string; readonly description: string }>> = {
  'mcp-manager': { title: 'MCP 工具服务', description: '配置本主机挂载的外部 MCP 工具服务器' },
  'bash-sandbox': { title: '命令执行沙箱', description: '限制 Agent 执行终端命令的超时与输出上限' },
  'pwsh-sandbox': { title: 'PowerShell 沙箱', description: '限制 Windows PowerShell 命令执行的超时与输出上限' },
  'agent-loop': { title: '运行轮次与限制', description: '控制单轮对话的最大步数与运行策略' },
  subagent: { title: '子智能体', description: '限制并发子任务数量与嵌套层级' },
  'subagent-model-selection-settings': { title: '子智能体模型选择', description: '配置子任务默认使用的模型与切换策略' },
  web: { title: '联网搜索与抓取', description: '配置默认网页搜索与正文抓取服务' },
  'web-deepseek-api': { title: '网页抓取服务 (DeepSeek)', description: '配置 DeepSeek 网页正文抓取接口参数' },
  'web-search-deepseek': { title: '联网搜索服务 (DeepSeek)', description: '配置 DeepSeek 网页搜索接口与结果上限' },
  'session-log-deepseek': { title: '会话日志归档', description: '控制本主机历史会话日志的记录与保留策略' },
}

function isExcludedNamespace(ns: string, view: Rec, schemaMeta: Rec): boolean {
  if (view.autoGenerate === false || schemaMeta.autoGenerate === false) return true
  if (isRec(view.meta) && view.meta.autoGenerate === false) return true
  if (EXCLUDED_NAMESPACES.has(ns)) return true
  return ns.startsWith('ui-') || ns.startsWith('llm-')
}

export function normalizeSettingsDescribe(raw: unknown): SettingsNamespaceSchema[] {
  const list = isRec(raw) && Array.isArray(raw.namespaces) ? raw.namespaces : Array.isArray(raw) ? raw : []
  const out: SettingsNamespaceSchema[] = []
  for (const view of list) {
    if (!isRec(view)) continue
    const ns = str(view.ns) ?? str(view.namespace)
    if (!ns) continue
    const schemaObj = isRec(view.schema) ? view.schema : {}
    const meta = isRec(schemaObj.meta) ? schemaObj.meta : {}
    if (isExcludedNamespace(ns, view, meta)) continue
    const secretKeys = new Set<string>()
    if (Array.isArray(view.secrets)) {
      for (const s of view.secrets) if (isRec(s) && Array.isArray(s.path)) secretKeys.add(s.path.join('.'))
    }
    const dict = isRec(schemaObj.dict) ? schemaObj.dict : isRec(schemaObj.properties) ? schemaObj.properties : {}
    const fields = Object.entries(dict)
      .map(([k, v]) => schemasteryToField(k, v, secretKeys, ''))
      .filter((f): f is SchemaFieldDescriptor => f !== null)
    const mapped = HOST_NAMESPACE_META[ns]
    out.push({
      namespace: ns,
      title: mapped?.title ?? str(meta.title) ?? ns,
      description: mapped?.description ?? str(meta.description) ?? '',
      fields,
      values: isRec(view.value) ? { ...view.value } : {},
    })
  }
  return out
}

export function normalizeMcpStatus(raw: unknown): McpServerSummary[] {
  const rows = Array.isArray(raw) ? raw : isRec(raw) && Array.isArray(raw.servers) ? raw.servers : []
  const out: McpServerSummary[] = []
  for (const row of rows) {
    if (!isRec(row)) continue
    const name = str(row.name)
    if (!name) continue
    const stObj = isRec(row.status) ? row.status : {}
    const rawState = str(row.status) ?? str(stObj.state) ?? 'stopped'
    const status: McpServerSummary['status'] =
      rawState === 'connected' || rawState === 'ready' ? 'connected'
        : rawState === 'connecting' || rawState === 'reconnecting' || rawState === 'starting' ? 'connecting'
          : rawState === 'failed' || rawState === 'error' ? 'error' : 'stopped'
    const toolsCount = num(row.toolsCount) ?? num(stObj.toolsCount) ?? (Array.isArray(stObj.tools) ? stObj.tools.length : undefined)
    const error = str(stObj.lastError) ?? str(stObj.error) ?? str(row.error)
    out.push({ name, status, toolsCount, error })
  }
  return out
}
