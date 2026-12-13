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
          { id: 'low', label: 'low' },
          { id: 'medium', label: 'medium' },
          { id: 'high', label: 'high' },
          { id: 'max', label: 'max' },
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
          { id: 'minimal', label: 'minimal' },
          { id: 'low', label: 'low' },
          { id: 'medium', label: 'medium' },
          { id: 'high', label: 'high' },
          { id: 'xhigh', label: 'xhigh' },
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
        levels: [
          { id: 'low', label: 'low' },
          { id: 'medium', label: 'medium' },
          { id: 'high', label: 'high' },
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
