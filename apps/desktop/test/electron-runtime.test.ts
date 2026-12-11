import assert from 'node:assert/strict'
import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { ELECTRON_TARGET_VERSION, probeNativeRuntime } from '@metis/dsh-adapter'

const testDir = dirname(fileURLToPath(import.meta.url))
const desktopPkgPath = resolve(testDir, '..', 'package.json')

test('pinned Electron binary runs ELECTRON_RUN_AS_NODE and passes node-addon-require-builtin probe', () => {
  const explicitServerExec = process.env.METIS_LOCAL_SERVER_EXECUTABLE?.trim()
  if (explicitServerExec) {
    assert.equal(existsSync(explicitServerExec), true, `METIS_LOCAL_SERVER_EXECUTABLE missing at ${explicitServerExec}`)
    const isPlainNode = /^node(?:\.exe)?$/i.test(explicitServerExec.split(/[\\/]/).pop() ?? '')
    const output = probeNativeRuntime(realpathSync(explicitServerExec), {
      useElectronRunAsNode: !isPlainNode,
    })
    assert.equal(output.loaderType, 'object')
    assert.ok(output.abi)
    return
  }

  const desktopReq = createRequire(desktopPkgPath)
  const rawElectronPath = process.env.METIS_ELECTRON_EXECUTABLE || (desktopReq('electron') as string)
  assert.equal(typeof rawElectronPath, 'string', 'Expected electron binary path')
  assert.equal(
    existsSync(rawElectronPath),
    true,
    `Electron binary missing at ${rawElectronPath}. Run pnpm install with build scripts enabled.`,
  )
  const electronPath = realpathSync(rawElectronPath)

  const output = probeNativeRuntime(electronPath, { useElectronRunAsNode: true })
  if (!process.env.METIS_ELECTRON_EXECUTABLE) {
    assert.equal(output.electron, ELECTRON_TARGET_VERSION)
  }
  assert.equal(output.loaderType, 'object')
  assert.ok(output.abi)
})
