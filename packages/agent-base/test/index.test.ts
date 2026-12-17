import assert from 'node:assert/strict'
import test from 'node:test'
import {
  apply,
  permissionModeFromPreset,
  toolRequiresMetisApproval,
} from '../src/index.ts'

test('maps DSH presets including legacy upstream names to Metis modes', () => {
  assert.equal(permissionModeFromPreset('plan'), 'plan')
  assert.equal(permissionModeFromPreset('read-only'), 'plan')
  assert.equal(permissionModeFromPreset('default'), 'default')
  assert.equal(permissionModeFromPreset('workspace-write'), 'default')
  assert.equal(permissionModeFromPreset('auto-edit'), 'auto-edit')
  assert.equal(permissionModeFromPreset('full-access'), 'full-access')
  assert.equal(permissionModeFromPreset('danger-full-access'), 'full-access')
  assert.equal(permissionModeFromPreset('custom'), undefined)
})

test('maps permission modes to mutating tool approval requirements', () => {
  assert.equal(toolRequiresMetisApproval('default', 'zsh'), true)
  assert.equal(toolRequiresMetisApproval('default', 'write'), true)
  assert.equal(toolRequiresMetisApproval('default', 'edit'), true)
  assert.equal(toolRequiresMetisApproval('default', 'apply_patch'), true)
  assert.equal(toolRequiresMetisApproval('default', 'read'), false)
  assert.equal(toolRequiresMetisApproval('auto-edit', 'zsh'), true)
  assert.equal(toolRequiresMetisApproval('auto-edit', 'write'), false)
  assert.equal(toolRequiresMetisApproval('auto-edit', 'apply_patch'), false)
  assert.equal(toolRequiresMetisApproval('plan', 'zsh'), false)
  assert.equal(toolRequiresMetisApproval('full-access', 'write'), false)
  assert.equal(toolRequiresMetisApproval('full-access', 'zsh'), false)
  assert.equal(toolRequiresMetisApproval(undefined, 'write'), false)
})

test('pre-execute gate asks for tools allowed by the active preset mode', async () => {
  let currentPreset = 'default'
  let listener:
    | ((
        exec: { readonly name: string; readonly agent?: { readonly session?: unknown }; readonly parent?: unknown },
        next: () => Promise<{ readonly kind: string }>,
      ) => Promise<{ readonly kind: string }>)
    | undefined
  const ctx = {
    inject(names: readonly string[], callback: (scope: Record<string, unknown>) => void) {
      if (names.includes('tools')) {
        callback({
          permissionPresets: { current: () => currentPreset },
          on: (_event: string, handler: typeof listener) => {
            listener = handler
            return () => {}
          },
        })
      }
    },
  }
  apply(ctx)
  assert.ok(listener)
  const exec = (name: string, parent?: unknown) => ({
    name,
    agent: { session: {} },
    ...(parent === undefined ? {} : { parent }),
  })
  const allowNext = async () => ({ kind: 'allow' as const })

  currentPreset = 'plan'
  assert.deepEqual(await listener(exec('write'), allowNext), { kind: 'allow' })

  currentPreset = 'default'
  const writeAsk = await listener(exec('write'), allowNext)
  assert.equal(writeAsk.kind, 'ask')
  assert.match((writeAsk as { reason?: string }).reason ?? '', /default/)

  assert.equal((await listener(exec('read'), allowNext)).kind, 'allow')
  assert.equal((await listener(exec('zsh'), allowNext)).kind, 'ask')
  assert.equal(
    (await listener(exec('run_code', undefined), allowNext)).kind,
    'allow',
  )
  assert.equal(
    (await listener(exec('zsh', Symbol('parent')), allowNext)).kind,
    'ask',
  )

  currentPreset = 'auto-edit'
  assert.equal((await listener(exec('write'), allowNext)).kind, 'allow')
  assert.equal((await listener(exec('zsh'), allowNext)).kind, 'ask')

  currentPreset = 'full-access'
  assert.equal((await listener(exec('write'), allowNext)).kind, 'allow')
  assert.equal((await listener(exec('zsh'), allowNext)).kind, 'allow')

  currentPreset = 'default'
  assert.equal(
    (await listener(exec('write'), async () => ({ kind: 'deny' }))).kind,
    'deny',
  )
})
