const ERROR_RULES: ReadonlyArray<{
  readonly match: RegExp
  readonly message: string
}> = [
  {
    match: /directoryPicker\.pick\s+needs\s+the\s+native\s+capability|REMOTE_BROWSE_REQUIRED/i,
    message: '无法调用系统文件夹选择窗，请通过目录浏览选择项目路径。',
  },
  {
    match: /contains characters no HTTP header can carry|INVALID_CREDENTIAL/i,
    message: 'API Key 包含换行、空格或非法字符，请重新粘贴纯密钥文本。',
  },
  {
    match: /session\/writer-held|already\s+owned\s+by\s+an\s+active\s+write\s+handle|SessionAlreadyOwnedError/i,
    message: '该会话正被另一个 Metis 服务进程占用，无法同时写入；请关闭重复的本地服务实例，或从原主机窗口继续操作。',
  },
  {
    match: /\bSESSION_AUTH_EXPIRED\b|\bHUB_AUTH_EXPIRED\b/i,
    message: '节点会话认证已过期，正在重新验证连接，请稍后重试。',
  },
  {
    match: /\bPROVIDER_API_KEY\b|has\s+no\s+provider\/model|no\s+provider\/model|MISSING_CREDENTIAL|invalid[\s_-]*api[\s_-]*key|incorrect\s+api[\s_-]*key|api[\s_-]*key|authentication_error|(?:provider|model|llm|openai|anthropic|deepseek|gemini).{0,40}\b(?:401|unauthorized)\b|\b(?:401|unauthorized)\b.{0,40}(?:provider|model|llm|credential)/i,
    message: '当前尚未配置可用模型或 API Key，请先在「设置 → 模型」中完成配置。',
  },
  {
    match: /\bHTTP\s+401\b|\b401\s+Unauthorized\b|auth\s+exchange\s+failed\s*\(401\)|Hub\s+(?:login|listNodes)\s+failed\s*\(?401\)?/i,
    message: '节点会话认证已过期，正在重新验证连接，请稍后重试。',
  },
  {
    match: /workspace\/not-found/i,
    message: '未找到对应项目目录，请重新添加项目工作区。',
  },
  {
    match: /NODE_NOT_FOUND|NODE_OFFLINE|not_connected|ECONNREFUSED/i,
    message: '当前主机未连接，请检查主机状态后重试。',
  },
  {
    match: /workspace\/session-active|session-active/i,
    message: '该会话正在运行，请先停止后再归档。',
  },
  {
    match: /SUBAGENT_NOT_CANCELLABLE|does not support cancellation/i,
    message: '当前外部引擎子会话不支持单独停止，请停止父会话或等待其自然完成。',
  },
  {
    match: /SUBAGENT_READ_ONLY|subagent sessions are read-only/i,
    message: '外部引擎子会话为只读视图，请在父会话中继续对话。',
  },
  {
    match: /GIT_NOT_FOUND|could not find the `git` executable/i,
    message: '远程主机未在 PATH 中找到 git 可执行文件，请检查主机 Git 安装与环境配置。',
  },
  {
    match: /GIT_DUBIOUS_OWNERSHIP|detected dubious ownership/i,
    message: 'Git 因目录所有权校验拒绝访问该仓库，请在目标主机执行 `git config --global --add safe.directory <目录>` 后重试。',
  },
  {
    match: /ARTIFACT_TOO_LARGE|PAYLOAD_TOO_LARGE|\bHTTP\s+413\b/i,
    message: '产物文件体积超出预览上限，无法直接读取。',
  },
]

const PREFIX_PATTERNS: readonly RegExp[] = [
  /^Error invoking remote method ['"][^'"]+['"]:\s*/i,
  /^(?:RpcError|RemoteError|IpcError|TypeError|Error):\s*/i,
  /^(?:Invoke failed|Request failed):\s*/i,
]

function cleanFallback(raw: string): string {
  const withoutStack = raw.split(/\r?\n\s+at\s+/)[0] ?? raw
  let text = withoutStack.replace(/\s+/g, ' ').trim()
  for (let i = 0; i < 3; i += 1) {
    let changed = false
    for (const pat of PREFIX_PATTERNS) {
      const next = text.replace(pat, '').trim()
      if (next !== text) {
        text = next
        changed = true
      }
    }
    if (!changed) break
  }
  if (!text) return '操作失败，请稍后重试。'
  return text.length > 180 ? `${text.slice(0, 179)}…` : text
}

export interface FormatUserErrorOptions {
  readonly source?: 'hub' | 'node' | 'provider'
}

export function formatUserError(raw?: string | null, options?: FormatUserErrorOptions): string {
  if (typeof raw !== 'string' || !raw.trim()) return '操作失败，请稍后重试。'
  const text = raw.trim()
  if (
    options?.source === 'provider'
    && /\b(?:401|unauthorized)\b/i.test(text)
    && !/\b(?:SESSION_AUTH_EXPIRED|HUB_AUTH_EXPIRED)\b|dsh-adapter:|metis-client:|\/api\/hub\//i.test(text)
  ) {
    return '当前尚未配置可用模型或 API Key，请先在「设置 → 模型」中完成配置。'
  }
  for (const rule of ERROR_RULES) {
    if (rule.match.test(text)) return rule.message
  }
  return cleanFallback(text)
}
