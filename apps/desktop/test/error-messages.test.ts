import assert from 'node:assert/strict'
import test from 'node:test'
import { formatUserError } from '../renderer/bridge/error-messages.ts'

const WRITER_HELD_MESSAGE =
  '该会话正被另一个 Metis 服务进程占用，无法同时写入；请关闭重复的本地服务实例，或从原主机窗口继续操作。'

test('formatUserError maps session/writer-held and active write handle ownership errors to friendly Chinese message', () => {
  assert.equal(
    formatUserError('session "sess-abc-123" is already owned by an active write handle'),
    WRITER_HELD_MESSAGE,
  )
  assert.equal(
    formatUserError('RpcError: session "401" is already owned by an active write handle'),
    WRITER_HELD_MESSAGE,
  )
  assert.equal(
    formatUserError('session/writer-held'),
    WRITER_HELD_MESSAGE,
  )
  assert.equal(
    formatUserError('Error: [SESSION/WRITER-HELD] failed to acquire write handle'),
    WRITER_HELD_MESSAGE,
  )
  assert.equal(
    formatUserError('SessionAlreadyOwnedError: cannot open writer'),
    WRITER_HELD_MESSAGE,
  )
})

test('formatUserError preserves existing rules and cleans fallback errors', () => {
  assert.equal(
    formatUserError('workspace/session-active'),
    '该会话正在运行，请先停止后再归档。',
  )
  assert.equal(
    formatUserError("Error invoking remote method 'session:send': RpcError: custom failure"),
    'custom failure',
  )
  assert.equal(formatUserError(null), '操作失败，请稍后重试。')
  assert.equal(formatUserError('   '), '操作失败，请稍后重试。')
  assert.equal(
    formatUserError('SUBAGENT_NOT_CANCELLABLE'),
    '当前外部引擎子会话不支持单独停止，请停止父会话或等待其自然完成。',
  )
  assert.equal(
    formatUserError('ACP subagent sessions are read-only'),
    '外部引擎子会话为只读视图，请在父会话中继续对话。',
  )
  assert.equal(
    formatUserError('session "9c5b8f4c-76cd-4db6-b0ae-3065a563caf9" is owned by subagent routing'),
    '当前会话由子代理路由托管，无法直接绑定主机终端，请切换到父会话或普通会话后重试。',
  )
  assert.equal(
    formatUserError('TERMINAL_SESSION_UNAVAILABLE'),
    '当前工作区尚无可用的宿主会话，请先在该工作区发起一条对话后再打开终端。',
  )
})

test('formatUserError maps Hub/Node session 401 errors to session-auth message and only provider errors to API key hint', () => {
  const SESSION_AUTH_MESSAGE = '节点会话认证已过期，正在重新验证连接，请稍后重试。'
  const PROVIDER_KEY_MESSAGE = '当前尚未配置可用模型或 API Key，请先在「设置 → 模型」中完成配置。'

  assert.equal(formatUserError('SESSION_AUTH_EXPIRED'), SESSION_AUTH_MESSAGE)
  assert.equal(formatUserError('HUB_AUTH_EXPIRED'), SESSION_AUTH_MESSAGE)
  assert.equal(
    formatUserError('dsh-adapter: fetchJson(/api/metis/sessions) failed on node "hub:gpu" with HTTP 401: unauthorized'),
    SESSION_AUTH_MESSAGE,
  )
  assert.equal(
    formatUserError('metis-client: Hub listNodes failed with HTTP 401'),
    SESSION_AUTH_MESSAGE,
  )
  assert.equal(
    formatUserError('HTTP 401 Unauthorized'),
    SESSION_AUTH_MESSAGE,
  )

  assert.equal(formatUserError('PROVIDER_API_KEY'), PROVIDER_KEY_MESSAGE)
  assert.equal(
    formatUserError('HTTP 401 Unauthorized: invalid_api_key'),
    PROVIDER_KEY_MESSAGE,
  )
  assert.equal(
    formatUserError('Provider DeepSeek returned 401 unauthorized'),
    PROVIDER_KEY_MESSAGE,
  )
  assert.equal(
    formatUserError('Session has no provider/model configured'),
    PROVIDER_KEY_MESSAGE,
  )
})
