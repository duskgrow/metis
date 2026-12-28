import assert from 'node:assert/strict'
import test from 'node:test'
import { METIS_RUNTIME_ROUTES } from '@metis/protocol'
import {
  buildSkillDetailPath,
  buildSkillsListPath,
  createMetisRuntimeClient,
  type RuntimeJsonTransport,
} from '../src/runtime-client.ts'

test('MetisRuntimeClient skill helpers build encoded paths and round-trip all 11 skill RPCs', async () => {
  assert.equal(buildSkillsListPath(), METIS_RUNTIME_ROUTES.skills)
  assert.equal(
    buildSkillsListPath({ cwd: '/repo/a', roleId: 'orchestrator', includeDisabled: false }),
    `${METIS_RUNTIME_ROUTES.skills}?cwd=%2Frepo%2Fa&roleId=orchestrator&includeDisabled=0`,
  )
  assert.equal(
    buildSkillDetailPath({ name: 'ui-design', cwd: '/repo/a' }),
    `${METIS_RUNTIME_ROUTES.skills}?name=ui-design&cwd=%2Frepo%2Fa`,
  )

  const calls: Array<{ path: string; method?: string; body?: unknown }> = []
  const transport: RuntimeJsonTransport = {
    async fetchJson(path, init) {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ path, method: init?.method, body })
      if (path.startsWith(METIS_RUNTIME_ROUTES.skills) && (!init?.method || init.method === 'GET')) {
        if (path.includes('name=')) {
          return { ok: true, skill: { name: 'ui-design', scope: 'workspace' } }
        }
        return { ok: true, skills: [{ name: 'ui-design' }], shadowed: [], diagnostics: [], catalogDigest: 'abc' }
      }
      if (path === METIS_RUNTIME_ROUTES.skills && init?.method === 'PUT') {
        return { ok: true, skill: { name: 'ui-design', enabled: false } }
      }
      if (path.startsWith(METIS_RUNTIME_ROUTES.skills) && init?.method === 'DELETE') {
        return { ok: true, name: 'ui-design', deleted: true }
      }
      if (path === METIS_RUNTIME_ROUTES.skillsInstall) {
        if ((body as { phase: string }).phase === 'preview') {
          return { ok: true, phase: 'preview', stageId: 'stg_1', expiresAt: '', candidates: [], warnings: [] }
        }
        return { ok: true, phase: 'apply', installed: [] }
      }
      if (path === METIS_RUNTIME_ROUTES.skillsCheckUpdates) {
        return { ok: true, checkedAt: '2026-12-28T00:00:00Z', entries: [] }
      }
      if (path === METIS_RUNTIME_ROUTES.skillsUpdate) {
        if ((body as { phase: string }).phase === 'preview') {
          return { ok: true, phase: 'preview', stageId: 'stg_2', name: 'ui-design' }
        }
        return { ok: true, phase: 'apply', skill: { name: 'ui-design' } }
      }
      if (path === METIS_RUNTIME_ROUTES.skillsDiscoverLocal) {
        return { ok: true, candidates: [], scannedRoots: [] }
      }
      if (path === METIS_RUNTIME_ROUTES.skillsAudit) {
        return { ok: true, name: 'ui-design', scope: 'workspace', audit: { finalRisk: 'low_risk' } }
      }
      if (path.startsWith(METIS_RUNTIME_ROUTES.commands)) {
        return {
          commands: [
            {
              name: 'ui-design',
              description: 'Design skill',
              source: 'skill',
              executionKind: 'prompt',
              skillScope: 'workspace',
              allowedRoles: ['orchestrator', 'worker'],
            },
          ],
        }
      }
      throw new Error(`Unexpected path: ${path}`)
    },
  }

  const client = createMetisRuntimeClient(transport)
  const listed = await client.listSkills({ cwd: '/repo/a' })
  assert.equal(listed.skills.length, 1)
  const detail = await client.getSkill({ name: 'ui-design', cwd: '/repo/a' })
  assert.equal(detail.skill.name, 'ui-design')
  await client.mutateSkill({ action: 'set_enabled', name: 'ui-design', enabled: false })
  await client.deleteSkill({ name: 'ui-design' })
  const prev = await client.previewInstallSkill({ phase: 'preview', source: 'acme/skills' })
  assert.equal(prev.stageId, 'stg_1')
  await client.applyInstallSkill({ phase: 'apply', stageId: 'stg_1', selectedNames: ['a'] })
  await client.checkSkillUpdates({})
  await client.previewSkillUpdate({ phase: 'preview', name: 'ui-design' })
  await client.applySkillUpdate({
    phase: 'apply',
    stageId: 'stg_2',
    name: 'ui-design',
    expectedNewContentHash: 'sha256:1',
    trustLevel: 'trusted',
  })
  await client.discoverLocalSkills({ includeNodeModules: true })
  await client.auditSkill({ name: 'ui-design' })

  const cmds = await client.listCommands({ cwd: '/repo/a' })
  assert.equal(cmds.commands[0]?.skillScope, 'workspace')
  assert.deepEqual(cmds.commands[0]?.allowedRoles, ['orchestrator', 'worker'])
  assert.equal(calls.length, 12)
})
