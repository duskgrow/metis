import type { SettingsNamespaceSchema } from './types'

export function buildNodeSettingsSchemas(nodeId: string): SettingsNamespaceSchema[] {
  const isLocal = nodeId === 'local'
  return [
    {
      namespace: 'agent',
      title: 'Agent 运行时',
      description: '配置默认推理模型、思考深度与上下文自动压缩阈值。',
      fields: [
        {
          key: 'defaultModel',
          label: '默认模型',
          type: 'select',
          description: '新建会话时使用的主推理模型。',
          defaultValue: 'claude-sonnet-4-6',
          options: [
            { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', description: 'Anthropic 工程推理模型' },
            { value: 'gpt-5.4-codex', label: 'GPT-5.4 Codex', description: 'OpenAI 深度代码模型' },
            { value: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', description: 'Google 长上下文模型' },
            { value: 'kimi-k2', label: 'Kimi K2', description: 'Kimi 通用推理模型' },
            { value: 'deepseek-v3', label: 'DeepSeek V3', description: 'DeepSeek 标准对话模型' },
          ],
        },
        {
          key: 'reasoningEffort',
          label: '推理深度',
          type: 'select',
          defaultValue: 'high',
          options: [
            { value: 'low', label: '低 (Low)' },
            { value: 'medium', label: '中 (Medium)' },
            { value: 'high', label: '高 (High)' },
          ],
        },
        {
          key: 'maxContextPct',
          label: '自动压缩阈值 (%)',
          type: 'number',
          description: '上下文占用超过此百分比后触发摘要压缩。',
          defaultValue: 82,
          min: 50,
          max: 95,
          step: 1,
        },
        {
          key: 'streamReasoning',
          label: '流式展示推理过程',
          type: 'boolean',
          defaultValue: true,
        },
        {
          key: 'retryPolicy',
          label: '重连与退避策略',
          type: 'object',
          description: '工具或模型接口抖动时的自动退避参数。',
          fields: [
            { key: 'maxRetries', label: '最大重试次数', type: 'number', defaultValue: 3, min: 0, max: 10 },
            { key: 'baseDelayMs', label: '基础退避 (ms)', type: 'number', defaultValue: 800, min: 100, max: 10000 },
          ],
        },
      ],
      values: {
        defaultModel: isLocal ? 'claude-sonnet-4-6' : 'gpt-5.4-codex',
        reasoningEffort: isLocal ? 'high' : 'medium',
        maxContextPct: 82,
        streamReasoning: true,
        retryPolicy: { maxRetries: 3, baseDelayMs: 800 },
      },
    },
    {
      namespace: 'permissions',
      title: '权限与审批策略',
      description: '控制命令执行预设、危险命令拦截列表与目录写入边界。',
      fields: [
        {
          key: 'preset',
          label: '默认权限预设',
          type: 'select',
          defaultValue: 'default',
          options: [
            { value: 'plan', label: 'Plan（只读规划）' },
            { value: 'default', label: 'Default（写入与高危需审批）' },
            { value: 'auto-edit', label: 'Auto-Edit（自动改文件，命令需审批）' },
            { value: 'full-access', label: 'Full-Access（完全放行，慎用）' },
          ],
        },
        {
          key: 'requireApprovalForDestructive',
          label: '高危命令强制审批',
          type: 'boolean',
          description: '对 git reset --hard / rm -rf 等不可逆命令始终拦截。',
          defaultValue: true,
        },
        {
          key: 'allowedCommands',
          label: '免审批命令白名单',
          type: 'array',
          itemType: 'string',
          description: '按前缀匹配的只读或测试命令。',
          defaultValue: ['git status', 'git diff', 'pnpm test'],
        },
      ],
      values: {
        preset: isLocal ? 'auto-edit' : 'default',
        requireApprovalForDestructive: true,
        allowedCommands: ['git status', 'git diff', 'pnpm run ci:checks'],
      },
    },
    {
      namespace: 'mcp',
      title: 'MCP 工具服务',
      description: '管理当前宿主节点挂载的 Model Context Protocol 服务。',
      fields: [
        {
          key: 'autoConnect',
          label: '节点启动时自动连接 MCP',
          type: 'boolean',
          defaultValue: true,
        },
        {
          key: 'requestTimeoutMs',
          label: '单次调用超时 (ms)',
          type: 'number',
          defaultValue: 30000,
          min: 5000,
          max: 120000,
          step: 1000,
        },
        {
          key: 'enabledServers',
          label: '已启用服务列表',
          type: 'array',
          itemType: 'string',
          defaultValue: ['filesystem', 'git-inspect', 'postgres-readonly'],
        },
      ],
      values: {
        autoConnect: true,
        requestTimeoutMs: 30000,
        enabledServers: isLocal
          ? ['filesystem', 'git-inspect', 'playwright-visual']
          : ['filesystem', 'git-inspect'],
      },
    },
    {
      namespace: 'plugin.web-search',
      title: '插件：Web Search',
      description: '联网检索与文档抓取插件（支持自定义端点与密钥隔离）。',
      fields: [
        {
          key: 'enabled',
          label: '启用联网检索',
          type: 'boolean',
          defaultValue: true,
        },
        {
          key: 'endpoint',
          label: '检索服务地址',
          type: 'string',
          placeholder: 'https://api.search.metis.dev/v1',
          defaultValue: 'https://api.search.metis.dev/v1',
        },
        {
          key: 'apiKey',
          label: 'API Secret Token',
          type: 'secret',
          description: '仅保存在宿主本地密钥库，界面脱敏显示。',
          placeholder: 'sk-••••••••',
        },
        {
          key: 'maxResults',
          label: '单次返回条数',
          type: 'number',
          defaultValue: 6,
          min: 1,
          max: 20,
        },
      ],
      values: {
        enabled: true,
        endpoint: 'https://api.search.metis.dev/v1',
        apiKey: '••••••••••••8f2a',
        maxResults: 6,
      },
    },
  ]
}

export function buildAllNodeSettings(): Record<string, SettingsNamespaceSchema[]> {
  return {
    local: buildNodeSettingsSchemas('local'),
    'nix-home': buildNodeSettingsSchemas('nix-home'),
  }
}
