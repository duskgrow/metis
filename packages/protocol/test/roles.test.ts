import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_METIS_ROLE_ID,
  LEGACY_METIS_ROLE_ID_ALIASES,
  METIS_BUILTIN_CAPABILITIES,
  METIS_BUILTIN_ROLE_LABELS,
  METIS_DELEGATION_INTERACTIONS,
  METIS_ON_ASK_POLICIES,
  METIS_PERMISSION_EFFECTS,
  METIS_ROLE_ARCHETYPES,
  METIS_ROLE_COST_TIERS,
  METIS_ROLE_DISPATCH_CATEGORIES,
  METIS_ROLE_SPECIALIST_TEMPLATES,
  METIS_SANDBOX_LEVELS,
  deriveCompatPermissionModeFromRole,
  diffRoleAgainstBuiltin,
  formatMetisRoleLabel,
  getWorkStageBadgeForArchetype,
  isLegacyRoleIdAlias,
  isValidMetisCapabilityId,
  isValidRoleId,
  mergeRoleOverridePatch,
  parseMetisGlobalPermissionBaseline,
  parseMetisRoleArchetype,
  parseMetisRoleOverridePatch,
  parseMetisRoleSpec,
  parseMetisSessionGrant,
  parseRoleDocument,
  parseRoleMarkdown,
  resolveCanonicalRoleId,
  resolveMetisRoleArchetype,
  serializeRoleMarkdown,
  serializeRoleOverrideMarkdown,
  type MetisGlobalPermissionBaseline,
  type MetisRoleSpec,
  type MetisSessionGrant,
} from '../dist/index.js'

describe('Metis Capabilities & Role ID validation', () => {
  it('exposes canonical constants', () => {
    assert.deepEqual(METIS_BUILTIN_CAPABILITIES, [
      'fs.read',
      'fs.write',
      'terminal.exec',
      'search.code',
      'web.search',
      'media.generate_image',
      'ui.ask_user',
      'ui.steps',
      'agents.delegate',
      'agents.message',
      'work.read',
      'work.signal',
      'work.mutate',
      'metis.config',
    ])
    assert.deepEqual(METIS_PERMISSION_EFFECTS, ['allow', 'ask', 'ask_strict', 'deny'])
    assert.deepEqual(METIS_SANDBOX_LEVELS, ['read-only', 'workspace-write', 'unrestricted'])
    assert.deepEqual(METIS_ON_ASK_POLICIES, ['prompt', 'deny'])
    assert.deepEqual(METIS_DELEGATION_INTERACTIONS, ['continuable', 'one_shot'])
  })

  it('validates built-in and MCP capability IDs while rejecting traversal and whitespace', () => {
    for (const cap of METIS_BUILTIN_CAPABILITIES) {
      assert.equal(isValidMetisCapabilityId(cap), true, `Expected ${cap} to be valid`)
    }

    const validMcp = [
      'mcp:*',
      'mcp:github',
      'mcp:metis-work',
      'mcp:github/*',
      'mcp:github/list_issues',
      'mcp:corp.server:v1/read-doc.v2',
    ]
    for (const cap of validMcp) {
      assert.equal(isValidMetisCapabilityId(cap), true, `Expected ${cap} to be valid`)
    }

    const invalid = [
      '',
      'unknown.capability',
      'fs.read ',
      ' fs.read',
      'mcp:',
      'mcp:../etc',
      'mcp:github/../secret',
      'mcp:github/a b',
      'mcp:github\ntool',
      'mcp:/tool',
      'mcp:github/',
      'mcp:github/a/b',
      'mcp:github;rm',
      'mcp:..',
    ]
    for (const cap of invalid) {
      assert.equal(isValidMetisCapabilityId(cap), false, `Expected ${JSON.stringify(cap)} to be invalid`)
    }
  })

  it('validates role IDs strictly', () => {
    assert.equal(isValidRoleId('coder'), true)
    assert.equal(isValidRoleId('pr_reviewer-2'), true)
    assert.equal(isValidRoleId('a'.repeat(48)), true)

    for (const bad of ['', 'Coder', '-coder', '_coder', 'a'.repeat(49), 'code reviewer', 'a/b', '../x']) {
      assert.equal(isValidRoleId(bad), false, `Expected ${JSON.stringify(bad)} to be invalid`)
    }
  })
})

describe('parseMetisRoleSpec, parseMetisGlobalPermissionBaseline, parseMetisSessionGrant', () => {
  const validRoleInput: MetisRoleSpec = {
    schemaVersion: 1,
    id: 'reviewer',
    name: 'Code Reviewer',
    description: 'Read-only PR reviewer with scoped review output',
    source: 'builtin',
    capabilities: ['fs.read', 'search.code', 'work.read', 'work.signal', 'mcp:github/list_issues'],
    permissions: {
      sandbox: 'read-only',
      onAsk: 'prompt',
      defaults: {
        'fs.read': 'allow',
        'mcp:github': 'ask',
      },
      rules: [
        {
          capability: 'fs.write',
          effect: 'allow',
          match: { paths: ['.metis/reviews/**'], excludePaths: ['.metis/reviews/.env'] },
          reason: 'Allow writing review notes',
        },
      ],
    },
    delegation: {
      allow: ['researcher', '*'],
      maxDepth: 2,
      allowedSubagents: ['researcher'],
      maxChildren: 3,
      interaction: 'continuable',
    },
    runtime: {
      engineAffinity: 'acp:claude',
      preferredModel: null,
      effort: 'high',
      excludeEngineDefaults: false,
      workRole: 'reviewer',
    },
    promptOverlays: {
      dsh: 'Keep responses concise.',
      acp: 'Use structured checklists.',
    },
    prompt: '# Code Reviewer\n\nInspect diffs carefully.',
  }

  it('parses a complete valid role spec cleanly', () => {
    const parsed = parseMetisRoleSpec(validRoleInput)
    assert.deepEqual(parsed, validRoleInput)
  })

  it('preserves overridesBuiltin: true, omits falsy/absent values, and rejects non-boolean values', () => {
    const withOverride = parseMetisRoleSpec({
      ...validRoleInput,
      source: 'user',
      overridesBuiltin: true,
    })
    assert.equal(withOverride.overridesBuiltin, true)

    const withFalse = parseMetisRoleSpec({
      ...validRoleInput,
      source: 'user',
      overridesBuiltin: false,
    })
    assert.equal(withFalse.overridesBuiltin, undefined)
    assert.equal(Object.prototype.hasOwnProperty.call(withFalse, 'overridesBuiltin'), false)

    const withoutField = parseMetisRoleSpec({ ...validRoleInput, source: 'user' })
    assert.equal(Object.prototype.hasOwnProperty.call(withoutField, 'overridesBuiltin'), false)

    for (const badValue of ['true', 'false', 1, 0, null, {}, []]) {
      assert.throws(
        () => parseMetisRoleSpec({ ...validRoleInput, overridesBuiltin: badValue }),
        /overridesBuiltin/i,
      )
    }

    // Markdown serialization intentionally omits runtime-only overridesBuiltin metadata
    const md = serializeRoleMarkdown(withOverride)
    assert.equal(md.includes('overridesBuiltin'), false)
    assert.equal(parseRoleMarkdown(md).overridesBuiltin, undefined)
  })

  it('accepts all built-in and work runtime.workRole values', () => {
    for (const workRole of ['execute', 'worker', 'router', 'plan', 'ask', 'audit', 'hygiene']) {
      const parsed = parseMetisRoleSpec({
        ...validRoleInput,
        runtime: { ...validRoleInput.runtime, workRole },
      })
      assert.equal(parsed.runtime?.workRole, workRole)
    }
  })

  it('rejects invalid schemaVersion, roleId, capability, effect, sandbox, and unknown match keys', () => {
    assert.throws(() => parseMetisRoleSpec(null), /expected an object/i)
    assert.throws(
      () => parseMetisRoleSpec({ ...validRoleInput, schemaVersion: 2 }),
      /schemaVersion/i,
    )
    assert.throws(() => parseMetisRoleSpec({ ...validRoleInput, id: 'Bad_ID' }), /role id/i)
    assert.throws(() => parseMetisRoleSpec({ ...validRoleInput, name: '   ' }), /role name/i)
    assert.throws(
      () => parseMetisRoleSpec({ ...validRoleInput, capabilities: ['fs.read', 'bad.cap'] }),
      /capability/i,
    )
    assert.throws(
      () =>
        parseMetisRoleSpec({
          ...validRoleInput,
          permissions: { sandbox: 'full' },
        }),
      /sandbox/i,
    )
    assert.throws(
      () =>
        parseMetisRoleSpec({
          ...validRoleInput,
          permissions: {
            sandbox: 'workspace-write',
            defaults: { 'fs.write': 'auto' },
          },
        }),
      /defaults/i,
    )
    assert.throws(
      () =>
        parseMetisRoleSpec({
          ...validRoleInput,
          permissions: {
            sandbox: 'workspace-write',
            rules: [
              {
                capability: 'fs.write',
                effect: 'allow',
                match: { path: ['src/**'] }, // typo: `path` instead of `paths`
              },
            ],
          },
        }),
      /unknown match key/i,
    )
  })

  it('strips prototype-pollution keys safely without polluting Object.prototype', () => {
    const poisoned = JSON.parse(
      JSON.stringify({
        schemaVersion: 1,
        id: 'safe_role',
        name: 'Safe Role',
        description: 'Testing pollution defense',
        capabilities: ['fs.read'],
        permissions: {
          sandbox: 'read-only',
          defaults: { 'fs.read': 'allow' },
        },
        promptOverlays: { dsh: 'ok' },
        prompt: 'Stay safe.',
      }).replace(
        '"defaults":{',
        '"defaults":{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad",',
      ).replace(
        '"promptOverlays":{',
        '"promptOverlays":{"__proto__":{"polluted2":true},"constructor":"bad",',
      ),
    ) as Record<string, unknown>

    const parsed = parseMetisRoleSpec(poisoned)
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
    assert.equal(({} as Record<string, unknown>).polluted2, undefined)
    assert.equal(Object.prototype.hasOwnProperty.call(parsed.permissions.defaults ?? {}, '__proto__'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(parsed.permissions.defaults ?? {}, 'constructor'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(parsed.promptOverlays ?? {}, '__proto__'), false)
    assert.deepEqual(parsed.permissions.defaults, { 'fs.read': 'allow' })
    assert.deepEqual(parsed.promptOverlays, { dsh: 'ok' })
  })

  it('validates global permission baselines and session grants', () => {
    const baseline: MetisGlobalPermissionBaseline = {
      schemaVersion: 1,
      rules: [
        {
          capability: 'terminal.exec',
          effect: 'deny',
          match: { commands: ['rm -rf /'] },
          reason: 'No root deletion',
        },
      ],
    }
    assert.deepEqual(parseMetisGlobalPermissionBaseline(baseline), baseline)
    assert.throws(
      () => parseMetisGlobalPermissionBaseline({ schemaVersion: 2, rules: [] }),
      /schemaVersion/i,
    )

    const grant: MetisSessionGrant = {
      id: 'grant-1',
      capability: 'terminal.exec',
      scopeKey: 'cmd:pnpm test',
      label: 'Allow pnpm test for this session',
      match: { commands: ['pnpm test'] },
      createdAt: '2026-12-23T10:00:00Z',
    }
    assert.deepEqual(parseMetisSessionGrant(grant), grant)
    assert.throws(
      () => parseMetisSessionGrant({ ...grant, capability: 'invalid.cap' }),
      /capability/i,
    )
    assert.throws(
      () => parseMetisSessionGrant({ ...grant, id: '' }),
      /grant id/i,
    )
  })
})

describe('parseRoleMarkdown & serializeRoleMarkdown', () => {
  it('round-trips a full role spec cleanly with all optional sections', () => {
    const spec: MetisRoleSpec = {
      schemaVersion: 1,
      id: 'architect',
      name: 'System Architect: Lead',
      description: 'Designs systems & reviews plans # carefully',
      source: 'user',
      capabilities: ['fs.read', 'fs.write', 'search.code', 'mcp:*', 'mcp:github/list_issues'],
      permissions: {
        sandbox: 'workspace-write',
        onAsk: 'prompt',
        defaults: {
          'fs.read': 'allow',
          'fs.write': 'ask',
          'mcp:github': 'ask_strict',
        },
        rules: [
          {
            capability: 'fs.write',
            effect: 'allow',
            match: {
              scope: 'workspace',
              paths: ['docs/**', '.metis/**'],
              excludePaths: ['docs/secrets/**'],
            },
            reason: 'Allow editing docs & plans',
          },
          {
            capability: 'terminal.exec',
            effect: 'allow',
            match: {
              commands: ['git status', 'pnpm test'],
              network: 'deny',
              background: false,
              maxTimeoutMs: 30000,
            },
          },
          {
            capability: 'mcp:github',
            effect: 'allow',
            match: {
              mcpServers: ['github'],
              mcpTools: ['list_issues', 'get_pr'],
              readOnlyHint: true,
              destructiveHint: false,
            },
          },
          {
            capability: 'web.search',
            effect: 'allow',
            match: { domains: ['docs.rs', '*.github.com'] },
          },
          {
            capability: 'agents.delegate',
            effect: 'allow',
            match: { roles: ['researcher'] },
          },
          {
            capability: 'work.mutate',
            effect: 'ask_strict',
            match: { workOps: ['compost', 'supersede'] },
          },
          {
            capability: 'metis.config',
            effect: 'ask_strict',
            match: { configOps: ['write_role'] },
          },
        ],
      },
      delegation: {
        allow: ['researcher', 'reviewer'],
        maxDepth: 2,
        allowedSubagents: ['researcher'],
        maxChildren: 5,
        interaction: 'one_shot',
      },
      runtime: {
        engineAffinity: null,
        preferredModel: 'claude-sonnet-4-6',
        effort: 'high',
        excludeEngineDefaults: true,
        workRole: 'architect',
      },
      promptOverlays: {
        dsh: 'Line one\nLine two with "quotes" and # hash',
        'acp:claude': 'Prefer plan mode first.',
      },
      prompt: '# Architect Role\n\nProduce clear specs.\n\n- Verify boundaries\n- Check invariants',
    }

    const md = serializeRoleMarkdown(spec)
    const reparsed = parseRoleMarkdown(md)
    assert.deepEqual(reparsed, spec)
    assert.equal(serializeRoleMarkdown(reparsed), md)
  })

  it('parses rich hand-authored YAML frontmatter (inline arrays/objects, comments, quotes, fallbackId, block scalars)', () => {
    const markdown = [
      '---',
      '# Custom reviewer role',
      'name: "PR Reviewer #1" # inline comment',
      "description: 'Reviews ''all'' pull requests'",
      'capabilities: [fs.read, search.code, work.read, work.signal, mcp:github]',
      'permissions:',
      '  sandbox: read-only # safe default',
      '  onAsk: deny',
      '  defaults:',
      '    fs.read: allow',
      '    mcp:github: ask',
      '  rules:',
      '    - { capability: fs.write, effect: allow, match: { paths: [".metis/reviews/**"] }, reason: "Scoped review output" }',
      '    - capability: work.mutate',
      '      effect: deny',
      '      match:',
      '        workOps: [compost, supersede]',
      'delegation:',
      '  allow: [researcher]',
      '  maxDepth: 1',
      '  interaction: one_shot',
      'runtime:',
      '  engineAffinity: null',
      '  excludeEngineDefaults: true',
      'promptOverlays:',
      '  acp: |-',
      '    Focus on correctness.',
      '    Flag regressions.',
      '__proto__:',
      '  polluted: true',
      '---',
      '',
      'You are a careful code reviewer.',
      '',
      'Never modify production files.',
      '',
    ].join('\n')

    const parsed = parseRoleMarkdown(markdown, 'pr_reviewer')
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
    assert.equal(parsed.schemaVersion, 1)
    assert.equal(parsed.id, 'pr_reviewer')
    assert.equal(parsed.name, 'PR Reviewer #1')
    assert.equal(parsed.description, "Reviews 'all' pull requests")
    assert.deepEqual(parsed.capabilities, [
      'fs.read',
      'search.code',
      'work.read',
      'work.signal',
      'mcp:github',
    ])
    assert.equal(parsed.permissions.sandbox, 'read-only')
    assert.equal(parsed.permissions.onAsk, 'deny')
    assert.deepEqual(parsed.permissions.defaults, {
      'fs.read': 'allow',
      'mcp:github': 'ask',
    })
    assert.deepEqual(parsed.permissions.rules, [
      {
        capability: 'fs.write',
        effect: 'allow',
        match: { paths: ['.metis/reviews/**'] },
        reason: 'Scoped review output',
      },
      {
        capability: 'work.mutate',
        effect: 'deny',
        match: { workOps: ['compost', 'supersede'] },
      },
    ])
    assert.deepEqual(parsed.delegation, {
      allow: ['researcher'],
      maxDepth: 1,
      interaction: 'one_shot',
    })
    assert.deepEqual(parsed.runtime, {
      engineAffinity: null,
      excludeEngineDefaults: true,
    })
    assert.deepEqual(parsed.promptOverlays, {
      acp: 'Focus on correctness.\nFlag regressions.',
    })
    assert.equal(parsed.prompt, 'You are a careful code reviewer.\n\nNever modify production files.')
  })

  it('rejects malformed frontmatter delimiters and invalid YAML', () => {
    assert.throws(() => parseRoleMarkdown('no frontmatter'), /opening "---"/i)
    assert.throws(() => parseRoleMarkdown('---\nid: coder\n'), /closing "---"/i)
    assert.throws(
      () =>
        parseRoleMarkdown(
          '---\nid: coder\nname: Coder\ndescription: x\ncapabilities:\n\t- fs.read\npermissions:\n  sandbox: read-only\n---\n',
        ),
      /tabs are not allowed/i,
    )
  })

  it('handles UTF-8 BOM, CRLF line endings, empty prompt, and multiline inline collections', () => {
    const md = [
      '\uFEFF---',
      'id: minimal',
      'name: Minimal',
      'description: ""',
      'capabilities: [',
      '  fs.read,',
      '  search.code,',
      ']',
      'permissions:',
      '  sandbox: read-only',
      '  rules: []',
      '---',
    ].join('\r\n')

    const parsed = parseRoleMarkdown(md)
    assert.deepEqual(parsed, {
      schemaVersion: 1,
      id: 'minimal',
      name: 'Minimal',
      description: '',
      capabilities: ['fs.read', 'search.code'],
      permissions: {
        sandbox: 'read-only',
        rules: [],
      },
      prompt: '',
    })
    assert.deepEqual(parseRoleMarkdown(serializeRoleMarkdown(parsed)), parsed)
  })
})

describe('deriveCompatPermissionModeFromRole', () => {
  const baseRole: MetisRoleSpec = {
    schemaVersion: 1,
    id: 'test-role',
    name: 'Test Role',
    description: 'test',
    capabilities: ['fs.read', 'fs.write', 'terminal.exec'],
    permissions: { sandbox: 'workspace-write' },
    prompt: '',
  }

  it('maps read-only sandbox or missing fs.write to plan', () => {
    assert.equal(
      deriveCompatPermissionModeFromRole({
        ...baseRole,
        permissions: { sandbox: 'read-only' },
      }),
      'plan',
    )
    assert.equal(
      deriveCompatPermissionModeFromRole({
        ...baseRole,
        capabilities: ['fs.read', 'terminal.exec'],
        permissions: { sandbox: 'unrestricted', defaults: { 'terminal.exec': 'allow' } },
      }),
      'plan',
    )
  })

  it('maps unrestricted + terminal.exec allow to full-access', () => {
    assert.equal(
      deriveCompatPermissionModeFromRole({
        ...baseRole,
        permissions: {
          sandbox: 'unrestricted',
          defaults: { 'terminal.exec': 'allow', 'fs.write': 'allow' },
        },
      }),
      'full-access',
    )
  })

  it('maps fs.write default allow (non-full-access) to auto-edit', () => {
    assert.equal(
      deriveCompatPermissionModeFromRole({
        ...baseRole,
        permissions: {
          sandbox: 'workspace-write',
          defaults: { 'fs.write': 'allow' },
        },
      }),
      'auto-edit',
    )
    assert.equal(
      deriveCompatPermissionModeFromRole({
        ...baseRole,
        permissions: {
          sandbox: 'unrestricted',
          defaults: { 'fs.write': 'allow', 'terminal.exec': 'ask' },
        },
      }),
      'auto-edit',
    )
  })

  it('maps standard workspace-write role without fs.write allow to default', () => {
    assert.equal(deriveCompatPermissionModeFromRole(baseRole), 'default')
  })
})

describe('Canonical role aliases, dispatch metadata, and incremental override patches (ADR 0013)', () => {
  it('resolves legacy alias default -> orchestrator transparently and does not alias router', () => {
    assert.equal(DEFAULT_METIS_ROLE_ID, 'orchestrator')
    assert.deepEqual(LEGACY_METIS_ROLE_ID_ALIASES, { default: 'orchestrator' })
    assert.equal(isLegacyRoleIdAlias('default'), true)
    assert.equal(isLegacyRoleIdAlias('router'), false)
    assert.equal(isLegacyRoleIdAlias('orchestrator'), false)
    assert.equal(resolveCanonicalRoleId('default'), 'orchestrator')
    assert.equal(resolveCanonicalRoleId('router'), 'router')
    assert.equal(resolveCanonicalRoleId('planner'), 'planner')
  })

  it('parses and round-trips dispatch metadata and runtime metadata cleanly', () => {
    assert.ok(METIS_ROLE_DISPATCH_CATEGORIES.includes('coordinator'))
    assert.ok(METIS_ROLE_DISPATCH_CATEGORIES.includes('orchestrator'))
    assert.deepEqual(METIS_ROLE_COST_TIERS, ['low', 'medium', 'high'])

    const role = parseMetisRoleSpec({
      schemaVersion: 1,
      id: 'release_lead',
      name: '发布协调',
      description: '跨任务统筹协调角色',
      source: 'user',
      isDefault: false,
      capabilities: ['fs.read', 'work.read', 'work.mutate', 'agents.delegate'],
      permissions: { sandbox: 'read-only', onAsk: 'prompt' },
      delegation: { allow: ['explorer', 'planner', 'orchestrator'], maxDepth: 2 },
      dispatch: {
        category: 'coordinator',
        costTier: 'low',
        delegatable: false,
        useWhen: ['Cross-project triage'],
        avoidWhen: ['Single-file code edit'],
        outputContract: 'Work ledger status and handoff summary',
      },
      prompt: 'You coordinate releases across projects.',
    })
    assert.equal(role.dispatch?.delegatable, false)
    assert.equal(role.dispatch?.category, 'coordinator')
    assert.equal(role.dispatch?.costTier, 'low')
    assert.equal(role.isDefault, undefined)

    const md = serializeRoleMarkdown(role)
    const reparsed = parseRoleMarkdown(md)
    assert.deepEqual(reparsed.dispatch, role.dispatch)
  })

  it('round-trips incremental override patches and merges cleanly onto updated built-ins', () => {
    const builtin = parseMetisRoleSpec({
      schemaVersion: 1,
      id: 'planner',
      name: '架构规划',
      description: 'Updated built-in description',
      source: 'builtin',
      capabilities: ['fs.read', 'fs.write', 'search.code', 'agents.delegate'],
      permissions: {
        sandbox: 'read-only',
        onAsk: 'prompt',
        defaults: { 'fs.read': 'allow', 'search.code': 'allow' },
        rules: [],
      },
      delegation: { allow: ['explorer', 'reviewer'], maxDepth: 1, interaction: 'continuable' },
      runtime: { workRole: 'plan' },
      dispatch: {
        category: 'planner',
        costTier: 'high',
        useWhen: ['Complex architecture design'],
      },
      prompt: 'UPDATED BUILTIN PROMPT v2',
    })

    const patch = parseMetisRoleOverridePatch({
      schemaVersion: 1,
      id: 'planner',
      extendsBuiltin: true,
      runtime: {
        preferredModel: 'gemini-4-carbon',
        effort: 'high',
      },
      promptAppend: 'Always list rollback steps.',
    })

    const patchMd = serializeRoleOverrideMarkdown(patch)
    assert.equal(patchMd.includes('extendsBuiltin: true'), true)
    assert.equal(patchMd.includes('UPDATED BUILTIN PROMPT'), false)
    assert.equal(patchMd.includes('preferredModel: gemini-4-carbon'), true)
    assert.equal(patchMd.includes('effort: high'), true)

    const doc = parseRoleDocument(patchMd, 'planner')
    assert.equal(doc.kind, 'patch')
    assert.deepEqual(doc.patch, patch)

    const merged = mergeRoleOverridePatch(builtin, doc.patch)
    assert.equal(merged.source, 'user')
    assert.equal(merged.overridesBuiltin, true)
    assert.equal(merged.overrideMode, 'patch')
    assert.equal(merged.extendsBuiltin, true)
    assert.equal(merged.prompt, 'UPDATED BUILTIN PROMPT v2')
    assert.equal(merged.promptAppend, 'Always list rollback steps.')
    assert.equal(merged.runtime?.preferredModel, 'gemini-4-carbon')
    assert.equal(merged.runtime?.effort, 'high')
    assert.equal(merged.runtime?.workRole, 'plan')
    assert.deepEqual(merged.dispatch, builtin.dispatch)

    const diffed = diffRoleAgainstBuiltin(builtin, merged)
    assert.deepEqual(diffed, {
      schemaVersion: 1,
      id: 'planner',
      extendsBuiltin: true,
      runtime: {
        preferredModel: 'gemini-4-carbon',
        effort: 'high',
      },
      promptAppend: 'Always list rollback steps.',
    })
  })

  it('parses, validates, diffs, merges, and round-trips delegation.crossWorkspace cleanly', () => {
    const coordinatorSpec = parseMetisRoleSpec({
      schemaVersion: 1,
      id: 'release_lead',
      name: 'Release Lead',
      description: 'Cross-workspace release coordinator',
      capabilities: ['fs.read', 'agents.delegate', 'work.read', 'work.mutate'],
      permissions: { sandbox: 'read-only', onAsk: 'prompt' },
      delegation: {
        allow: ['explorer', 'planner', 'orchestrator'],
        maxDepth: 2,
        crossWorkspace: 'registered_workspaces',
      },
      prompt: 'Coordinate work cleanly.',
    })
    assert.equal(coordinatorSpec.delegation?.crossWorkspace, 'registered_workspaces')
    const md = serializeRoleMarkdown(coordinatorSpec)
    assert.equal(md.includes('crossWorkspace: registered_workspaces'), true)
    const parsed = parseRoleMarkdown(md, 'release_lead')
    assert.equal(parsed.delegation?.crossWorkspace, 'registered_workspaces')

    assert.throws(
      () =>
        parseMetisRoleSpec({
          ...coordinatorSpec,
          delegation: {
            allow: ['explorer'],
            crossWorkspace: 'anywhere' as never,
          },
        }),
      /Invalid delegation\.crossWorkspace/,
    )
  })

  it('resolves role display labels via live catalog preference and canonical built-in Chinese fallback', () => {
    assert.deepEqual(METIS_BUILTIN_ROLE_LABELS, {
      orchestrator: '任务编排',
      planner: '架构规划',
      worker: '执行子代理',
      explorer: '探索调研员',
      reviewer: '对抗审查顾问',
    })

    // Built-in fallbacks (including legacy 'default' -> 'orchestrator')
    assert.equal(formatMetisRoleLabel('orchestrator'), '任务编排')
    assert.equal(formatMetisRoleLabel('default'), '任务编排')
    assert.equal(formatMetisRoleLabel('planner'), '架构规划')
    assert.equal(formatMetisRoleLabel('worker'), '执行子代理')
    assert.equal(formatMetisRoleLabel('explorer'), '探索调研员')
    assert.equal(formatMetisRoleLabel('reviewer'), '对抗审查顾问')

    // Unknown custom role falls back to raw roleId when no catalog is supplied
    assert.equal(formatMetisRoleLabel('security-auditor'), 'security-auditor')
    assert.equal(formatMetisRoleLabel(undefined), '')

    // Live role name or live catalog ALWAYS takes precedence over built-in fallbacks and handles custom roles
    assert.equal(formatMetisRoleLabel('orchestrator', '我的自定义主控'), '我的自定义主控')
    const catalog = [
      { id: 'orchestrator', name: '高级任务编排' },
      { id: 'security-auditor', name: '安全审计官' },
    ]
    assert.equal(formatMetisRoleLabel('orchestrator', catalog), '高级任务编排')
    assert.equal(formatMetisRoleLabel('default', catalog), '高级任务编排')
    assert.equal(formatMetisRoleLabel('security-auditor', catalog), '安全审计官')
    assert.equal(formatMetisRoleLabel('planner', catalog), '架构规划')

    // Map and Record catalog forms
    const mapCatalog = new Map([['release-mgr', { id: 'release-mgr', name: '发布经理' }]])
    assert.equal(formatMetisRoleLabel('release-mgr', mapCatalog), '发布经理')
    assert.equal(formatMetisRoleLabel('doc-bot', { 'doc-bot': '文档助手' }), '文档助手')
  })

  it('resolves canonical role archetypes with full backward compatibility and exposes engine-neutral specialist templates', () => {
    assert.deepEqual(METIS_ROLE_ARCHETYPES, [
      'planner',
      'explorer',
      'orchestrator',
      'worker',
      'reviewer',
    ])
    assert.equal(parseMetisRoleArchetype('reviewer'), 'reviewer')
    assert.equal(parseMetisRoleArchetype('unknown'), undefined)

    // 1. Explicit archetype takes priority
    assert.equal(
      resolveMetisRoleArchetype({
        id: 'custom-role',
        dispatch: { archetype: 'planner', category: 'executor' },
        runtime: { workRole: 'audit' },
      }),
      'planner',
    )
    // 2. Legacy dispatch.category mapping
    assert.equal(resolveMetisRoleArchetype({ id: 'x', dispatch: { category: 'advisor' } }), 'reviewer')
    assert.equal(resolveMetisRoleArchetype({ id: 'x', dispatch: { category: 'executor' } }), 'worker')
    assert.equal(resolveMetisRoleArchetype({ id: 'x', dispatch: { category: 'coordinator' } }), 'orchestrator')
    // 3. Legacy specialist falls through to runtime.workRole
    assert.equal(
      resolveMetisRoleArchetype({
        id: 'sec-audit',
        dispatch: { category: 'specialist' },
        runtime: { workRole: 'audit' },
      }),
      'reviewer',
    )
    // 4. Custom image-gen without archetype resolves to worker (even if read-only + media.generate_image)
    assert.equal(
      resolveMetisRoleArchetype({
        id: 'image-gen',
        capabilities: ['fs.read', 'media.generate_image'],
        permissions: { sandbox: 'read-only' },
        dispatch: { category: 'specialist' },
      }),
      'worker',
    )
    // 5. Read-only custom lookup role without write/media fails closed to explorer
    assert.equal(
      resolveMetisRoleArchetype({
        id: 'doc-reader',
        capabilities: ['fs.read', 'search.code'],
        permissions: { sandbox: 'read-only' },
      }),
      'explorer',
    )
    // 6. Unknown write-capable or minimal role defaults to worker
    assert.equal(resolveMetisRoleArchetype({ id: 'custom-impl' }), 'worker')

    // Stage badges
    assert.equal(getWorkStageBadgeForArchetype('planner').stage, 'shaping')
    assert.equal(getWorkStageBadgeForArchetype('reviewer').stage, 'review')
    assert.equal(getWorkStageBadgeForArchetype('worker').stage, 'active')

    // Engine-neutral specialist templates (no hardcoded agy/image-gen)
    assert.deepEqual(
      METIS_ROLE_SPECIALIST_TEMPLATES.map((t) => t.templateId),
      ['worker-fast', 'worker-deep', 'worker-ui', 'explorer-web'],
    )
    for (const tpl of METIS_ROLE_SPECIALIST_TEMPLATES) {
      assert.equal(tpl.capabilities.includes('media.generate_image'), false)
    }

    // Round-trip archetype & recommendedSkills in role markdown
    const spec = parseMetisRoleSpec({
      schemaVersion: 1,
      id: 'worker-ui',
      name: '界面视觉专员',
      description: '专注前端布局与令牌',
      capabilities: ['fs.read', 'fs.write'],
      permissions: { sandbox: 'workspace-write', onAsk: 'prompt' },
      dispatch: {
        archetype: 'worker',
        costTier: 'medium',
        delegatable: true,
        recommendedSkills: ['ui-design'],
      },
      prompt: 'Polish UI carefully.',
    })
    const md = serializeRoleMarkdown(spec)
    const reparsed = parseRoleMarkdown(md, 'worker-ui')
    assert.equal(reparsed.dispatch?.archetype, 'worker')
    assert.deepEqual(reparsed.dispatch?.recommendedSkills, ['ui-design'])
  })
})
