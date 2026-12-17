import assert from 'node:assert/strict'
import test from 'node:test'
import {
  mergePathEntries,
  resolveHostCommandEnv,
} from '../src/host-runtime-env.ts'

test('resolveHostCommandEnv merges PATH even when base env uses Windows Path casing', async () => {
  const merged = await resolveHostCommandEnv({
    baseEnv: { Path: 'C:\\Windows;C:\\Tools', HOME: 'C:\\Users\\dev' },
    userShellPathResolver: async () => '/opt/user/bin:/usr/bin',
  })
  assert.equal(
    merged.PATH,
    mergePathEntries('/opt/user/bin:/usr/bin', 'C:\\Windows;C:\\Tools'),
  )
  assert.equal(merged.Path, undefined)
  assert.equal(merged.HOME, 'C:\\Users\\dev')
})

test('resolveHostCommandEnv preserves an explicit extraEnv PATH override', async () => {
  const merged = await resolveHostCommandEnv({
    baseEnv: { Path: 'C:\\Windows' },
    extraEnv: { Path: 'C:\\Override' },
    userShellPathResolver: async () => '/opt/user/bin',
  })
  assert.equal(merged.PATH, 'C:\\Override')
  assert.equal(merged.Path, undefined)
})

test('resolveHostCommandEnv falls back to base PATH when user shell probe fails', async () => {
  const merged = await resolveHostCommandEnv({
    baseEnv: { Path: 'C:\\Windows' },
    userShellPathResolver: async () => undefined,
  })
  assert.equal(merged.PATH, 'C:\\Windows')
})
