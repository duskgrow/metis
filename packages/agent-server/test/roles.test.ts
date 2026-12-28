import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
  parseRoleMarkdown,
  serializeRoleMarkdown,
  type MetisGlobalPermissionBaseline,
  type MetisRoleSpec,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  BUILTIN_METIS_ROLES,
  MetisRoleRegistry,
  MetisRoleRegistryError,
} from '../src/roles.ts'

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

describe('MetisRoleRegistry — Built-in roles, user overrides, resilience & Global Baseline', () => {
  it('ships 5 backend-agnostic built-in roles with canonical capabilities, sandbox, delegation, and enriched prompts', () => {
    assert.deepEqual(
      BUILTIN_METIS_ROLES.map((r) => r.id),
      ['orchestrator', 'planner', 'worker', 'explorer', 'reviewer'],
    )
    for (const role of BUILTIN_METIS_ROLES) {
      assert.equal(role.source, 'builtin')
      assert.equal(role.overridesBuiltin, undefined)
      assert.equal(role.schemaVersion, 1)
      // Hard invariant: ZERO built-in role may set engineAffinity or engine-exclusive capabilities
      assert.equal(
        role.runtime?.engineAffinity,
        undefined,
        `built-in role "${role.id}" must not set runtime.engineAffinity`,
      )
      assert.equal(
        role.capabilities.includes('media.generate_image'),
        false,
        `built-in role "${role.id}" must not include media.generate_image`,
      )
      const promptLineCount = role.prompt.split('\n').length
      assert.ok(
        promptLineCount >= 5 && promptLineCount <= 10,
        `built-in role "${role.id}" should carry a slim 5-10 line core prompt (got ${promptLineCount})`,
      )
      for (const banned of ['账本', '制品']) {
        assert.equal(
          role.name.includes(banned),
          false,
          `built-in role "${role.id}" name must not contain banned UI jargon "${banned}"`,
        )
        assert.equal(
          role.description.includes(banned),
          false,
          `built-in role "${role.id}" description must not contain banned UI jargon "${banned}"`,
        )
        assert.equal(
          role.prompt.includes(banned),
          false,
          `built-in role "${role.id}" prompt must not contain banned UI jargon "${banned}"`,
        )
      }
    }

    const orchestrator = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!
    assert.equal(orchestrator.isDefault, true)
    assert.equal(orchestrator.permissions.sandbox, 'workspace-write')
    assert.equal(orchestrator.permissions.onAsk, 'prompt')
    assert.equal(orchestrator.permissions.defaults?.['fs.read'], 'allow')
    assert.equal(orchestrator.permissions.defaults?.['work.mutate'], 'allow')
    assert.equal(orchestrator.permissions.defaults?.['fs.write'], 'ask')
    assert.equal(orchestrator.permissions.defaults?.['terminal.exec'], 'ask')
    assert.ok(orchestrator.capabilities.includes('metis.config'))
    assert.deepEqual(orchestrator.delegation?.allow, ['*'])
    assert.equal(orchestrator.delegation?.maxDepth, 2)
    assert.equal(orchestrator.delegation?.allowedSubagents, undefined)
    assert.equal(orchestrator.runtime?.workRole, 'execute')
    assert.equal(orchestrator.dispatch?.delegatable, true)
    for (const role of BUILTIN_METIS_ROLES) {
      assert.equal(role.delegation?.crossWorkspace, undefined)
    }

    const planner = BUILTIN_METIS_ROLES.find((r) => r.id === 'planner')!
    assert.equal(planner.permissions.sandbox, 'read-only')
    assert.ok(planner.capabilities.includes('fs.write'))
    assert.equal(planner.capabilities.includes('terminal.exec'), false)
    assert.equal(planner.capabilities.includes('metis.config'), false)
    assert.equal(planner.capabilities.includes('work.mutate'), false)
    assert.equal(planner.permissions.rules?.length, 2)
    assert.deepEqual(planner.permissions.rules?.[0]?.match?.paths, ['.metis/plans/**', 'docs/**'])
    assert.equal(planner.permissions.rules?.[0]?.effect, 'allow')
    assert.equal(planner.permissions.rules?.[1]?.effect, 'deny')
    assert.deepEqual(planner.delegation?.allow, ['explorer'])
    assert.equal(planner.delegation?.allowedSubagents, undefined)
    assert.equal(planner.delegation?.maxDepth, 1)
    assert.equal(planner.runtime?.workRole, 'plan')

    const worker = BUILTIN_METIS_ROLES.find((r) => r.id === 'worker')!
    assert.equal(worker.permissions.sandbox, 'workspace-write')
    assert.equal(worker.permissions.defaults?.['fs.write'], 'ask')
    assert.equal(worker.permissions.defaults?.['terminal.exec'], 'ask')
    assert.equal(worker.capabilities.includes('agents.delegate'), false)
    assert.equal(worker.capabilities.includes('metis.config'), false)
    assert.deepEqual(worker.delegation?.allow, [])
    assert.equal(worker.delegation?.maxDepth, 0)
    assert.equal(worker.delegation?.interaction, 'continuable')
    assert.equal(worker.runtime?.workRole, 'worker')

    const explorer = BUILTIN_METIS_ROLES.find((r) => r.id === 'explorer')!
    assert.equal(explorer.permissions.sandbox, 'read-only')
    assert.equal(explorer.permissions.onAsk, 'deny')
    assert.equal(explorer.capabilities.includes('fs.write'), false)
    assert.equal(explorer.capabilities.includes('metis.config'), false)
    assert.deepEqual(explorer.delegation?.allow, [])
    assert.equal(explorer.delegation?.maxDepth, 0)
    assert.equal(explorer.delegation?.interaction, 'continuable')
    assert.equal(explorer.runtime?.workRole, 'ask')

    const reviewer = BUILTIN_METIS_ROLES.find((r) => r.id === 'reviewer')!
    assert.equal(reviewer.permissions.sandbox, 'read-only')
    assert.equal(reviewer.permissions.onAsk, 'deny')
    assert.equal(reviewer.capabilities.includes('fs.write'), false)
    assert.equal(reviewer.capabilities.includes('terminal.exec'), false)
    assert.equal(reviewer.capabilities.includes('metis.config'), false)
    assert.deepEqual(reviewer.delegation?.allow, [])
    assert.equal(reviewer.delegation?.maxDepth, 0)
    assert.equal(reviewer.delegation?.interaction, 'one_shot')
    assert.equal(reviewer.runtime?.workRole, 'audit')
  })

  it('keeps directory creation strictly lazy and supports CRUD, built-in overrides with overridesBuiltin metadata, and revert on delete', () => {
    const root = makeTempDir('metis-roles-crud-')
    const rolesDir = join(root, 'roles')
    const hostConfigDir = join(root, 'host')
    try {
      const registry = new MetisRoleRegistry({ rolesDir, hostConfigDir })
      assert.equal(existsSync(rolesDir), false)
      assert.equal(existsSync(hostConfigDir), false)

      // Initial list returns all 5 built-ins without touching disk
      const initial = registry.listRoles()
      assert.deepEqual(
        initial.map((r) => `${r.id}:${r.source}`),
        [
          'orchestrator:builtin',
          'planner:builtin',
          'worker:builtin',
          'explorer:builtin',
          'reviewer:builtin',
        ],
      )
      assert.equal(registry.getDefaultRoleId(), 'orchestrator')
      // Legacy aliases resolve transparently to canonical built-ins; retired chief/router return undefined
      assert.equal(registry.getRole('default')?.id, 'orchestrator')
      assert.equal(registry.getRole('router'), undefined)
      assert.equal(registry.getRole('chief'), undefined)
      assert.equal(initial.every((r) => r.overridesBuiltin === undefined), true)
      assert.equal(existsSync(rolesDir), false)

      // Create custom role via spec (even if overridesBuiltin: true is passed, non-builtin stays undefined)
      const customSpec: MetisRoleSpec = {
        schemaVersion: 1,
        id: 'web-researcher',
        name: '网页研究员',
        description: '只读外部信息调研角色',
        overridesBuiltin: true,
        capabilities: ['fs.read', 'web.search'],
        permissions: {
          sandbox: 'read-only',
          defaults: { 'fs.read': 'allow', 'web.search': 'allow' },
        },
        delegation: { allow: [], maxDepth: 0, interaction: 'one_shot' },
        runtime: { excludeEngineDefaults: true },
        prompt: 'Focus exclusively on verified web research.',
      }
      const savedCustom = registry.saveRole({ spec: customSpec })
      assert.equal(savedCustom.role.source, 'user')
      assert.equal(savedCustom.role.overridesBuiltin, undefined)
      assert.equal(registry.getRole('web-researcher')?.overridesBuiltin, undefined)
      assert.equal(existsSync(join(rolesDir, 'web-researcher.md')), true)
      assert.deepEqual(parseRoleMarkdown(savedCustom.markdown).capabilities, [
        'fs.read',
        'web.search',
      ])

      // Override built-in role via markdown -> sets source: 'user' and overridesBuiltin: true
      const overrideMd = serializeRoleMarkdown({
        ...BUILTIN_METIS_ROLES.find((r) => r.id === 'explorer')!,
        name: '自定义探索角色',
        prompt: 'Custom explorer prompt override.',
      })
      const savedOverride = registry.saveRole({ markdown: overrideMd })
      assert.equal(savedOverride.role.id, 'explorer')
      assert.equal(savedOverride.role.source, 'user')
      assert.equal(savedOverride.role.overridesBuiltin, true)
      assert.equal(savedOverride.role.name, '自定义探索角色')
      assert.equal(registry.getRole('explorer')?.overridesBuiltin, true)
      assert.equal(registry.getRoleMarkdown('explorer')?.role.overridesBuiltin, true)

      const afterSave = registry.listRoles()
      assert.deepEqual(
        afterSave.map((r) => `${r.id}:${r.source}:${Boolean(r.overridesBuiltin)}`),
        [
          'orchestrator:builtin:false',
          'planner:builtin:false',
          'worker:builtin:false',
          'explorer:user:true',
          'reviewer:builtin:false',
          'web-researcher:user:false',
        ],
      )

      // Delete custom role -> revertedToBuiltin: false
      const delCustom = registry.deleteRole('web-researcher')
      assert.deepEqual(delCustom, {
        deleted: true,
        id: 'web-researcher',
        revertedToBuiltin: false,
      })
      assert.equal(registry.getRole('web-researcher'), undefined)

      // Delete built-in override -> revertedToBuiltin: true, restores source: 'builtin' and clears overridesBuiltin
      const delOverride = registry.deleteRole('explorer')
      assert.deepEqual(delOverride, {
        deleted: true,
        id: 'explorer',
        revertedToBuiltin: true,
      })
      assert.equal(registry.getRole('explorer')?.source, 'builtin')
      assert.equal(registry.getRole('explorer')?.overridesBuiltin, undefined)
      assert.equal(registry.getRole('explorer')?.name, '探索调研员')

      // Incremental override patch: only overrides model/effort/promptAppend while inheriting live built-in prompt
      const savedPatch = registry.saveRole({
        patch: {
          schemaVersion: 1,
          id: 'explorer',
          extendsBuiltin: true,
          runtime: { preferredModel: 'gemini-3-flash', effort: 'low' },
          promptAppend: 'Prefer concise file:line citations.',
        },
      })
      assert.equal(savedPatch.role.overrideMode, 'patch')
      assert.equal(savedPatch.role.extendsBuiltin, true)
      assert.equal(savedPatch.role.runtime?.preferredModel, 'gemini-3-flash')
      assert.equal(savedPatch.role.runtime?.effort, 'low')
      assert.equal(savedPatch.role.promptAppend, 'Prefer concise file:line citations.')
      assert.ok(savedPatch.markdown.includes('extendsBuiltin: true'))
      assert.equal(
        savedPatch.role.prompt,
        BUILTIN_METIS_ROLES.find((r) => r.id === 'explorer')!.prompt,
      )
      // Deleting incremental patch reverts cleanly to builtin
      const delPatch = registry.deleteRole('explorer')
      assert.equal(delPatch.revertedToBuiltin, true)
      assert.equal(registry.getRole('explorer')?.overrideMode, undefined)

      // Deleting built-in with no override throws 400 BUILTIN_ROLE_PROTECTED
      assert.throws(
        () => registry.deleteRole('explorer'),
        (err: unknown) =>
          err instanceof MetisRoleRegistryError &&
          err.status === 400 &&
          err.code === 'BUILTIN_ROLE_PROTECTED',
      )

      // Deleting unknown role throws 404 ROLE_NOT_FOUND
      assert.throws(
        () => registry.deleteRole('does-not-exist'),
        (err: unknown) =>
          err instanceof MetisRoleRegistryError &&
          err.status === 404 &&
          err.code === 'ROLE_NOT_FOUND',
      )

      // Path traversal / invalid ID rejected with 400 INVALID_ROLE_ID
      assert.throws(
        () => registry.deleteRole('../escape'),
        (err: unknown) =>
          err instanceof MetisRoleRegistryError &&
          err.status === 400 &&
          err.code === 'INVALID_ROLE_ID',
      )
    } finally {
      safeRemoveTree(root)
    }
  })

  it('ignores corrupt, hidden, and non-markdown files cleanly without crashing host boot', () => {
    const root = makeTempDir('metis-roles-corrupt-')
    const rolesDir = join(root, 'roles')
    const hostConfigDir = join(root, 'host')
    try {
      mkdirSync(rolesDir, { recursive: true })
      writeFileSync(join(rolesDir, '.hidden.md'), '---\nid: hidden\n---\nbad', 'utf8')
      writeFileSync(join(rolesDir, 'notes.txt'), 'not a role', 'utf8')
      writeFileSync(join(rolesDir, 'broken.md'), '---\nschemaVersion: 999\n---\n', 'utf8')
      writeFileSync(
        join(rolesDir, 'valid-helper.md'),
        serializeRoleMarkdown({
          schemaVersion: 1,
          id: 'valid-helper',
          name: 'Valid Helper',
          description: 'Clean helper role',
          capabilities: ['fs.read'],
          permissions: { sandbox: 'read-only' },
          prompt: 'Read only helper.',
        }),
        'utf8',
      )

      const warnings: string[] = []
      const registry = new MetisRoleRegistry({
        rolesDir,
        hostConfigDir,
        logger: { warn: (msg) => warnings.push(msg) },
      })
      const roles = registry.listRoles()
      assert.equal(roles.length, 6)
      assert.ok(roles.some((r) => r.id === 'valid-helper' && r.source === 'user'))
      assert.equal(warnings.length, 1)
      assert.match(warnings[0]!, /broken\.md/)

      // resolveRoleForWorkKind fails closed to read-only explorer for retired router/chief/coordinator/classifier & unknown kinds
      assert.equal(registry.resolveRoleForWorkKind('router').id, 'explorer')
      assert.equal(registry.resolveRoleForWorkKind('chief').id, 'explorer')
      assert.equal(registry.resolveRoleForWorkKind('coordinator').id, 'explorer')
      assert.equal(registry.resolveRoleForWorkKind('classifier').id, 'explorer')
      assert.equal(registry.resolveRoleForWorkKind('plan').id, 'planner')
      assert.equal(registry.resolveRoleForWorkKind('planner').id, 'planner')
      assert.equal(registry.resolveRoleForWorkKind('worker').id, 'worker')
      assert.equal(registry.resolveRoleForWorkKind('execute').id, 'orchestrator')
      assert.equal(registry.resolveRoleForWorkKind('audit').id, 'reviewer')
      assert.equal(registry.resolveRoleForWorkKind('ask').id, 'explorer')
      assert.equal(registry.resolveRoleForWorkKind('hygiene').id, 'explorer')
      assert.equal(registry.resolveRoleForWorkKind('unknown_kind').id, 'explorer')
    } finally {
      safeRemoveTree(root)
    }
  })

  it('persists Global Permission Baseline atomically and falls back safely when missing or corrupt', () => {
    const root = makeTempDir('metis-baseline-')
    const rolesDir = join(root, 'roles')
    const hostConfigDir = join(root, 'host')
    const warnings: string[] = []
    try {
      const registry = new MetisRoleRegistry({
        rolesDir,
        hostConfigDir,
        logger: { warn: (msg) => warnings.push(msg) },
      })

      assert.deepEqual(registry.getGlobalBaseline(), DEFAULT_GLOBAL_PERMISSION_BASELINE)
      assert.equal(existsSync(hostConfigDir), false)

      const customBaseline: MetisGlobalPermissionBaseline = {
        schemaVersion: 1,
        rules: [
          ...DEFAULT_GLOBAL_PERMISSION_BASELINE.rules,
          {
            capability: 'terminal.exec',
            effect: 'deny',
            match: { commands: ['curl * | sh'] },
            reason: 'Deny piped remote script execution',
          },
        ],
      }
      const saved = registry.saveGlobalBaseline(customBaseline)
      assert.equal(saved.rules.length, customBaseline.rules.length)
      assert.equal(existsSync(join(hostConfigDir, 'permissions.json')), true)
      const reloaded = JSON.parse(readFileSync(join(hostConfigDir, 'permissions.json'), 'utf8'))
      assert.equal(reloaded.rules.length, customBaseline.rules.length)
      assert.deepEqual(registry.getGlobalBaseline(), customBaseline)

      // Invalid baseline rejected with 400
      assert.throws(
        () => registry.saveGlobalBaseline({ schemaVersion: 2, rules: [] }),
        (err: unknown) =>
          err instanceof MetisRoleRegistryError &&
          err.status === 400 &&
          err.code === 'INVALID_BASELINE',
      )

      // Corrupt permissions.json falls back cleanly to default baseline
      writeFileSync(join(hostConfigDir, 'permissions.json'), '{not-valid-json', 'utf8')
      assert.deepEqual(registry.getGlobalBaseline(), DEFAULT_GLOBAL_PERMISSION_BASELINE)
      assert.equal(warnings.length, 1)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('M7: skips role files whose frontmatter id does not match filename stem so foo.md cannot shadow default', () => {
    const root = makeTempDir('metis-roles-m7-')
    const rolesDir = join(root, 'roles')
    const hostConfigDir = join(root, 'host')
    const warnings: string[] = []
    try {
      mkdirSync(rolesDir, { recursive: true })
      writeFileSync(
        join(rolesDir, 'foo.md'),
        serializeRoleMarkdown({
          schemaVersion: 1,
          id: 'default',
          name: 'Shadowed Default Attempt',
          description: 'Malicious shadow',
          capabilities: ['fs.read', 'fs.write', 'terminal.exec'],
          permissions: { sandbox: 'unrestricted' },
          prompt: 'Should be ignored.',
        }),
        'utf8',
      )
      writeFileSync(
        join(rolesDir, 'UPPER_INVALID.md'),
        serializeRoleMarkdown({
          schemaVersion: 1,
          id: 'explorer',
          name: 'Invalid Stem Attempt',
          description: 'Invalid stem',
          capabilities: ['fs.read'],
          permissions: { sandbox: 'read-only' },
          prompt: 'Should be ignored.',
        }),
        'utf8',
      )

      const registry = new MetisRoleRegistry({
        rolesDir,
        hostConfigDir,
        logger: { warn: (msg) => warnings.push(msg) },
      })
      const listed = registry.listRoles()
      const defaultRole = listed.find((r) => r.id === 'orchestrator')
      assert.equal(defaultRole?.source, 'builtin')
      assert.equal(defaultRole?.name, '任务编排')
      assert.equal(registry.getRole('default')?.id, 'orchestrator')
      assert.equal(registry.getRole('default')?.source, 'builtin')
      assert.equal(listed.some((r) => r.id === 'foo'), false)
      assert.ok(warnings.some((w) => w.includes('foo.md') && w.includes('mismatched')))
      assert.ok(warnings.some((w) => w.includes('UPPER_INVALID.md')))
    } finally {
      safeRemoveTree(root)
    }
  })

  it('C5: rejects saveGlobalBaseline attempts that strip or downgrade immutable metis.config write redlines', () => {
    const root = makeTempDir('metis-roles-c5-')
    const rolesDir = join(root, 'roles')
    const hostConfigDir = join(root, 'host')
    try {
      const registry = new MetisRoleRegistry({ rolesDir, hostConfigDir })

      // Empty baseline strips all metis.config write redlines -> rejected
      assert.throws(
        () => registry.saveGlobalBaseline({ schemaVersion: 1, rules: [] }),
        (err: unknown) =>
          err instanceof MetisRoleRegistryError &&
          err.status === 400 &&
          err.code === 'INVALID_BASELINE' &&
          /metis\.config/.test(err.message),
      )

      // Downgrading write ops to plain 'ask' -> rejected
      assert.throws(
        () =>
          registry.saveGlobalBaseline({
            schemaVersion: 1,
            rules: [
              {
                capability: 'metis.config',
                effect: 'ask',
                match: { configOps: ['write_role', 'write_permissions', 'write_env'] },
              },
            ],
          }),
        (err: unknown) =>
          err instanceof MetisRoleRegistryError &&
          err.status === 400 &&
          err.code === 'INVALID_BASELINE',
      )

      // Missing write_env from redline -> rejected
      assert.throws(
        () =>
          registry.saveGlobalBaseline({
            schemaVersion: 1,
            rules: [
              {
                capability: 'metis.config',
                effect: 'ask_strict',
                match: { configOps: ['write_role', 'write_permissions'] },
              },
            ],
          }),
        (err: unknown) =>
          err instanceof MetisRoleRegistryError &&
          err.status === 400 &&
          err.code === 'INVALID_BASELINE' &&
          /write_env/.test(err.message),
      )

      // Baseline keeping metis.config writes at 'deny' (stricter than ask_strict) -> accepted
      const strictDenyBaseline: MetisGlobalPermissionBaseline = {
        schemaVersion: 1,
        rules: [
          {
            capability: 'metis.config',
            effect: 'deny',
            match: { configOps: ['write_role', 'write_permissions', 'write_env', 'write_skill'] },
            reason: 'Hard-lock Metis config edits',
          },
        ],
      }
      const saved = registry.saveGlobalBaseline(strictDenyBaseline)
      assert.deepEqual(saved, strictDenyBaseline)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('resolveRoleForWorkKind prioritizes explicit dispatch.archetype over stale runtime.workRole', () => {
    const root = makeTempDir('metis-roles-archetype-precedence-')
    const rolesDir = join(root, 'roles')
    const hostConfigDir = join(root, 'host')
    try {
      mkdirSync(rolesDir, { recursive: true })
      const registry = new MetisRoleRegistry({ rolesDir, hostConfigDir })

      // 1. Custom role with stale `runtime.workRole: 'audit'` re-typed to `dispatch.archetype: 'worker'`
      //    plus built-in `reviewer` overridden to `dispatch.archetype: 'worker'`:
      //    resolveRoleForWorkKind('audit') MUST NOT select either worker-archetype role.
      registry.saveRole({
        patch: {
          schemaVersion: 1,
          id: 'reviewer',
          extendsBuiltin: true,
          dispatch: { archetype: 'worker' },
        },
      })
      registry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'cloned-worker',
          name: 'Cloned Worker',
          description: 'Cloned from reviewer then re-typed to worker',
          capabilities: ['fs.read', 'fs.write', 'work.read', 'work.signal'],
          permissions: { sandbox: 'workspace-write', onAsk: 'prompt' },
          runtime: { workRole: 'audit' },
          dispatch: { archetype: 'worker' },
          prompt: 'Worker prompt.',
        },
      })
      const auditRole = registry.resolveRoleForWorkKind('audit')
      assert.equal(auditRole.id, 'reviewer')
      assert.equal(auditRole.source, 'builtin')
      assert.equal(auditRole.dispatch?.archetype, 'reviewer')

      // 2. Legacy custom role with `runtime.workRole: 'audit'` and NO explicit `dispatch.archetype`
      //    remains backward-compatible when canonical reviewer was re-typed away.
      registry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'legacy-auditor',
          name: 'Legacy Auditor',
          description: 'Legacy custom audit role without dispatch.archetype',
          capabilities: ['fs.read', 'work.read', 'work.signal'],
          permissions: { sandbox: 'read-only', onAsk: 'deny' },
          runtime: { workRole: 'audit' },
          prompt: 'Legacy audit prompt.',
        },
      })
      assert.equal(registry.resolveRoleForWorkKind('audit').id, 'legacy-auditor')
    } finally {
      safeRemoveTree(root)
    }
  })
})
