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
})
