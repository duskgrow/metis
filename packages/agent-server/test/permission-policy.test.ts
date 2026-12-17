import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyAcpPermissionRequest,
  decideAcpPermission,
  legacyHostPermissionModeFromAcpMode,
  parseHostPermissionMode,
} from '../src/permission-policy.ts'

test('parses canonical Metis permission modes and legacy engine mode values', () => {
  assert.equal(parseHostPermissionMode('plan'), 'plan')
  assert.equal(parseHostPermissionMode('auto-edit'), 'auto-edit')
  assert.equal(parseHostPermissionMode('full-access'), 'full-access')
  assert.equal(parseHostPermissionMode('bogus'), undefined)

  assert.equal(legacyHostPermissionModeFromAcpMode('auto'), 'full-access')
  assert.equal(legacyHostPermissionModeFromAcpMode('accept-edits'), 'auto-edit')
  assert.equal(legacyHostPermissionModeFromAcpMode('default'), 'default')
  assert.equal(legacyHostPermissionModeFromAcpMode('bypassPermissions'), 'full-access')
})

test('classifies ACP permission requests by tool kind, name, and title', () => {
  assert.equal(
    classifyAcpPermissionRequest({
      toolKind: 'execute',
      toolName: 'run_command',
      title: 'Run rg',
      raw: {},
    }),
    'command',
  )
  assert.equal(
    classifyAcpPermissionRequest({
      toolKind: 'edit',
      toolName: 'edit_file',
      title: 'Edit file',
      raw: {},
    }),
    'edit',
  )
  assert.equal(
    classifyAcpPermissionRequest({
      toolKind: 'read',
      toolName: 'read_file',
      title: 'File x',
      raw: {},
    }),
    'read',
  )
  assert.equal(
    classifyAcpPermissionRequest({
      title: 'Run git status',
      raw: { toolCall: { name: 'run_command', kind: 'execute' } },
    }),
    'command',
  )
  assert.equal(
    classifyAcpPermissionRequest({
      title: 'Write file',
      raw: {},
    }),
    'edit',
  )
  assert.equal(classifyAcpPermissionRequest({ raw: {} }), 'other')
})

test('Metis owns allow/ask/deny decisions for each permission mode', () => {
  assert.equal(decideAcpPermission('default', 'edit'), 'ask')
  assert.equal(decideAcpPermission('default', 'command'), 'ask')
  assert.equal(decideAcpPermission('default', 'read'), 'allow')
  assert.equal(decideAcpPermission('default', 'other'), 'ask')

  assert.equal(decideAcpPermission('auto-edit', 'edit'), 'allow')
  assert.equal(decideAcpPermission('auto-edit', 'command'), 'ask')
  assert.equal(decideAcpPermission('auto-edit', 'read'), 'allow')
  assert.equal(decideAcpPermission('auto-edit', 'other'), 'ask')

  assert.equal(decideAcpPermission('plan', 'edit'), 'deny')
  assert.equal(decideAcpPermission('plan', 'command'), 'ask')
  assert.equal(decideAcpPermission('plan', 'read'), 'allow')

  assert.equal(decideAcpPermission('full-access', 'edit'), 'allow')
  assert.equal(decideAcpPermission('full-access', 'command'), 'allow')
  assert.equal(decideAcpPermission('full-access', 'other'), 'allow')
})
