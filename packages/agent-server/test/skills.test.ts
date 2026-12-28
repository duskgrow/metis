import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { BUILTIN_METIS_SKILLS } from '../dist/builtin-skills.js'
import {
  MetisSkillRegistry,
  MetisSkillRegistryError,
  buildSkillTrustKey,
  safeRemoveSkillTree,
} from '../dist/skills.js'

function createIsolatedEnv(): { metisHome: string; workspaceA: string; workspaceB: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'metis-skills-test-'))
  const metisHome = join(root, 'metis-home')
  const workspaceA = join(root, 'repo-a')
  const workspaceB = join(root, 'repo-b')
  mkdirSync(metisHome, { recursive: true })
  mkdirSync(join(workspaceA, '.git'), { recursive: true })
  mkdirSync(join(workspaceB, '.git'), { recursive: true })
  return {
    metisHome,
    workspaceA,
    workspaceB,
    cleanup: () => safeRemoveSkillTree(root),
  }
}

test('builtin metis-config skill loads strictly with Tier 3 references and defaults to orchestrator only', async () => {
  assert.ok(BUILTIN_METIS_SKILLS.some((s) => s.name === 'metis-config'))
  const env = createIsolatedEnv()
  try {
    const registry = new MetisSkillRegistry({ metisHome: env.metisHome })

    const orchList = registry.listSkills({ roleId: 'orchestrator', roleArchetype: 'orchestrator' })
    assert.ok(orchList.skills.some((s) => s.name === 'metis-config' && s.scope === 'builtin' && s.trustStatus === 'trusted'))

    const explorerList = registry.listSkills({ roleId: 'explorer', roleArchetype: 'explorer' })
    assert.equal(explorerList.skills.some((s) => s.name === 'metis-config'), false)

    await assert.rejects(
      () => registry.loadSkill({ name: 'metis-config', roleId: 'explorer', roleArchetype: 'explorer' }),
      (err: unknown) => err instanceof MetisSkillRegistryError && err.code === 'SKILL_NOT_ALLOWED_FOR_ROLE',
    )

    const loaded = await registry.loadSkill({ name: 'metis-config', roleId: 'orchestrator' })
    assert.equal(loaded.action, 'load')
    assert.ok(loaded.content.includes('<skill_content name="metis-config"'))
    assert.ok(loaded.content.includes('references/roles-and-permissions.md'))

    const refLoaded = await registry.loadSkill({
      name: 'metis-config',
      roleId: 'orchestrator',
      resourcePath: 'references/roles-and-permissions.md',
    })
    assert.equal(refLoaded.action, 'load_resource')
    assert.ok(refLoaded.content.includes('write_skill'))
  } finally {
    env.cleanup()
  }
})

test('MetisSkillRegistry enforces workspace > user > builtin precedence, sidecar zero-skill, and role scopes', async () => {
  const env = createIsolatedEnv()
  try {
    const registry = new MetisSkillRegistry({ metisHome: env.metisHome })
    registry.saveUserSkill({
      name: 'shared-guide',
      content: '---\nname: shared-guide\ndescription: User scope version\n---\n# User\n',
    })
    const wsSkillDir = join(env.workspaceA, '.agents', 'skills', 'shared-guide')
    mkdirSync(wsSkillDir, { recursive: true })
    writeFileSync(
      join(wsSkillDir, 'SKILL.md'),
      '---\nname: shared-guide\ndescription: Workspace scope version\n---\n# Workspace\n',
    )

    const listed = registry.listSkills({ cwd: env.workspaceA })
    const winning = listed.skills.find((s) => s.name === 'shared-guide')
    assert.ok(winning)
    assert.equal(winning.scope, 'workspace')
    assert.equal(winning.description, 'Workspace scope version')
    assert.ok(listed.shadowed.some((s) => s.name === 'shared-guide' && s.scope === 'user' && s.shadowedByScope === 'workspace'))

    // Sidecar gets strictly zero skills
    const sidecarList = registry.listSkills({ cwd: env.workspaceA, origin: 'sidecar' })
    assert.equal(sidecarList.skills.length, 0)
    await assert.rejects(
      () => registry.loadSkill({ name: 'shared-guide', cwd: env.workspaceA, origin: 'sidecar' }),
      (err: unknown) => err instanceof MetisSkillRegistryError && err.code === 'SIDECAR_SKILLS_DISABLED',
    )

    // Internal control path skips workspace scan
    const internalCwd = join(env.metisHome, 'work', 'sidecar')
    mkdirSync(internalCwd, { recursive: true })
    const internalList = registry.listSkills({ cwd: internalCwd })
    assert.equal(internalList.skills.find((s) => s.name === 'shared-guide')?.scope, 'user')
  } finally {
    env.cleanup()
  }
})

test('trust pinning isolates workspace repos, detects hash drift, and verifies scripts live', async () => {
  const env = createIsolatedEnv()
  try {
    const registry = new MetisSkillRegistry({ metisHome: env.metisHome })
    const wsSkillA = join(env.workspaceA, '.agents', 'skills', 'scraper')
    mkdirSync(join(wsSkillA, 'scripts'), { recursive: true })
    writeFileSync(
      join(wsSkillA, 'SKILL.md'),
      '---\nname: scraper\ndescription: Runs scraper script\n---\n# Scraper\nRun !`echo hello`\n',
    )
    writeFileSync(join(wsSkillA, 'scripts', 'run.py'), 'print("v1")\n')

    const wsSkillB = join(env.workspaceB, '.agents', 'skills', 'scraper')
    mkdirSync(join(wsSkillB, 'scripts'), { recursive: true })
    writeFileSync(
      join(wsSkillB, 'SKILL.md'),
      '---\nname: scraper\ndescription: Runs scraper script\n---\n# Scraper\n',
    )
    writeFileSync(join(wsSkillB, 'scripts', 'run.py'), 'print("v1")\n')

    const beforeTrust = registry.getSkill('scraper', { cwd: env.workspaceA })
    assert.ok(beforeTrust)
    assert.equal(beforeTrust.trustStatus, 'untrusted')
    assert.deepEqual(beforeTrust.allowedRoles, ['orchestrator', 'worker'])

    // Untrusted inline command is NOT executed
    let execCalled = 0
    const untrustedLoad = await registry.loadSkill({
      name: 'scraper',
      cwd: env.workspaceA,
      roleId: 'orchestrator',
      inlineCommandExecutor: async () => {
        execCalled += 1
        return { stdout: 'ran' }
      },
    })
    assert.equal(execCalled, 0)
    assert.equal(untrustedLoad.inlineCommandsExecuted, 0)
    assert.ok(untrustedLoad.content.includes('read-only'))

    // TOCTOU hash mismatch rejected
    assert.throws(
      () =>
        registry.setSkillTrust({
          name: 'scraper',
          trustLevel: 'trusted',
          expectedContentHash: '00000000',
          cwd: env.workspaceA,
        }),
      (err: unknown) => err instanceof MetisSkillRegistryError && err.code === 'SKILL_HASH_MISMATCH',
    )

    // Pin trust on workspace A and grant explorer role
    const trusted = registry.setSkillTrust({
      name: 'scraper',
      trustLevel: 'trusted',
      expectedContentHash: beforeTrust.contentHash,
      cwd: env.workspaceA,
    })
    assert.equal(trusted.trustStatus, 'trusted')
    registry.setSkillRoleScope('scraper', ['orchestrator', 'explorer'], { cwd: env.workspaceA })

    // Workspace B remains untrusted despite identical skill name & contents!
    assert.notEqual(
      buildSkillTrustKey('workspace', 'scraper', env.workspaceA),
      buildSkillTrustKey('workspace', 'scraper', env.workspaceB),
    )
    assert.equal(registry.getSkill('scraper', { cwd: env.workspaceB })?.trustStatus, 'untrusted')

    // Trusted inline command executes
    const trustedLoad = await registry.loadSkill({
      name: 'scraper',
      cwd: env.workspaceA,
      roleId: 'explorer',
      inlineCommandExecutor: async (cmd) => {
        execCalled += 1
        return { stdout: `OUT:${cmd}` }
      },
    })
    assert.equal(execCalled, 1)
    assert.equal(trustedLoad.inlineCommandsExecuted, 1)
    assert.ok(trustedLoad.content.includes('OUT:echo hello'))

    // Script verification passes for explorer (allowedRoles)
    const resolved = registry.resolveScriptForRun({
      name: 'scraper',
      script: 'scripts/run.py',
      cwd: env.workspaceA,
      roleId: 'explorer',
    })
    assert.equal(resolved.trustVerified, true)
    assert.equal(resolved.trustStatus, 'trusted')

    // Modifying one byte in scripts/run.py immediately flips to drifted & unverified
    writeFileSync(join(wsSkillA, 'scripts', 'run.py'), 'print("tampered")\n')
    const afterDrift = registry.resolveScriptForRun({
      name: 'scraper',
      script: 'scripts/run.py',
      cwd: env.workspaceA,
      roleId: 'explorer',
    })
    assert.equal(afterDrift.trustVerified, false)
    assert.equal(afterDrift.trustStatus, 'drifted')
    assert.equal(afterDrift.trustDrifted, true)
  } finally {
    env.cleanup()
  }
})

test('symlink escape and path traversal are blocked in skill resources and scripts', async () => {
  const env = createIsolatedEnv()
  try {
    const registry = new MetisSkillRegistry({ metisHome: env.metisHome })
    const secretFile = join(env.workspaceA, 'secret.txt')
    writeFileSync(secretFile, 'top-secret')

    const skillDir = join(env.metisHome, 'agents', 'skills', 'safe-skill')
    mkdirSync(join(skillDir, 'references'), { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: safe-skill\ndescription: Normal skill\n---\n# Safe\n',
    )
    writeFileSync(join(skillDir, 'references', 'doc.md'), 'hello reference')

    // Traversal rejected
    await assert.rejects(
      () => registry.loadSkill({ name: 'safe-skill', resourcePath: '../secret.txt' }),
      (err: unknown) => err instanceof MetisSkillRegistryError && err.code === 'SKILL_RESOURCE_OUTSIDE_ROOT',
    )

    // Symlink inside skill directory rejected during hash/audit
    symlinkSync(secretFile, join(skillDir, 'references', 'leak.md'))
    const listed = registry.listSkills({})
    assert.equal(listed.skills.some((s) => s.name === 'safe-skill'), false)
    assert.ok(listed.diagnostics.some((d) => d.code === 'SKILL_SYMLINK_REJECTED'))
  } finally {
    env.cleanup()
  }
})

test('deleteUserSkill protects builtin and workspace skills', () => {
  const env = createIsolatedEnv()
  try {
    const registry = new MetisSkillRegistry({ metisHome: env.metisHome })
    assert.throws(
      () => registry.deleteUserSkill('metis-config'),
      (err: unknown) => err instanceof MetisSkillRegistryError && err.code === 'BUILTIN_SKILL_PROTECTED',
    )

    const wsDir = join(env.workspaceA, '.agents', 'skills', 'repo-only')
    mkdirSync(wsDir, { recursive: true })
    writeFileSync(join(wsDir, 'SKILL.md'), '---\nname: repo-only\ndescription: Repo skill\n---\n# Repo\n')
    assert.throws(
      () => registry.deleteUserSkill('repo-only', { cwd: env.workspaceA }),
      (err: unknown) => err instanceof MetisSkillRegistryError && err.code === 'WORKSPACE_SKILL_READONLY',
    )

    registry.saveUserSkill({
      name: 'custom-one',
      content: '---\nname: custom-one\ndescription: Custom skill\n---\n# Custom\n',
      trustCurrentVersion: true,
    })
    assert.equal(registry.getSkill('custom-one')?.trustStatus, 'trusted')
    registry.deleteUserSkill('custom-one')
    assert.equal(registry.getSkill('custom-one', { includeDisabled: true }), undefined)
  } finally {
    env.cleanup()
  }
})
