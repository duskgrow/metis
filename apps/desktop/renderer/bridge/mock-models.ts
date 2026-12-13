import type { ConfigurableProviderInfo, McpServerSummary, ModelCatalogEntry } from './types'

export function buildMockModelCatalog(): ModelCatalogEntry[] {
  return [
    {
      id: 'claude-sonnet-4-6',
      provider: 'anthropic',
      providerName: 'Anthropic',
      displayName: 'Claude Sonnet 4.6',
      contextWindow: 200000,
      supportsTools: true,
      supportsVision: true,
      configured: true,
      reasoning: {
        kind: 'levels',
        defaultLevel: 'high',
        levels: [
          { id: 'low', label: 'low', fullLabel: 'Low — 快速响应' },
          { id: 'medium', label: 'medium', fullLabel: 'Medium — 日常开发均衡' },
          { id: 'high', label: 'high', fullLabel: 'High — 推荐工程推理', hint: 'recommended' },
          { id: 'max', label: 'max', fullLabel: 'Max — 深度复杂重构', hint: 'intensive' },
        ],
      },
    },
    {
      id: 'gpt-5.4-codex',
      provider: 'openai',
      providerName: 'OpenAI',
      displayName: 'GPT-5.4 Codex',
      contextWindow: 256000,
      supportsTools: true,
      supportsVision: true,
      configured: true,
      reasoning: {
        kind: 'levels',
        defaultLevel: 'high',
        levels: [
          { id: 'minimal', label: 'minimal', fullLabel: 'Minimal — 极速补全' },
          { id: 'low', label: 'low', fullLabel: 'Low — 轻量推理' },
          { id: 'medium', label: 'medium', fullLabel: 'Medium — 标准编码' },
          { id: 'high', label: 'high', fullLabel: 'High — 推荐深度推理', hint: 'recommended' },
          { id: 'xhigh', label: 'xhigh', fullLabel: 'XHigh — 复杂系统攻坚', hint: 'intensive' },
        ],
      },
    },
    {
      id: 'gemini-2.5-pro',
      provider: 'google',
      providerName: 'Google',
      displayName: 'Gemini 2.5 Pro',
      contextWindow: 1000000,
      supportsTools: true,
      supportsVision: true,
      configured: true,
      reasoning: { kind: 'toggle', defaultEnabled: true, label: 'thinking' },
    },
    {
      id: 'kimi-k2',
      provider: 'kimi',
      providerName: 'Kimi',
      displayName: 'Kimi K2',
      contextWindow: 128000,
      supportsTools: true,
      supportsVision: false,
      configured: false,
      reasoning: {
        kind: 'levels',
        defaultLevel: 'medium',
        levels: [
          { id: 'low', label: 'low', fullLabel: 'Low — 快速回答' },
          { id: 'medium', label: 'medium', fullLabel: 'Medium — 推荐推理', hint: 'recommended' },
          { id: 'high', label: 'high', fullLabel: 'High — 深度推理' },
        ],
      },
    },
    {
      id: 'deepseek-v3',
      provider: 'deepseek',
      providerName: 'DeepSeek',
      displayName: 'DeepSeek V3',
      contextWindow: 128000,
      supportsTools: true,
      supportsVision: false,
      configured: false,
      reasoning: { kind: 'none' },
    },
  ]
}

export function buildMockProviders(): ConfigurableProviderInfo[] {
  return [
    {
      provider: 'anthropic',
      displayName: 'Anthropic',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'anthropic'],
      apiKeyRef: 'ANTHROPIC_API_KEY',
      hasKey: true,
      defaultBaseURL: 'https://api.anthropic.com',
      models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
    },
    {
      provider: 'openai',
      displayName: 'OpenAI',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'openai'],
      apiKeyRef: 'OPENAI_API_KEY',
      hasKey: true,
      defaultBaseURL: 'https://api.openai.com/v1',
      models: [{ id: 'gpt-5.4-codex', name: 'GPT-5.4 Codex' }],
    },
    {
      provider: 'google',
      displayName: 'Google',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'google'],
      apiKeyRef: 'GEMINI_API_KEY',
      hasKey: true,
      defaultBaseURL: 'https://generativelanguage.googleapis.com',
      models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
    },
    {
      provider: 'kimi',
      displayName: 'Kimi',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'kimi'],
      apiKeyRef: 'MOONSHOT_API_KEY',
      hasKey: false,
      defaultBaseURL: 'https://api.moonshot.cn/v1',
      models: [{ id: 'kimi-k2', name: 'Kimi K2' }],
    },
    {
      provider: 'deepseek',
      displayName: 'DeepSeek',
      settingsNs: 'llm-deepseek',
      settingsPath: [],
      apiKeyRef: 'DEEPSEEK_API_KEY',
      hasKey: false,
      defaultBaseURL: 'https://api.deepseek.com',
      models: [{ id: 'deepseek-v3', name: 'DeepSeek V3' }],
    },
  ]
}

export function buildMockMcpServers(nodeId: string): McpServerSummary[] {
  const base: McpServerSummary[] = [
    { name: 'filesystem', status: 'connected', toolsCount: 11 },
    { name: 'git-inspect', status: 'connected', toolsCount: 6 },
  ]
  if (nodeId === 'local') base.push({ name: 'playwright-visual', status: 'connected', toolsCount: 8 })
  return base
}
