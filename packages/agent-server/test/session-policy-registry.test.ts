import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import { MetisRoleRegistry } from '../src/roles.ts'
import {
  MAX_GRANT_SESSIONS,
  MAX_GRANTS_PER_SESSION,
  MetisSessionPolicyRegistry,
} from '../src/session-policy-registry.ts'

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

describe('MetisSessionPolicyRegistry — 4-state evaluation, Session Grants, and DSH agent-base bridge', () => {
  it('stays lazy until mutated, persists passive metadata without secrets, and dedupes in-memory grants', () => {
    const metisHome = makeTempDir('metis-session-policy-')
    const cwd = join(metisHome, 'repo')
    let nowMs = 1_700_000_000_000
    let seq = 0
    try {
      const roleRegistry = new MetisRoleRegistry({
        rolesDir: join(metisHome, 'roles'),
        hostConfigDir: join(metisHome, 'host'),
      })
      const registry = new MetisSessionPolicyRegistry({
        metisHome,
        roleRegistry,
        now: () => nowMs,
        idGen: () => `grant-${++seq}`,
      })

      assert.equal(existsSync(join(metisHome, 'sessions-meta.json')), false)

      registry.bindSessionRole('dsh-1', {
        roleId: 'default',
        cwd,
        workContext: 'Secret runtime work context that stays in memory only',
      })
      assert.equal(existsSync(join(metisHome, 'sessions-meta.json')), true)
      const persistedText = readFileSync(join(metisHome, 'sessions-meta.json'), 'utf8')
      assert.equal(persistedText.includes('Secret runtime work context'), false)
      assert.equal(persistedText.includes('DIRENV_DIFF'), false)

      // Session grant deduplication by (capability, scopeKey)
      const g1 = registry.addGrant('dsh-1', {
        capability: 'terminal.exec',
        scopeKey: 'npm test',
        label: 'Run npm test',
        match: { commands: ['npm test*'] },
      })
      assert.equal(g1.grants.length, 1)
      const g2 = registry.addGrant('dsh-1', {
        capability: 'terminal.exec',
        scopeKey: 'npm test',
        label: 'Run npm test (updated)',
        match: { commands: ['npm test*'] },
      })
      assert.equal(g2.grants.length, 1)
      assert.equal(g2.grant.label, 'Run npm test (updated)')

      // Reload from disk normalizes legacy 'default' alias to canonical 'orchestrator'
      // and restores persisted MetisSessionGrant entries (Invariant I8).
      const reloaded = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
      assert.equal(reloaded.getSessionBinding('dsh-1')?.roleId, 'orchestrator')
      assert.equal(reloaded.getSessionBinding('dsh-1')?.cwd, cwd)
      assert.equal(reloaded.listGrants('dsh-1').length, 1)
      assert.equal(reloaded.listGrants('dsh-1')[0]?.label, 'Run npm test (updated)')

      // Persisted grants still obey Global Baseline deny / ask_strict redlines
      const strictEval = reloaded.evaluateSessionTool('dsh-1', {
        capability: 'terminal.exec',
        command: 'git push --force origin main',
      })
      assert.equal(strictEval?.effectiveDecision, 'ask_strict')
      const denyEval = reloaded.evaluateSessionTool('dsh-1', {
        capability: 'fs.read',
        path: join(cwd, '.env'),
      })
      assert.equal(denyEval?.effectiveDecision, 'deny')

      // Archiving a session clears persisted grants immediately
      assert.equal(reloaded.onSessionArchived('dsh-1'), true)
      const afterArchive = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
      assert.deepEqual(afterArchive.listGrants('dsh-1'), [])

      // Deleting a session also clears persisted grants and drops malformed grants fail-closed
      afterArchive.addGrant('dsh-2', {
        capability: 'terminal.exec',
        scopeKey: 'pnpm test',
        label: 'Run pnpm test',
        match: { commands: ['pnpm test*'] },
      })
      const metaPath = join(metisHome, 'sessions-meta.json')
      const rawMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
        version: 1
        sessions: Record<string, Record<string, unknown>>
      }
      rawMeta.sessions['dsh-2'] = {
        ...(rawMeta.sessions['dsh-2'] ?? {}),
        grants: [
          ...((rawMeta.sessions['dsh-2']?.grants as unknown[]) ?? []),
          { id: 'bad-grant', capability: 'bogus.cap', scopeKey: '', label: '' },
        ],
      }
      writeFileSync(metaPath, JSON.stringify(rawMeta, null, 2), 'utf8')
      const afterCorruptGrant = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
      assert.equal(afterCorruptGrant.listGrants('dsh-2').length, 1)
      assert.equal(afterCorruptGrant.listGrants('dsh-2')[0]?.scopeKey, 'pnpm test')

      afterCorruptGrant.markSessionDeleted('dsh-2')
      const afterDelete = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
      assert.deepEqual(afterDelete.listGrants('dsh-2'), [])
    } finally {
      safeRemoveTree(metisHome)
    }
  })

  it('evaluates 4-state decisions where Session Grants upgrade ask only, never ask_strict or deny', () => {
    const metisHome = makeTempDir('metis-4state-')
    const cwd = join(metisHome, 'workspace')
    try {
      const roleRegistry = new MetisRoleRegistry({
        rolesDir: join(metisHome, 'roles'),
        hostConfigDir: join(metisHome, 'host'),
      })
      const registry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
      registry.bindSessionRole('sess-1', { roleId: 'default', cwd })

      // Normal command -> ask
      const normalBefore = registry.evaluateSessionTool('sess-1', {
        capability: 'terminal.exec',
        command: 'pnpm test',
      })
      assert.equal(normalBefore?.effectiveDecision, 'ask')

      // High-risk force push -> ask_strict (Global Baseline floor)
      const strictBefore = registry.evaluateSessionTool('sess-1', {
        capability: 'terminal.exec',
        command: 'git push --force origin main',
      })
      assert.equal(strictBefore?.effectiveDecision, 'ask_strict')

      // Reading .env -> deny (Global Baseline redline)
      const envDeny = registry.evaluateSessionTool('sess-1', {
        capability: 'fs.read',
        path: '.env',
        inWorkspace: true,
      })
      assert.equal(envDeny?.effectiveDecision, 'deny')

      // Add broad terminal.exec session grant
      registry.addGrant('sess-1', {
        capability: 'terminal.exec',
        scopeKey: 'all-shell',
        label: 'Allow shell in session',
      })

      // ask -> upgraded to allow
      const normalAfter = registry.evaluateSessionTool('sess-1', {
        capability: 'terminal.exec',
        command: 'pnpm test',
      })
      assert.equal(normalAfter?.effectiveDecision, 'allow')
      assert.equal(normalAfter?.source, 'session_grant')

      // ask_strict -> STILL ask_strict (NEVER bypassed by Session Grants!)
      const strictAfter = registry.evaluateSessionTool('sess-1', {
        capability: 'terminal.exec',
        command: 'git push --force origin main',
      })
      assert.equal(strictAfter?.effectiveDecision, 'ask_strict')

      // onAsk: 'deny' converts ask & ask_strict into deny
      registry.bindSessionRole('sess-headless', { roleId: 'default', cwd, onAsk: 'deny' })
      assert.equal(
        registry.evaluateSessionTool('sess-headless', {
          capability: 'terminal.exec',
          command: 'pnpm test',
        })?.effectiveDecision,
        'deny',
      )
    } finally {
      safeRemoveTree(metisHome)
    }
  })

  it('bridges DSH via asAgentBaseProvider() including Work OS onDshSessionPolicy work_signal under read-only role', () => {
    const metisHome = makeTempDir('metis-dsh-bridge-')
    const cwd = join(metisHome, 'repo')
    try {
      const roleRegistry = new MetisRoleRegistry({
        rolesDir: join(metisHome, 'roles'),
        hostConfigDir: join(metisHome, 'host'),
      })
      const registry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
      const provider = registry.asAgentBaseProvider()

      // Legacy unbound DSH session returns undefined (falls through cleanly to legacy permissionPresets)
      assert.equal(provider.evaluateTool('dsh-legacy', { name: 'bash', arguments: { command: 'ls' } }), undefined)
      assert.equal(provider.getPromptSections('dsh-legacy', { model: 'deepseek-chat' }), undefined)
      assert.equal(provider.getDeniedToolNames('dsh-legacy'), undefined)

      // Work OS read-only DSH session bound to explorer + onDshSessionPolicy allowing work_signal
      registry.bindSessionRole('dsh-work-ro', { roleId: 'explorer', cwd })
      registry.setDshWorkPolicy('dsh-work-ro', {
        allowedMcpVerbs: ['work_query', 'work_recall', 'work_signal'],
        allowWorkspaceWrite: false,
      })

      assert.equal(
        provider.evaluateTool('dsh-work-ro', {
          name: 'mcp__metis-work__work_signal',
          arguments: { kind: 'progress', summary: 'Found root cause' },
        })?.decision,
        'allow',
      )
      assert.equal(
        provider.evaluateTool('dsh-work-ro', {
          name: 'mcp__metis-work__work_query',
          arguments: { workId: 'wrk_1' },
        })?.decision,
        'allow',
      )
      assert.equal(
        provider.evaluateTool('dsh-work-ro', {
          name: 'mcp__metis-work__work_mutate',
          arguments: { op: 'advance', workId: 'wrk_1' },
        })?.decision,
        'deny',
      )
      assert.equal(
        provider.evaluateTool('dsh-work-ro', {
          name: 'write',
          arguments: { path: join(cwd, 'src/a.ts') },
        })?.decision,
        'deny',
      )
      assert.equal(
        provider.evaluateTool('dsh-work-ro', {
          name: 'read',
          arguments: { path: join(cwd, 'src/a.ts') },
        })?.decision,
        'allow',
      )
      assert.equal(
        provider.evaluateTool('dsh-work-ro', {
          name: 'read',
          arguments: { path: join(cwd, '.env') },
        })?.decision,
        'deny',
      )
      assert.equal(
        provider.evaluateTool('dsh-work-ro', {
          name: 'read',
          arguments: { path: join(cwd, '.env.example') },
        })?.decision,
        'allow',
      )

      const deniedTools = provider.getDeniedToolNames('dsh-work-ro') ?? []
      assert.ok(deniedTools.includes('write'))
      assert.ok(deniedTools.includes('edit'))
      assert.ok(deniedTools.includes('apply_patch'))
      assert.ok(deniedTools.includes('bash'))
      assert.ok(deniedTools.includes('subagent'))

      // Prompt sections omit Layer 1 (metis-identity) since agent-base already registers it
      const sections = provider.getPromptSections('dsh-work-ro', { model: 'gemini-3-pro' }) ?? []
      assert.deepEqual(
        sections.map((s) => s.id),
        ['metis-role', 'metis-runtime-boundaries'],
      )
      assert.match(sections[0]!.content, /<TOOL_CALL_MANDATE>/)
      assert.match(sections[1]!.content, /<ROLE_BOUNDARIES>/)

      // Built-in planner is strictly read-only: write/edit/apply_patch AND bash are denied
      registry.bindSessionRole('dsh-planner', { roleId: 'planner', cwd })
      assert.equal(
        provider.evaluateTool('dsh-planner', {
          name: 'apply_patch',
          arguments: {
            patch: ['*** Begin Patch', '*** Update File: docs/spec.md', '*** End Patch'].join('\n'),
          },
        })?.decision,
        'deny',
      )
      const plannerDenied = provider.getDeniedToolNames('dsh-planner') ?? []
      assert.ok(plannerDenied.includes('write'))
      assert.ok(plannerDenied.includes('bash'))

      // Scoped custom role apply_patch touching both allowed docs/ and disallowed src/ fails closed (deny),
      // while docs-only patch is allowed
      roleRegistry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'scoped-docs-writer',
          name: 'Scoped Docs Writer',
          description: 'Allows docs/** only',
          capabilities: ['fs.read', 'fs.write'],
          permissions: {
            sandbox: 'read-only',
            defaults: { 'fs.read': 'allow' },
            rules: [
              { capability: 'fs.write', effect: 'allow', match: { paths: ['docs/**'] } },
              { capability: 'fs.write', effect: 'deny', match: { paths: ['**'] } },
            ],
          },
          prompt: 'Scoped docs writer.',
        },
      })
      registry.bindSessionRole('dsh-scoped-docs', { roleId: 'scoped-docs-writer', cwd })
      assert.equal(
        provider.evaluateTool('dsh-scoped-docs', {
          name: 'apply_patch',
          arguments: {
            patch: [
              '*** Begin Patch',
              '*** Update File: docs/spec.md',
              '*** Update File: src/secret.ts',
              '*** End Patch',
            ].join('\n'),
          },
        })?.decision,
        'deny',
      )
      assert.equal(
        provider.evaluateTool('dsh-scoped-docs', {
          name: 'apply_patch',
          arguments: {
            patch: ['*** Begin Patch', '*** Update File: docs/spec.md', '*** End Patch'].join('\n'),
          },
        })?.decision,
        'allow',
      )
      const scopedDocsDenied = provider.getDeniedToolNames('dsh-scoped-docs') ?? []
      assert.equal(scopedDocsDenied.includes('write'), false)
      assert.ok(scopedDocsDenied.includes('bash'))

      // Default role with destructive work_mutate op -> ask_strict
      registry.bindSessionRole('dsh-default', { roleId: 'default', cwd })
      assert.equal(
        provider.evaluateTool('dsh-default', {
          name: 'mcp__metis-work__work_mutate',
          arguments: { op: 'compost', workId: 'wrk_9' },
        })?.decision,
        'ask_strict',
      )

      // Sidecar origin: hard zero-tool isolation (all read/search/write/shell/ui/media/work/config/mcp tools denied)
      registry.bindSessionRole('dsh-sidecar', { roleId: 'explorer', origin: 'sidecar', cwd })
      const sidecarDenied = provider.getDeniedToolNames('dsh-sidecar') ?? []
      assert.ok(sidecarDenied.includes('write'))
      assert.ok(sidecarDenied.includes('edit'))
      assert.ok(sidecarDenied.includes('apply_patch'))
      assert.ok(sidecarDenied.includes('bash'))
      assert.ok(sidecarDenied.includes('glob'))
      assert.ok(sidecarDenied.includes('grep'))
      assert.ok(sidecarDenied.includes('list_dir'))
      assert.ok(sidecarDenied.includes('ask_user'))
      assert.ok(sidecarDenied.includes('todo_write'))
      assert.ok(sidecarDenied.includes('update_plan'))
      assert.ok(sidecarDenied.includes('generate_image'))
      assert.ok(sidecarDenied.includes('config_read'))
      assert.ok(sidecarDenied.includes('config_propose'))
      assert.ok(sidecarDenied.includes('work_query'))
      assert.ok(sidecarDenied.includes('work_mutate'))
      assert.ok(sidecarDenied.includes('mcp__metis-work__work_query'))
      assert.ok(sidecarDenied.includes('mcp__*'))
      assert.equal(provider.getSessionOrigin?.('dsh-sidecar'), 'sidecar')
      assert.equal(
        provider.evaluateTool('dsh-sidecar', {
          name: 'write',
          arguments: { path: join(cwd, 'docs/guide.md') },
        })?.decision,
        'deny',
      )
      assert.equal(
        provider.evaluateTool('dsh-sidecar', {
          name: 'work_query',
          arguments: { op: 'digest' },
        })?.decision,
        'deny',
      )

      // Work OS fallback role synthesis: !allowWorkspaceWrite + work_mutate resolves fail-closed read-only explorer + work.mutate
      registry.setDshWorkPolicy('dsh-work-router-fallback', {
        allowedMcpVerbs: ['work_query', 'work_recall', 'work_signal', 'work_mutate'],
        allowWorkspaceWrite: false,
      })
      const routerFallbackCaps = provider.getSessionCapabilities('dsh-work-router-fallback') ?? []
      assert.ok(routerFallbackCaps.includes('work.mutate'))
      assert.equal(routerFallbackCaps.includes('fs.write'), false)
      assert.equal(routerFallbackCaps.includes('terminal.exec'), false)
      assert.equal(routerFallbackCaps.includes('agents.delegate'), false)
      assert.ok((provider.getDeniedToolNames('dsh-work-router-fallback') ?? []).includes('write'))
      assert.equal(
        provider.evaluateTool('dsh-work-router-fallback', {
          name: 'write',
          arguments: { path: join(cwd, 'src/a.ts') },
        })?.decision,
        'deny',
      )
      assert.equal(
        provider.evaluateTool('dsh-work-router-fallback', {
          name: 'mcp__metis-work__work_mutate',
          arguments: { op: 'advance', workId: 'wrk_2' },
        })?.decision,
        'allow',
      )
      assert.equal(
        provider.evaluateTool('dsh-work-router-fallback', {
          name: 'work_mutate',
          arguments: { op: 'compost', workId: 'wrk_2' },
        })?.decision,
        'deny',
      )

      // Built-in planner denies ALL workspace writes (.metis/plans/spec.md, docs/guide.md, src/app.ts)
      assert.equal(
        provider.evaluateTool('dsh-planner', {
          name: 'write',
          arguments: { path: join(cwd, '.metis/plans/spec.md') },
        })?.decision,
        'deny',
      )
      assert.equal(
        provider.evaluateTool('dsh-planner', {
          name: 'write',
          arguments: { path: join(cwd, 'docs/guide.md') },
        })?.decision,
        'deny',
      )
      // Scoped docs-writer allows docs/guide.md and denies src/app.ts
      assert.equal(
        provider.evaluateTool('dsh-scoped-docs', {
          name: 'write',
          arguments: { path: join(cwd, 'docs/guide.md') },
        })?.decision,
        'allow',
      )
      assert.equal(
        provider.evaluateTool('dsh-planner', {
          name: 'write',
          arguments: { path: join(cwd, 'src/app.ts') },
        })?.decision,
        'deny',
      )
    } finally {
      safeRemoveTree(metisHome)
    }
  })

  it('C3 + C5 + Minors #5 & #6 + M8: enforces apply_patch Move to & empty patch, move_file src+dst, homeDir ~/, metis_work & allowWorkspaceWrite, unknown DSH tools, and LRU-bounded grants', () => {
    const metisHome = makeTempDir('metis-session-policy-fixes-')
    const cwd = join(metisHome, 'repo')
    const fakeHome = join(metisHome, 'fake-home')
    try {
      const roleRegistry = new MetisRoleRegistry({
        rolesDir: join(metisHome, 'roles'),
        hostConfigDir: join(metisHome, 'host'),
      })
      roleRegistry.saveGlobalBaseline({
        schemaVersion: 1,
        rules: [
          ...roleRegistry.getGlobalBaseline().rules,
          {
            capability: 'fs.read',
            effect: 'deny',
            match: { paths: ['~/private-vault/**'] },
            reason: 'Deny reading private home vault',
          },
        ],
      })

      const registry = new MetisSessionPolicyRegistry({
        metisHome,
        roleRegistry,
        homeDir: fakeHome,
      })
      const provider = registry.asAgentBaseProvider()

      // C3: apply_patch `*** Move to:` checked & zero-path apply_patch fails closed (deny)
      registry.bindSessionRole('dsh-planner-c3', { roleId: 'planner', cwd })
      assert.equal(
        provider.evaluateTool('dsh-planner-c3', {
          name: 'apply_patch',
          arguments: {
            patch: [
              '*** Begin Patch',
              '*** Update File: docs/spec.md',
              '*** Move to: src/escaped.ts',
              '*** End Patch',
            ].join('\n'),
          },
        })?.decision,
        'deny',
      )
      assert.equal(
        provider.evaluateTool('dsh-planner-c3', {
          name: 'apply_patch',
          arguments: { patch: '*** Begin Patch\n*** End Patch' },
        })?.decision,
        'deny',
      )

      registry.bindSessionRole('dsh-default-c3', { roleId: 'default', cwd })
      assert.equal(
        provider.evaluateTool('dsh-default-c3', {
          name: 'apply_patch',
          arguments: {
            patch: [
              '*** Begin Patch',
              '*** Update File: docs/a.md',
              '*** Move to: .env',
              '*** End Patch',
            ].join('\n'),
          },
        })?.decision,
        'deny',
      )

      // C3: move / move_file / rename_file checks BOTH source AND destination (and fails closed if missing one)
      assert.equal(
        provider.evaluateTool('dsh-default-c3', {
          name: 'move_file',
          arguments: { source: join(cwd, '.env'), destination: join(cwd, 'public.txt') },
        })?.decision,
        'deny',
      )
      assert.equal(
        provider.evaluateTool('dsh-default-c3', {
          name: 'rename_file',
          arguments: { from: join(cwd, 'README.md'), to: join(cwd, '.env') },
        })?.decision,
        'deny',
      )
      roleRegistry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'scoped-docs-c3',
          name: 'Scoped Docs C3',
          description: 'Allows docs/** only for C3 test',
          capabilities: ['fs.read', 'fs.write'],
          permissions: {
            sandbox: 'read-only',
            defaults: { 'fs.read': 'allow' },
            rules: [
              { capability: 'fs.write', effect: 'allow', match: { paths: ['docs/**'] } },
              { capability: 'fs.write', effect: 'deny', match: { paths: ['**'] } },
            ],
          },
          prompt: 'Scoped docs C3.',
        },
      })
      registry.bindSessionRole('dsh-scoped-docs-c3', { roleId: 'scoped-docs-c3', cwd })
      assert.equal(
        provider.evaluateTool('dsh-scoped-docs-c3', {
          name: 'move_file',
          arguments: { source: join(cwd, 'docs/a.md'), destination: join(cwd, 'docs/b.md') },
        })?.decision,
        'allow',
      )
      assert.equal(
        provider.evaluateTool('dsh-scoped-docs-c3', {
          name: 'move_file',
          arguments: { source: join(cwd, 'docs/a.md'), destination: join(cwd, 'src/b.ts') },
        })?.decision,
        'deny',
      )
      assert.equal(
        provider.evaluateTool('dsh-planner-c3', {
          name: 'move_file',
          arguments: { source: join(cwd, 'docs/a.md'), destination: join(cwd, 'docs/b.md') },
        })?.decision,
        'deny',
      )
      assert.equal(
        provider.evaluateTool('dsh-planner-c3', {
          name: 'move',
          arguments: { source: join(cwd, 'src/a.ts'), destination: join(cwd, 'docs/b.md') },
        })?.decision,
        'deny',
      )
      assert.equal(
        provider.evaluateTool('dsh-default-c3', {
          name: 'move_file',
          arguments: { path: join(cwd, 'README.md') },
        })?.decision,
        'deny',
      )

      // C5: homeDir passed into evaluateMetisPermission expands ~/ custom rules + Windows C:.env
      assert.equal(
        provider.evaluateTool('dsh-default-c3', {
          name: 'read',
          arguments: { path: join(fakeHome, 'private-vault/key.txt') },
        })?.decision,
        'deny',
      )
      assert.equal(
        provider.evaluateTool('dsh-default-c3', {
          name: 'read',
          arguments: { path: 'C:.env' },
        })?.decision,
        'deny',
      )

      // Minor #5: metis_work normalized to metis-work even for unknown verbs; allowWorkspaceWrite=false denies terminal.exec
      registry.bindSessionRole('dsh-work-ro-default', { roleId: 'default', cwd })
      registry.setDshWorkPolicy('dsh-work-ro-default', {
        allowedMcpVerbs: ['work_query', 'work_signal'],
        allowWorkspaceWrite: false,
      })
      assert.equal(
        provider.evaluateTool('dsh-work-ro-default', {
          name: 'mcp__metis_work__work_admin_danger',
          arguments: {},
        })?.decision,
        'deny',
      )
      assert.equal(
        provider.evaluateTool('dsh-work-ro-default', {
          name: 'bash',
          arguments: { command: 'echo hello' },
        })?.decision,
        'deny',
      )
      assert.ok((provider.getDeniedToolNames('dsh-work-ro-default') ?? []).includes('bash'))

      // Minor #6: unknown/unmapped DSH tool fails closed to ask (or deny when onAsk='deny')
      assert.equal(
        provider.evaluateTool('dsh-default-c3', {
          name: 'mystery_unmapped_tool',
          arguments: {},
        })?.decision,
        'ask',
      )
      registry.bindSessionRole('dsh-headless-c3', { roleId: 'default', cwd, onAsk: 'deny' })
      assert.equal(
        provider.evaluateTool('dsh-headless-c3', {
          name: 'mystery_unmapped_tool',
          arguments: {},
        })?.decision,
        'deny',
      )

      // M8: bounded grants map (MAX_GRANTS_PER_SESSION=64 and MAX_GRANT_SESSIONS=256 LRU)
      for (let i = 0; i < MAX_GRANTS_PER_SESSION + 10; i += 1) {
        registry.addGrant('sess-cap-per-session', {
          capability: 'terminal.exec',
          scopeKey: `cmd-${i}`,
          label: `cmd-${i}`,
        })
      }
      const cappedList = registry.listGrants('sess-cap-per-session')
      assert.equal(cappedList.length, MAX_GRANTS_PER_SESSION)
      assert.equal(cappedList[0]!.scopeKey, 'cmd-10')
      assert.equal(cappedList[cappedList.length - 1]!.scopeKey, `cmd-${MAX_GRANTS_PER_SESSION + 9}`)

      const lruRegistry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
      for (let s = 0; s < MAX_GRANT_SESSIONS; s += 1) {
        lruRegistry.addGrant(`sess-lru-${s}`, {
          capability: 'terminal.exec',
          scopeKey: 'echo hi',
          label: 'echo hi',
        })
      }
      // Touch sess-lru-0 so sess-lru-1 becomes the oldest LRU entry
      assert.equal(lruRegistry.listGrants('sess-lru-0').length, 1)
      lruRegistry.addGrant('sess-lru-overflow', {
        capability: 'terminal.exec',
        scopeKey: 'echo hi',
        label: 'echo hi',
      })
      assert.equal(lruRegistry.listGrants('sess-lru-0').length, 1)
      assert.equal(lruRegistry.listGrants('sess-lru-1').length, 0)
      assert.equal(lruRegistry.listGrants('sess-lru-overflow').length, 1)
    } finally {
      safeRemoveTree(metisHome)
    }
  })

  it('M6: maps nu, ash, ksh93, mksh to terminal.exec and hides all adapted shell tools for read-only roles', () => {
    const metisHome = makeTempDir('metis-session-policy-m6-')
    const cwd = join(metisHome, 'repo')
    try {
      const roleRegistry = new MetisRoleRegistry({
        rolesDir: join(metisHome, 'roles'),
        hostConfigDir: join(metisHome, 'host'),
      })
      const registry = new MetisSessionPolicyRegistry({ metisHome, roleRegistry })
      const provider = registry.asAgentBaseProvider()

      registry.bindSessionRole('dsh-default-m6', { roleId: 'default', cwd })
      registry.bindSessionRole('dsh-explorer-m6', { roleId: 'explorer', cwd })

      // nu, ash, ksh93, mksh map to terminal.exec (ask on default, ask_strict for force push, deny on explorer)
      for (const shellTool of ['nu', 'ash', 'ksh93', 'mksh'] as const) {
        assert.equal(
          provider.evaluateTool('dsh-default-m6', {
            name: shellTool,
            arguments: { command: 'echo hello' },
          })?.decision,
          'ask',
          `expected ${shellTool} to map to terminal.exec (ask on default)`,
        )
        assert.equal(
          provider.evaluateTool('dsh-default-m6', {
            name: shellTool,
            arguments: { command: 'git push --force origin main' },
          })?.decision,
          'ask_strict',
          `expected ${shellTool} force-push to evaluate ask_strict via Global Baseline`,
        )
        assert.equal(
          provider.evaluateTool('dsh-explorer-m6', {
            name: shellTool,
            arguments: { command: 'echo hello' },
          })?.decision,
          'deny',
          `expected ${shellTool} to be denied on read-only explorer role`,
        )
      }

      // Read-only explorer role hides ALL adapted shell tool names cleanly
      const denied = provider.getDeniedToolNames('dsh-explorer-m6') ?? []
      for (const expectedShell of [
        'bash',
        'zsh',
        'fish',
        'sh',
        'dash',
        'ksh',
        'ksh93',
        'mksh',
        'ash',
        'nu',
        'pwsh',
        'powershell',
        'cmd',
        'job_output',
        'job_list',
        'job_kill',
      ] as const) {
        assert.ok(
          denied.includes(expectedShell),
          `expected read-only DSH_TERMINAL_DENY_LIST to include "${expectedShell}"`,
        )
      }
    } finally {
      safeRemoveTree(metisHome)
    }
  })

  it('M4: includes interrupt_agent in DSH_DELEGATION_DENY_LIST under metisDelegationEnabled and maps it to agents.message', () => {
    const metisHome = makeTempDir('metis-session-policy-m4-')
    const cwd = join(metisHome, 'repo')
    try {
      const roleRegistry = new MetisRoleRegistry({
        rolesDir: join(metisHome, 'roles'),
        hostConfigDir: join(metisHome, 'host'),
      })
      roleRegistry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'message-allowed',
          name: 'Message Allowed',
          description: 'Allows agents.message directly',
          capabilities: ['fs.read', 'agents.message'],
          permissions: {
            sandbox: 'read-only',
            defaults: { 'fs.read': 'allow', 'agents.message': 'allow' },
          },
          delegation: { allow: [], maxDepth: 0 },
          prompt: 'Message helper.',
        },
      })

      const registry = new MetisSessionPolicyRegistry({
        metisHome,
        roleRegistry,
        metisDelegationEnabled: true,
      })
      const provider = registry.asAgentBaseProvider()

      registry.bindSessionRole('dsh-default-m4', { roleId: 'default', cwd })
      registry.bindSessionRole('dsh-explorer-m4', { roleId: 'explorer', cwd })
      registry.bindSessionRole('dsh-msg-allow-m4', { roleId: 'message-allowed', cwd })

      // Under metisDelegationEnabled: true, interrupt_agent is denied in DSH tool surface
      assert.ok(
        (provider.getDeniedToolNames('dsh-default-m4') ?? []).includes('interrupt_agent'),
        'expected interrupt_agent to be denied under metisDelegationEnabled: true',
      )
      assert.ok(
        (provider.getDeniedToolNames('dsh-explorer-m4') ?? []).includes('interrupt_agent'),
        'expected interrupt_agent to be denied for explorer role',
      )

      // Maps to agents.message: denied for explorer (no agents.message), ask for default, allow for message-allowed
      assert.equal(
        provider.evaluateTool('dsh-explorer-m4', {
          name: 'interrupt_agent',
          arguments: { agentId: 'child-1' },
        })?.decision,
        'deny',
      )
      assert.equal(
        provider.evaluateTool('dsh-default-m4', {
          name: 'interrupt_agent',
          arguments: { agentId: 'child-1' },
        })?.decision,
        'ask',
      )
      assert.equal(
        provider.evaluateTool('dsh-msg-allow-m4', {
          name: 'interrupt_agent',
          arguments: { agentId: 'child-1' },
        })?.decision,
        'allow',
      )
    } finally {
      safeRemoveTree(metisHome)
    }
  })

  it('ADR 0013: strips delegation tools at depth exhaustion, injects dynamic roster, and syncs/clears workContext', () => {
    const metisHome = makeTempDir('metis-adr0013-policy-')
    const cwd = join(metisHome, 'workspace')
    try {
      const roleRegistry = new MetisRoleRegistry({
        rolesDir: join(metisHome, 'roles'),
        hostConfigDir: join(metisHome, 'host'),
      })
      const registry = new MetisSessionPolicyRegistry({
        metisHome,
        roleRegistry,
        metisDelegationEnabled: true,
      })
      const provider = registry.asAgentBaseProvider()

      // Root orchestrator (depth 0, maxDepth 2) spawns planner (depth 1, maxDepth 1) -> remainingDepth = 0
      registry.bindSessionRole('orch-root', {
        roleId: 'orchestrator',
        cwd,
        delegationDepth: 0,
      })
      registry.bindSessionRole('planner-depth-1', {
        roleId: 'planner',
        cwd,
        origin: 'subagent',
        parentSessionId: 'orch-root',
        subagentMode: 'continuable',
        delegationDepth: 1,
      })

      // Orchestrator at depth 0 keeps agent_spawn and receives DELEGATION_ROSTER with explorer/planner/worker/reviewer
      const orchDenied = provider.getDeniedToolNames('orch-root') ?? []
      assert.equal(orchDenied.includes('agent_spawn'), false)
      const orchSections = provider.getPromptSections('orch-root', { model: 'gemini-3-pro' }) ?? []
      const orchBoundaries = orchSections.find((s) => s.id === 'metis-runtime-boundaries')!
      assert.match(orchBoundaries.content, /<DELEGATION_ROSTER>/)
      assert.ok(orchBoundaries.content.includes('| `worker` |'))
      assert.ok(orchBoundaries.content.includes('| `planner` |'))

      // Planner at depth 1 under orchestrator has remainingDepth 0 -> agent_spawn denied + DELEGATION_BUDGET_EXHAUSTED
      const plannerDenied = provider.getDeniedToolNames('planner-depth-1') ?? []
      assert.ok(plannerDenied.includes('agent_spawn'))
      const plannerSections = provider.getPromptSections('planner-depth-1') ?? []
      const plannerBoundaries = plannerSections.find((s) => s.id === 'metis-runtime-boundaries')!
      assert.match(plannerBoundaries.content, /<DELEGATED_SUBAGENT>/)
      assert.match(plannerBoundaries.content, /<DELEGATION_BUDGET_EXHAUSTED>/)
      assert.equal(plannerBoundaries.content.includes('<DELEGATION_ROSTER>'), false)

      // Work-bound session: NEVER injects `# Work Context` into System Prompt,
      // structurally omits `reviewer` from DELEGATION_ROSTER (D2), and persists compact delivery cursor!
      registry.bindSessionRole('orch-root', { workId: 'wrk_7' })
      const withWork = provider.getPromptSections('orch-root') ?? []
      assert.equal(withWork.some((s) => s.id === 'metis-work-context'), false)
      const withWorkBoundaries = withWork.find((s) => s.id === 'metis-runtime-boundaries')!
      assert.equal(withWorkBoundaries.content.includes('| `reviewer` |'), false)
      assert.ok(withWorkBoundaries.content.includes('| `worker` |'))

      registry.updateWorkDeliveryCursor('orch-root', {
        lastDeliveredWorkRevision: 3,
        lastDeliveredWorkHash: 'abc123',
        lastDeliveredWorkStage: 'active',
        lastDeliveryKind: 'work_snapshot',
        lastDeliveryByteLength: 512,
      })
      const reloaded = new MetisSessionPolicyRegistry({
        metisHome,
        roleRegistry,
      })
      assert.equal(reloaded.getSessionBinding('orch-root')?.workId, 'wrk_7')
      assert.equal(reloaded.getWorkDeliveryCursor('orch-root')?.lastDeliveredWorkRevision, 3)
      assert.equal(reloaded.getWorkDeliveryCursor('orch-root')?.lastDeliveredWorkHash, 'abc123')
      assert.equal(reloaded.getWorkDeliveryCursor('orch-root')?.lastDeliveredWorkStage, 'active')

      // Unbinding workId resets cursor and restores standalone reviewer in DELEGATION_ROSTER
      registry.bindSessionRole('orch-root', { workId: null })
      assert.equal(registry.getWorkDeliveryCursor('orch-root'), undefined)
      const withoutWork = provider.getPromptSections('orch-root') ?? []
      assert.ok(
        withoutWork.find((s) => s.id === 'metis-runtime-boundaries')!.content.includes('| `reviewer` |'),
      )
    } finally {
      safeRemoveTree(metisHome)
    }
  })
})
