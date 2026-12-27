import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
  type MetisEnvSettingsResponse,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { EnvSettingsStore } from '../src/env-settings.ts'
import {
  MAX_CONFIG_TOOL_JSON_BYTES,
  MetisConfigService,
  buildUnifiedTextDiff,
} from '../src/metis-config-service.ts'
import { ProjectEnvResolver } from '../src/project-env-resolver.ts'
import { MetisRoleRegistry } from '../src/roles.ts'

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function createHarness(
  root: string,
  options?: { readonly now?: () => number },
): {
  readonly roleRegistry: MetisRoleRegistry
  readonly envSettingsStore: EnvSettingsStore
  readonly projectEnvResolver: ProjectEnvResolver
  readonly service: MetisConfigService
  readonly getMutationCount: () => number
} {
  const metisHome = join(root, 'metis-home')
  const roleRegistry = new MetisRoleRegistry({
    rolesDir: join(metisHome, 'roles'),
    hostConfigDir: join(metisHome, 'host'),
  })
  const envSettingsStore = new EnvSettingsStore({ metisHome })
  const projectEnvResolver = new ProjectEnvResolver({
    envSettingsStore,
    baseHostEnv: {
      PATH: '/usr/bin:/bin',
      SHELL: '/bin/bash',
      SUPER_SECRET_TOKEN: 'sk-live-do-not-leak-99999',
      DIRENV_DIFF: 'eJz-secret-direnv-diff-payload',
    },
    pathExists: (candidate) => candidate === '/bin/bash' || candidate === '/bin/zsh',
    probeDirenvBinary: async () => ({
      available: true,
      binaryPath: '/usr/bin/direnv',
      version: '2.34.0',
    }),
    findNearestEnvrc: async () => undefined,
  })

  let mutationCount = 0
  const service = new MetisConfigService({
    roleRegistry,
    envSettingsStore,
    projectEnvResolver,
    onConfigMutated: () => {
      mutationCount += 1
    },
    ...(options?.now ? { now: options.now } : {}),
  })

  return {
    roleRegistry,
    envSettingsStore,
    projectEnvResolver,
    service,
    getMutationCount: () => mutationCount,
  }
}

describe('buildUnifiedTextDiff', () => {
  it('generates clean unified diffs for create, edit, delete, no-op, and line truncation', () => {
    const created = buildUnifiedTextDiff('', 'line 1\nline 2\n', 'roles/custom.md')
    assert.ok(created.includes('--- a/roles/custom.md'))
    assert.ok(created.includes('+++ b/roles/custom.md'))
    assert.ok(created.includes('+line 1'))
    assert.ok(created.includes('+line 2'))

    const edited = buildUnifiedTextDiff(
      'a\nb\nc\nd\ne\nf\n',
      'a\nb\nC_MOD\nd\ne\nf\n',
      'config.json',
    )
    assert.ok(edited.includes('-c'))
    assert.ok(edited.includes('+C_MOD'))
    assert.ok(edited.includes('@@ -'))

    const deleted = buildUnifiedTextDiff('old 1\nold 2\n', '', 'roles/old.md')
    assert.ok(deleted.includes('-old 1'))
    assert.ok(deleted.includes('-old 2'))

    const same = buildUnifiedTextDiff('same\n', 'same\n', 'same.txt')
    assert.ok(same.includes('(no changes)'))

    const hugeBefore = Array.from({ length: 80 }, (_, idx) => `old-${idx}`).join('\n')
    const hugeAfter = Array.from({ length: 80 }, (_, idx) => `new-${idx}`).join('\n')
    const truncated = buildUnifiedTextDiff(hugeBefore, hugeAfter, 'huge.txt', 12)
    assert.ok(truncated.includes('diff truncated'))
    assert.ok(truncated.split('\n').length <= 12)
  })
})

describe('MetisConfigService', () => {
  it('supports config_read for roles, role, permissions, and env without secret/DIRENV_DIFF leakage', async () => {
    const root = makeTempDir('metis-config-read-')
    try {
      const { roleRegistry, service } = createHarness(root)
      const ctx = { sessionId: 'sess-1', cwd: root }

      // Register user custom image-gen role & override explorer to verify overridesBuiltin
      roleRegistry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'image-gen',
          name: '生图专员',
          description: '用户自定义图像生成专员',
          capabilities: ['fs.read', 'media.generate_image'],
          permissions: {
            sandbox: 'read-only',
            onAsk: 'deny',
            defaults: { 'fs.read': 'allow', 'media.generate_image': 'allow' },
          },
          delegation: { allow: [], maxDepth: 0, interaction: 'one_shot' },
          runtime: { engineAffinity: 'acp:agy', excludeEngineDefaults: true },
          prompt: 'Generate images directly.',
        },
      })
      roleRegistry.saveRole({
        spec: {
          ...roleRegistry.getRole('explorer')!,
          name: '自定义探索员',
        },
      })

      // 1. roles
      const rolesRes = await service.callTool(ctx, 'config_read', { target: 'roles' })
      assert.equal(rolesRes.isError, undefined)
      const rolesPayload = rolesRes.result as {
        target: string
        roles: Array<{
          id: string
          builtin: boolean
          source: string
          overridesBuiltin: boolean
          engine: string | null
          capabilities: string[]
        }>
      }
      assert.equal(rolesPayload.target, 'roles')
      const ids = rolesPayload.roles.map((r) => r.id)
      for (const builtinId of ['orchestrator', 'planner', 'worker', 'explorer', 'reviewer']) {
        assert.ok(ids.includes(builtinId), `expected built-in role ${builtinId}`)
        const entry = rolesPayload.roles.find((r) => r.id === builtinId)
        assert.equal(entry?.builtin, true)
        assert.equal(entry?.engine, null)
      }
      assert.equal(rolesPayload.roles.find((r) => r.id === 'orchestrator')?.overridesBuiltin, false)
      assert.equal(rolesPayload.roles.find((r) => r.id === 'explorer')?.source, 'user')
      assert.equal(rolesPayload.roles.find((r) => r.id === 'explorer')?.overridesBuiltin, true)

      // Legacy alias 'default' resolves cleanly to canonical 'orchestrator' in config_read
      const legacyAliasRes = await service.callTool(ctx, 'config_read', {
        target: 'role',
        role_id: 'default',
      })
      assert.equal(legacyAliasRes.isError, undefined)
      assert.equal((legacyAliasRes.result as { role: { id: string } }).role.id, 'orchestrator')

      const imgGen = rolesPayload.roles.find((r) => r.id === 'image-gen')
      assert.equal(imgGen?.builtin, false)
      assert.equal(imgGen?.source, 'user')
      assert.equal(imgGen?.overridesBuiltin, false)
      assert.equal(imgGen?.engine, 'acp:agy')

      // 2. single role (custom image-gen + overridden built-in explorer)
      const roleRes = await service.callTool(ctx, 'config_read', {
        target: 'role',
        role_id: 'image-gen',
      })
      assert.equal(roleRes.isError, undefined)
      const rolePayload = roleRes.result as {
        target: string
        builtin: boolean
        overridesBuiltin: boolean
        role: { id: string; runtime?: { engineAffinity?: string | null } }
        markdown: string
      }
      assert.equal(rolePayload.builtin, false)
      assert.equal(rolePayload.overridesBuiltin, false)
      assert.equal(rolePayload.role.id, 'image-gen')
      assert.equal(rolePayload.role.runtime?.engineAffinity, 'acp:agy')
      assert.ok(rolePayload.markdown.includes('engineAffinity: "acp:agy"'))

      const explorerRoleRes = await service.callTool(ctx, 'config_read', {
        target: 'role',
        role_id: 'explorer',
      })
      assert.equal(explorerRoleRes.isError, undefined)
      const explorerPayload = explorerRoleRes.result as {
        builtin: boolean
        overridesBuiltin: boolean
        role: { id: string; overridesBuiltin?: boolean }
      }
      assert.equal(explorerPayload.builtin, true)
      assert.equal(explorerPayload.overridesBuiltin, true)
      assert.equal(explorerPayload.role.overridesBuiltin, true)

      // Missing role_id fails cleanly
      const missingRole = await service.callTool(ctx, 'config_read', { target: 'role' })
      assert.equal(missingRole.isError, true)

      // 3. permissions
      const permsRes = await service.callTool(ctx, 'config_read', { target: 'permissions' })
      assert.equal(permsRes.isError, undefined)
      const permsPayload = permsRes.result as {
        target: string
        baseline: typeof DEFAULT_GLOBAL_PERMISSION_BASELINE
      }
      assert.equal(permsPayload.baseline.schemaVersion, 1)
      assert.ok(permsPayload.baseline.rules.length >= 6)

      // 4. env (NEVER leaks secrets or DIRENV_DIFF)
      const envRes = await service.callTool(ctx, 'config_read', { target: 'env' })
      assert.equal(envRes.isError, undefined)
      const envJson = JSON.stringify(envRes.result)
      assert.equal(envJson.includes('sk-live-do-not-leak-99999'), false)
      assert.equal(envJson.includes('SUPER_SECRET_TOKEN'), false)
      assert.equal(envJson.includes('DIRENV_DIFF'), false)
      assert.equal(envJson.includes('eJz-secret-direnv-diff-payload'), false)
      const envPayload = envRes.result as { target: string } & MetisEnvSettingsResponse
      assert.equal(envPayload.target, 'env')
      assert.equal(envPayload.settings.shell, 'auto')
      assert.equal(envPayload.direnv.available, true)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('validates proposals in previewPropose and rejects invalid role, builtin delete, config redline downgrade, and bad env', () => {
    const root = makeTempDir('metis-config-preview-')
    try {
      const { service } = createHarness(root)

      // Reject deleting unmodified built-in roles
      for (const builtinId of ['default', 'planner', 'worker', 'explorer', 'reviewer']) {
        const delBuiltin = service.previewPropose({
          target: 'role',
          action: 'delete',
          role_id: builtinId,
        })
        assert.equal(delBuiltin.valid, false)
        assert.equal(delBuiltin.configOp, 'write_role')
        assert.match(delBuiltin.error ?? '', /built-in/i)
      }

      // Reject deleting non-existent role
      const delMissing = service.previewPropose({
        target: 'role',
        action: 'delete',
        role_id: 'does-not-exist',
      })
      assert.equal(delMissing.valid, false)

      // Reject invalid role schema (missing permissions, invalid capability)
      const badRole = service.previewPropose({
        target: 'role',
        action: 'upsert',
        role_id: 'bad-role',
        data: {
          name: 'Broken Role',
          description: 'Invalid cap',
          capabilities: ['not a valid cap!'],
          permissions: { sandbox: 'read-only' },
          prompt: 'hi',
        },
      })
      assert.equal(badRole.valid, false)
      assert.equal(badRole.configOp, 'write_role')

      // Reject permissions delete
      const delPerms = service.previewPropose({
        target: 'permissions',
        action: 'delete',
      })
      assert.equal(delPerms.valid, false)
      assert.equal(delPerms.configOp, 'write_permissions')

      // Reject removing metis.config write redline
      const strippedRules = DEFAULT_GLOBAL_PERMISSION_BASELINE.rules.filter(
        (rule) => rule.capability !== 'metis.config',
      )
      const missingRedline = service.previewPropose({
        target: 'permissions',
        action: 'upsert',
        data: { schemaVersion: 1, rules: strippedRules },
      })
      assert.equal(missingRedline.valid, false)
      assert.match(missingRedline.error ?? '', /ask_strict/i)

      // Reject downgrading metis.config write redline to 'ask' or 'allow'
      const downgradedRules = DEFAULT_GLOBAL_PERMISSION_BASELINE.rules.map((rule) =>
        rule.capability === 'metis.config' ? { ...rule, effect: 'ask' as const } : rule,
      )
      const downgraded = service.previewPropose({
        target: 'permissions',
        action: 'upsert',
        data: { schemaVersion: 1, rules: downgradedRules },
      })
      assert.equal(downgraded.valid, false)
      assert.match(downgraded.error ?? '', /ask_strict/i)

      // Reject dropping write_permissions from configOps
      const partialConfigOps = DEFAULT_GLOBAL_PERMISSION_BASELINE.rules.map((rule) =>
        rule.capability === 'metis.config'
          ? { ...rule, match: { configOps: ['write_role', 'write_env'] } }
          : rule,
      )
      const partialRes = service.previewPropose({
        target: 'permissions',
        action: 'upsert',
        data: { schemaVersion: 1, rules: partialConfigOps },
      })
      assert.equal(partialRes.valid, false)
      assert.match(partialRes.error ?? '', /write_permissions/)

      // Reject invalid env settings
      assert.equal(
        service.previewPropose({ target: 'env', action: 'delete' }).valid,
        false,
      )
      assert.equal(
        service.previewPropose({
          target: 'env',
          action: 'upsert',
          data: { direnv: { enabled: 'sometimes' } },
        }).valid,
        false,
      )
      assert.equal(
        service.previewPropose({
          target: 'env',
          action: 'upsert',
          data: { shell: '/bin/zsh\nrm -rf /' },
        }).valid,
        false,
      )
      assert.equal(
        service.previewPropose({
          target: 'env',
          action: 'upsert',
          data: { unknownField: true },
        }).valid,
        false,
      )

      // Mechanically reject model attempts to mutate host-controlled terminal resource limits
      const blockedTerminalPatch = service.previewPropose({
        target: 'env',
        action: 'upsert',
        data: { terminal: { isolationMode: 'off' } },
      })
      assert.equal(blockedTerminalPatch.valid, false)
      assert.equal(blockedTerminalPatch.configOp, 'write_env')
      assert.match(
        blockedTerminalPatch.error ?? '',
        /Terminal resource isolation limits are host-controlled and cannot be modified via config_propose/,
      )

      const blockedTerminalNull = service.previewPropose({
        target: 'env',
        action: 'upsert',
        data: { terminal: null },
      })
      assert.equal(blockedTerminalNull.valid, false)
      assert.equal(blockedTerminalNull.configOp, 'write_env')
      assert.match(
        blockedTerminalNull.error ?? '',
        /Terminal resource isolation limits are host-controlled and cannot be modified via config_propose/,
      )
    } finally {
      safeRemoveTree(root)
    }
  })

  it('applies valid role, permissions, and env proposals and triggers onConfigMutated', async () => {
    const root = makeTempDir('metis-config-apply-')
    try {
      const { roleRegistry, envSettingsStore, service, getMutationCount } = createHarness(root)
      const ctx = { sessionId: 'sess-apply' }

      // 1. Upsert custom role (merging role_id + data)
      const upsertRoleArgs = {
        target: 'role',
        action: 'upsert',
        role_id: 'sec-reviewer',
        summary: 'Add security reviewer role',
        data: {
          name: 'Security Reviewer',
          description: 'Reviews diffs for security issues',
          capabilities: ['fs.read', 'search.code'],
          permissions: {
            sandbox: 'read-only',
            onAsk: 'deny',
            defaults: { 'fs.read': 'allow', 'search.code': 'allow' },
          },
          delegation: { allow: [], maxDepth: 0, interaction: 'one_shot' },
          prompt: 'Audit code for security flaws and secret leaks.',
        },
      }
      const rolePreview = service.previewPropose(upsertRoleArgs)
      assert.equal(rolePreview.valid, true)
      assert.equal(rolePreview.configOp, 'write_role')
      assert.equal(rolePreview.targetLabel, 'roles/sec-reviewer.md')
      assert.ok(rolePreview.diff?.includes('+id: sec-reviewer'))

      const roleApply = await service.callTool(ctx, 'config_propose', upsertRoleArgs)
      assert.equal(roleApply.isError, undefined)
      assert.equal(getMutationCount(), 1)
      assert.equal(roleRegistry.getRole('sec-reviewer')?.name, 'Security Reviewer')

      // 2. Delete custom role
      const delRoleArgs = {
        target: 'role',
        action: 'delete',
        role_id: 'sec-reviewer',
      }
      const delPreview = service.previewPropose(delRoleArgs)
      assert.equal(delPreview.valid, true)
      assert.ok(delPreview.diff?.includes('-id: sec-reviewer'))

      const delApply = await service.callTool(ctx, 'config_propose', delRoleArgs)
      assert.equal(delApply.isError, undefined)
      assert.equal(getMutationCount(), 2)
      assert.equal(roleRegistry.getRole('sec-reviewer'), undefined)

      // 3. Upsert permissions baseline (keeping metis.config redline intact + adding custom deny)
      const nextBaseline = {
        schemaVersion: 1 as const,
        rules: [
          ...DEFAULT_GLOBAL_PERMISSION_BASELINE.rules,
          {
            capability: 'terminal.exec' as const,
            effect: 'deny' as const,
            match: { commands: ['curl * | sh'] },
            reason: 'Block piped curl shell execution',
          },
        ],
      }
      const permsApply = await service.callTool(ctx, 'config_propose', {
        target: 'permissions',
        action: 'upsert',
        summary: 'Block curl pipe sh',
        data: nextBaseline,
      })
      assert.equal(permsApply.isError, undefined)
      assert.equal(getMutationCount(), 3)
      assert.equal(roleRegistry.getGlobalBaseline().rules.length, nextBaseline.rules.length)

      // 4. Upsert env settings
      const envApply = await service.callTool(ctx, 'config_propose', {
        target: 'env',
        action: 'upsert',
        summary: 'Switch default shell to zsh',
        data: { shell: '/bin/zsh', direnv: { enabled: false } },
      })
      assert.equal(envApply.isError, undefined)
      assert.equal(getMutationCount(), 4)
      assert.equal(envSettingsStore.getSettings().shell, '/bin/zsh')
      assert.equal(envSettingsStore.getSettings().direnv.enabled, false)

      // 5. Invalid proposal does NOT invoke onConfigMutated
      const invalidApply = await service.callTool(ctx, 'config_propose', {
        target: 'role',
        action: 'delete',
        role_id: 'default',
      })
      assert.equal(invalidApply.isError, true)
      assert.equal(getMutationCount(), 4)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('strictly caps config_read and config_propose JSON responses to <= 8.5 KiB', async () => {
    const root = makeTempDir('metis-config-budget-')
    try {
      const { roleRegistry, service } = createHarness(root)
      const ctx = { sessionId: 'sess-budget' }

      // Save a role with a huge 25 KiB prompt.
      const hugePrompt = 'Line of guidance for Metis engineering quality.\n'.repeat(600)
      roleRegistry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'giant-role',
          name: 'Giant Role',
          description: 'Role with huge prompt to test truncation budget',
          capabilities: ['fs.read'],
          permissions: { sandbox: 'read-only' },
          prompt: hugePrompt,
        },
      })

      const readRes = await service.callTool(ctx, 'config_read', {
        target: 'role',
        role_id: 'giant-role',
      })
      assert.equal(readRes.isError, undefined)
      const readBytes = Buffer.byteLength(JSON.stringify(readRes.result), 'utf8')
      assert.ok(
        readBytes <= MAX_CONFIG_TOOL_JSON_BYTES,
        `config_read exceeded budget: ${readBytes} > ${MAX_CONFIG_TOOL_JSON_BYTES}`,
      )
      assert.equal((readRes.result as { truncated?: boolean }).truncated, true)

      // Update the giant role via config_propose and verify receipt fits <= 8.5 KiB.
      const proposeRes = await service.callTool(ctx, 'config_propose', {
        target: 'role',
        action: 'upsert',
        role_id: 'giant-role',
        data: {
          name: 'Giant Role v2',
          description: 'Updated giant role',
          capabilities: ['fs.read'],
          permissions: { sandbox: 'read-only' },
          prompt: 'Updated guidance line with extra content.\n'.repeat(600),
        },
      })
      assert.equal(proposeRes.isError, undefined)
      const proposeBytes = Buffer.byteLength(JSON.stringify(proposeRes.result), 'utf8')
      assert.ok(
        proposeBytes <= MAX_CONFIG_TOOL_JSON_BYTES,
        `config_propose exceeded budget: ${proposeBytes} > ${MAX_CONFIG_TOOL_JSON_BYTES}`,
      )
    } finally {
      safeRemoveTree(root)
    }
  })

  it('detects and rejects concurrent role and env file mutations between previewPropose and applyPropose (beforeSha256)', async () => {
    const root = makeTempDir('metis-config-concurrency-')
    try {
      let fakeNow = 1_000_000
      const { roleRegistry, envSettingsStore, service, getMutationCount } = createHarness(root, {
        now: () => fakeNow,
      })

      // Seed an initial custom role
      roleRegistry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'auditor',
          name: 'Auditor v1',
          description: 'Original auditor',
          capabilities: ['fs.read'],
          permissions: { sandbox: 'read-only' },
          prompt: 'Original prompt.',
        },
      })

      // 1. Preview role update -> returns beforeSha256
      const roleProposalArgs = {
        target: 'role',
        action: 'upsert',
        role_id: 'auditor',
        data: {
          name: 'Auditor v2',
          description: 'Proposed auditor update',
          capabilities: ['fs.read', 'search.code'],
          permissions: { sandbox: 'read-only' },
          prompt: 'Proposed prompt.',
        },
      }
      const rolePreview = service.previewPropose(roleProposalArgs)
      assert.equal(rolePreview.valid, true)
      assert.match(rolePreview.beforeSha256 ?? '', /^[0-9a-f]{64}$/)

      // Simulate concurrent mutation to roles/auditor.md before user approves
      roleRegistry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'auditor',
          name: 'Auditor concurrent edit',
          description: 'Changed by another user',
          capabilities: ['fs.read'],
          permissions: { sandbox: 'read-only' },
          prompt: 'Concurrent edit prompt.',
        },
      })

      const staleRoleApply = await service.applyPropose(roleProposalArgs)
      assert.equal(staleRoleApply.isError, true)
      assert.equal(
        (staleRoleApply.result as { error?: string }).error,
        'Configuration changed since approval preview; please re-read and re-propose.',
      )
      assert.equal(getMutationCount(), 0)
      assert.equal(roleRegistry.getRole('auditor')?.name, 'Auditor concurrent edit')

      // Re-previewing refreshes the digest and allows applyPropose to succeed
      const refreshedPreview = service.previewPropose(roleProposalArgs)
      assert.equal(refreshedPreview.valid, true)
      assert.notEqual(refreshedPreview.beforeSha256, rolePreview.beforeSha256)

      const appliedRole = await service.applyPropose(roleProposalArgs)
      assert.equal(appliedRole.isError, undefined)
      assert.equal(getMutationCount(), 1)
      assert.equal(roleRegistry.getRole('auditor')?.name, 'Auditor v2')

      // 2. Preview env update -> mutate env concurrently -> applyPropose with reordered keys still detects mismatch!
      const envPreviewArgs = {
        target: 'env',
        action: 'upsert',
        data: { shell: '/bin/zsh', direnv: { enabled: false } },
      }
      const envPreview = service.previewPropose(envPreviewArgs)
      assert.equal(envPreview.valid, true)
      assert.match(envPreview.beforeSha256 ?? '', /^[0-9a-f]{64}$/)

      envSettingsStore.saveSettings({ shell: '/bin/bash' })

      const envApplyArgsReordered = {
        action: 'upsert',
        data: { direnv: { enabled: false }, shell: '/bin/zsh' },
        target: 'env',
      }
      const staleEnvApply = await service.applyPropose(envApplyArgsReordered)
      assert.equal(staleEnvApply.isError, true)
      assert.equal(
        (staleEnvApply.result as { error?: string }).error,
        'Configuration changed since approval preview; please re-read and re-propose.',
      )
      assert.equal(getMutationCount(), 1)
      assert.equal(envSettingsStore.getSettings().shell, '/bin/bash')

      // 3. Explicit expectedBeforeSha256 option mismatch is rejected even without prior previewPropose
      const explicitMismatch = await service.applyPropose(
        {
          target: 'env',
          action: 'upsert',
          data: { direnv: { enabled: false } },
        },
        { expectedBeforeSha256: '0'.repeat(64) },
      )
      assert.equal(explicitMismatch.isError, true)
      assert.equal(
        (explicitMismatch.result as { error?: string }).error,
        'Configuration changed since approval preview; please re-read and re-propose.',
      )
      assert.equal(getMutationCount(), 1)

      // 4. Advance clock past 5-minute TTL so stale recorded env digest expires cleanly
      fakeNow += 6 * 60 * 1000
      const postExpiryApply = await service.applyPropose(envApplyArgsReordered)
      assert.equal(postExpiryApply.isError, undefined)
      assert.equal(getMutationCount(), 2)
      assert.equal(envSettingsStore.getSettings().shell, '/bin/zsh')
    } finally {
      safeRemoveTree(root)
    }
  })

  it('echoes host-configured settings.terminal read-only via config_read(target: env) while blocking config_propose writes', async () => {
    const root = makeTempDir('metis-config-terminal-read-')
    try {
      const { envSettingsStore, service } = createHarness(root)
      envSettingsStore.saveSettings({
        terminal: {
          isolationMode: 'auto',
          taskMemoryMaxBytes: 2 * 1024 * 1024 * 1024,
          taskMemorySwapMaxBytes: 0,
          taskTasksMax: 4096,
        },
      })

      const readRes = await service.callTool({ sessionId: 'sess-term-read' }, 'config_read', {
        target: 'env',
      })
      assert.equal(readRes.isError, undefined)
      const payload = readRes.result as {
        target: string
        settings: {
          terminal?: Record<string, unknown>
        }
      }
      assert.equal(payload.target, 'env')
      assert.deepEqual(payload.settings.terminal, {
        isolationMode: 'auto',
        taskMemoryMaxBytes: 2 * 1024 * 1024 * 1024,
        taskMemorySwapMaxBytes: 0,
        taskTasksMax: 4096,
      })

      // Attempting to apply a terminal override via config_propose is rejected cleanly
      const blockedApply = await service.callTool(
        { sessionId: 'sess-term-read' },
        'config_propose',
        {
          target: 'env',
          action: 'upsert',
          data: { terminal: { isolationMode: 'off' } },
        },
      )
      assert.equal(blockedApply.isError, true)
      assert.match(
        String((blockedApply.result as { error?: string }).error ?? ''),
        /host-controlled/i,
      )
      assert.equal(envSettingsStore.getSettings().terminal?.isolationMode, 'auto')
    } finally {
      safeRemoveTree(root)
    }
  })
})
