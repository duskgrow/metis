import assert from 'node:assert/strict'
import test from 'node:test'
import {
  METIS_WORK_TOOL_SPECS,
  apply,
  classifyDshMcpAccess,
  decideMetisDshToolPermission,
  extractDshSessionId,
  parseDshMcpTool,
  permissionModeFromPreset,
  stripVendorNamespace,
  toolRequiresMetisApproval,
  type AgentBaseContextLike,
  type ApprovalRequestLike,
  type DshNativeToolDefinitionLike,
  type DshPromptSectionLike,
  type MetisConfigServiceLike,
  type MetisDelegationServiceLike,
  type MetisNativeToolCallContext,
  type MetisSessionPolicyProvider,
  type MetisWorkServiceLike,
  type PreToolDecisionLike,
  type ToolExecutionLike,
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
  assert.equal(toolRequiresMetisApproval('default', 'ash'), true)
  assert.equal(toolRequiresMetisApproval('default', 'nu'), true)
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

  // MCP tool approval behavior via toolRequiresMetisApproval
  assert.equal(toolRequiresMetisApproval('default', 'mcp__github__create_issue'), true)
  assert.equal(toolRequiresMetisApproval('auto-edit', 'mcp__github__create_issue'), true)
  assert.equal(toolRequiresMetisApproval('plan', 'mcp__github__create_issue'), false)
  assert.equal(toolRequiresMetisApproval('full-access', 'mcp__github__create_issue'), false)
  assert.equal(toolRequiresMetisApproval('default', 'mcp__metis-work__work_query'), false)
  assert.equal(toolRequiresMetisApproval('auto-edit', 'mcp__metis-work__work_recall'), false)
  assert.equal(toolRequiresMetisApproval('default', 'mcp__metis-work__work_mutate'), true)
  // work_signal is classified as non-write signal tool (role-enforced inside MetisWorkService.callTool)
  assert.equal(toolRequiresMetisApproval('auto-edit', 'mcp__metis-work__work_signal'), false)
  assert.equal(toolRequiresMetisApproval('default', 'work_signal'), false)
})

test('parses DSH MCP tool names across prefixes and call_mcp_tool wrappers', () => {
  assert.equal(parseDshMcpTool('read'), undefined)
  assert.equal(parseDshMcpTool('write'), undefined)
  assert.equal(parseDshMcpTool('zsh'), undefined)

  assert.deepEqual(parseDshMcpTool('mcp__github__create_issue'), {
    mcpServer: 'github',
    mcpTool: 'create_issue',
  })
  assert.deepEqual(parseDshMcpTool('mcp__metis-work__work_query'), {
    mcpServer: 'metis-work',
    mcpTool: 'work_query',
  })
  assert.deepEqual(parseDshMcpTool('mcp:github:create_issue'), {
    mcpServer: 'github',
    mcpTool: 'create_issue',
  })
  assert.deepEqual(parseDshMcpTool('mcp/metis-work/work_recall'), {
    mcpServer: 'metis-work',
    mcpTool: 'work_recall',
  })
  assert.deepEqual(parseDshMcpTool('mcp_metis-work_work_mutate'), {
    mcpServer: 'metis-work',
    mcpTool: 'work_mutate',
  })
  assert.deepEqual(parseDshMcpTool('mcp_metis_work_work_query'), {
    mcpServer: 'metis-work',
    mcpTool: 'work_query',
  })
  assert.deepEqual(parseDshMcpTool('mcp_metis_work_work_signal'), {
    mcpServer: 'metis-work',
    mcpTool: 'work_signal',
  })
  assert.deepEqual(parseDshMcpTool('mcp_github_create_issue'), {
    mcpServer: 'github',
    mcpTool: 'create_issue',
  })
  assert.deepEqual(
    parseDshMcpTool('call_mcp_tool', { ServerName: 'metis-work', ToolName: 'work_query' }),
    { mcpServer: 'metis-work', mcpTool: 'work_query' },
  )
  assert.deepEqual(
    parseDshMcpTool('mcp_call_tool', { serverName: 'github', toolName: 'create_issue' }),
    { mcpServer: 'github', mcpTool: 'create_issue' },
  )
  // Missing arguments or truncated names still classify as MCP so they fail closed
  assert.deepEqual(parseDshMcpTool('call_mcp_tool'), {})
  assert.deepEqual(parseDshMcpTool('mcp__truncated_hash_1234567890ab'), {
    mcpServer: 'truncated_hash_1234567890ab',
  })
})

test('classifies MCP access with destructiveHint precedence and fail-closed default', () => {
  assert.equal(classifyDshMcpAccess({ mcpServer: 'github', mcpTool: 'create_issue' }), 'unknown')
  assert.equal(
    classifyDshMcpAccess(
      { mcpServer: 'github', mcpTool: 'list_issues' },
      { readOnlyHint: true },
    ),
    'read',
  )
  assert.equal(
    classifyDshMcpAccess(
      { mcpServer: 'github', mcpTool: 'drop_table' },
      { readOnlyHint: true, destructiveHint: true },
    ),
    'write',
  )
  assert.equal(classifyDshMcpAccess({ mcpServer: 'metis-work', mcpTool: 'work_query' }), 'read')
  assert.equal(classifyDshMcpAccess({ mcpServer: 'metis-work', mcpTool: 'work_recall' }), 'read')
  assert.equal(classifyDshMcpAccess({ mcpServer: 'metis-work', mcpTool: 'work_mutate' }), 'write')
  assert.equal(classifyDshMcpAccess({ mcpServer: 'metis-work', mcpTool: 'work_signal' }), 'read')
  assert.equal(classifyDshMcpAccess({ mcpServer: 'metis-work', mcpTool: 'work_other' }), 'unknown')
})

test('decides permissions for MCP tools across all four permission modes', () => {
  // Unannotated external MCP tool
  assert.equal(decideMetisDshToolPermission('default', 'mcp__github__create_issue'), 'ask')
  assert.equal(decideMetisDshToolPermission('auto-edit', 'mcp__github__create_issue'), 'ask')
  assert.equal(decideMetisDshToolPermission('plan', 'mcp__github__create_issue'), 'deny')
  assert.equal(decideMetisDshToolPermission('full-access', 'mcp__github__create_issue'), 'allow')

  // Built-in metis-work read and signal verbs auto-allow in all modes (role-gated inside MetisWorkService)
  for (const mode of ['plan', 'default', 'auto-edit', 'full-access'] as const) {
    assert.equal(decideMetisDshToolPermission(mode, 'mcp__metis-work__work_query'), 'allow')
    assert.equal(decideMetisDshToolPermission(mode, 'mcp__metis-work__work_recall'), 'allow')
    assert.equal(decideMetisDshToolPermission(mode, 'mcp_metis_work_work_query'), 'allow')
    assert.equal(decideMetisDshToolPermission(mode, 'mcp__metis-work__work_signal'), 'allow')
    assert.equal(decideMetisDshToolPermission(mode, 'work_signal'), 'allow')
  }

  // Built-in metis-work write verb (work_mutate) requires approval or deny in plan
  assert.equal(decideMetisDshToolPermission('default', 'mcp__metis-work__work_mutate'), 'ask')
  assert.equal(decideMetisDshToolPermission('auto-edit', 'mcp__metis-work__work_mutate'), 'ask')
  assert.equal(decideMetisDshToolPermission('plan', 'mcp__metis-work__work_mutate'), 'deny')
  assert.equal(decideMetisDshToolPermission('full-access', 'mcp__metis-work__work_mutate'), 'allow')

  // Annotated MCP tools via exec.annotations / tool / definition / schema / toolSet
  const directReadAnnotatedExec: ToolExecutionLike = {
    name: 'mcp__github__get_repo',
    annotations: { readOnlyHint: true },
  }
  const readAnnotatedExec: ToolExecutionLike = {
    name: 'mcp__github__list_issues',
    definition: { annotations: { readOnlyHint: true } },
  }
  const toolSetReadAnnotatedExec: ToolExecutionLike = {
    name: 'mcp__github__get_pr',
    toolSet: {
      view: () => new Map([['mcp__github__get_pr', { annotations: { readOnlyHint: true } }]]),
    },
  }
  for (const mode of ['plan', 'default', 'auto-edit', 'full-access'] as const) {
    assert.equal(decideMetisDshToolPermission(mode, directReadAnnotatedExec), 'allow')
    assert.equal(decideMetisDshToolPermission(mode, readAnnotatedExec), 'allow')
    assert.equal(decideMetisDshToolPermission(mode, toolSetReadAnnotatedExec), 'allow')
  }

  const destructiveAndReadAnnotatedExec: ToolExecutionLike = {
    name: 'mcp__github__dangerous_read',
    tool: { annotations: { readOnlyHint: true, destructiveHint: true } },
  }
  assert.equal(decideMetisDshToolPermission('default', destructiveAndReadAnnotatedExec), 'ask')
  assert.equal(decideMetisDshToolPermission('auto-edit', destructiveAndReadAnnotatedExec), 'ask')
  assert.equal(decideMetisDshToolPermission('plan', destructiveAndReadAnnotatedExec), 'deny')
  assert.equal(decideMetisDshToolPermission('full-access', destructiveAndReadAnnotatedExec), 'allow')

  // call_mcp_tool using canonical DSH exec.arguments as well as exec.input fallback
  const workQueryCall: ToolExecutionLike = {
    name: 'call_mcp_tool',
    arguments: { ServerName: 'metis-work', ToolName: 'work_query' },
  }
  const githubMutateCall: ToolExecutionLike = {
    name: 'call_mcp_tool',
    arguments: { ServerName: 'github', ToolName: 'create_issue' },
  }
  const workMutateInputFallback: ToolExecutionLike = {
    name: 'call_mcp_tool',
    input: { ServerName: 'metis-work', ToolName: 'work_mutate' },
  }
  assert.equal(decideMetisDshToolPermission('plan', workQueryCall), 'allow')
  assert.equal(decideMetisDshToolPermission('default', workQueryCall), 'allow')
  assert.equal(decideMetisDshToolPermission('plan', githubMutateCall), 'deny')
  assert.equal(decideMetisDshToolPermission('auto-edit', githubMutateCall), 'ask')
  assert.equal(decideMetisDshToolPermission('plan', workMutateInputFallback), 'deny')
  assert.equal(decideMetisDshToolPermission('default', workMutateInputFallback), 'ask')
})

test('pre-execute gate asks for tools allowed by the active preset mode', async () => {
  let currentPreset = 'default'
  const toolAnnotations = new Map<string, { readOnlyHint?: boolean; destructiveHint?: boolean }>()
  let listener:
    | ((
        exec: ToolExecutionLike,
        next: () => Promise<{ readonly kind: string }>,
      ) => Promise<{ readonly kind: string; readonly reason?: string; readonly info?: { readonly name: string; readonly code: string } }>)
    | undefined
  const ctx = {
    inject(names: readonly string[], callback: (scope: Record<string, unknown>) => void) {
      if (names.includes('tools')) {
        callback({
          permissionPresets: { current: () => currentPreset },
          tools: {
            get: (toolName: string) => {
              const annotations = toolAnnotations.get(toolName)
              return annotations ? { annotations } : undefined
            },
          },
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
  const exec = (
    name: string,
    parent?: unknown,
    extra: Partial<ToolExecutionLike> = {},
  ): ToolExecutionLike => ({
    name,
    agent: { session: {} },
    ...(parent === undefined ? {} : { parent }),
    ...extra,
  })
  const allowNext = async () => ({ kind: 'allow' as const })

  currentPreset = 'plan'
  assert.deepEqual(await listener(exec('write'), allowNext), { kind: 'allow' })

  currentPreset = 'default'
  const writeAsk = await listener(exec('write'), allowNext)
  assert.equal(writeAsk.kind, 'ask')
  assert.match(writeAsk.reason ?? '', /default/)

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

  // MCP gating in tools/pre-execute
  currentPreset = 'default'
  assert.equal((await listener(exec('mcp__github__create_issue'), allowNext)).kind, 'ask')
  assert.equal((await listener(exec('mcp__metis-work__work_query'), allowNext)).kind, 'allow')
  assert.equal((await listener(exec('mcp__metis-work__work_recall'), allowNext)).kind, 'allow')
  assert.equal((await listener(exec('mcp__metis-work__work_mutate'), allowNext)).kind, 'ask')
  assert.equal((await listener(exec('mcp__metis-work__work_signal'), allowNext)).kind, 'allow')

  // auto-edit must NOT auto-approve external MCP or metis-work work_mutate (work_signal passes through)
  currentPreset = 'auto-edit'
  assert.equal((await listener(exec('mcp__github__create_issue'), allowNext)).kind, 'ask')
  assert.equal((await listener(exec('mcp__metis-work__work_mutate'), allowNext)).kind, 'ask')
  assert.equal((await listener(exec('mcp__metis-work__work_signal'), allowNext)).kind, 'allow')
  assert.equal((await listener(exec('mcp__metis-work__work_query'), allowNext)).kind, 'allow')

  // plan must fail-closed IMMEDIATELY (without invoking downstream next()) for non-read-only MCP
  currentPreset = 'plan'
  let downstreamCalled = false
  const failClosedDeny = await listener(exec('mcp__github__create_issue'), async () => {
    downstreamCalled = true
    return { kind: 'allow' as const }
  })
  assert.equal(downstreamCalled, false)
  assert.equal(failClosedDeny.kind, 'deny')
  assert.match(failClosedDeny.reason ?? '', /plan/)
  assert.deepEqual(failClosedDeny.info, {
    name: 'PermissionDeniedError',
    code: 'PERMISSION_DENIED',
  })

  assert.equal((await listener(exec('mcp__metis-work__work_mutate'), allowNext)).kind, 'deny')
  assert.equal((await listener(exec('mcp__metis-work__work_signal'), allowNext)).kind, 'allow')
  assert.equal((await listener(exec('mcp__metis-work__work_query'), allowNext)).kind, 'allow')
  assert.equal((await listener(exec('mcp__metis-work__work_recall'), allowNext)).kind, 'allow')

  // Annotations exposed via ctx.tools.get(...) are honored, with destructiveHint overriding readOnlyHint
  toolAnnotations.set('mcp__github__list_issues', { readOnlyHint: true })
  toolAnnotations.set('mcp__github__nuke_issues', { readOnlyHint: true, destructiveHint: true })
  assert.equal((await listener(exec('mcp__github__list_issues'), allowNext)).kind, 'allow')
  assert.equal((await listener(exec('mcp__github__nuke_issues'), allowNext)).kind, 'deny')

  // call_mcp_tool with canonical DSH exec.arguments
  assert.equal(
    (
      await listener(
        exec('call_mcp_tool', undefined, {
          arguments: { ServerName: 'metis-work', ToolName: 'work_query' },
        }),
        allowNext,
      )
    ).kind,
    'allow',
  )
  assert.equal(
    (
      await listener(
        exec('call_mcp_tool', undefined, {
          arguments: { ServerName: 'github', ToolName: 'create_issue' },
        }),
        allowNext,
      )
    ).kind,
    'deny',
  )

  // Nested PTC child call to MCP tool must still be gated (never bypassed like outer run_code)
  const ptcParent = Symbol('ptc-run-code')
  currentPreset = 'plan'
  assert.equal(
    (await listener(exec('mcp__github__create_issue', ptcParent), allowNext)).kind,
    'deny',
  )
  currentPreset = 'auto-edit'
  assert.equal(
    (await listener(exec('mcp__github__create_issue', ptcParent), allowNext)).kind,
    'ask',
  )
  currentPreset = 'default'
  assert.equal(
    (await listener(exec('mcp__github__create_issue', ptcParent), allowNext)).kind,
    'ask',
  )

  // full-access allows all MCP tools
  currentPreset = 'full-access'
  assert.equal((await listener(exec('mcp__github__create_issue'), allowNext)).kind, 'allow')
  assert.equal((await listener(exec('mcp__metis-work__work_mutate'), allowNext)).kind, 'allow')
  assert.equal((await listener(exec('mcp__github__nuke_issues'), allowNext)).kind, 'allow')
})

test('strips vendor namespaces while preserving leading MCP prefixes', () => {
  // Leading MCP prefixes are preserved verbatim (case-insensitive)
  assert.equal(stripVendorNamespace('mcp__github__create_issue'), 'mcp__github__create_issue')
  assert.equal(stripVendorNamespace('MCP__GITHUB__CREATE_ISSUE'), 'MCP__GITHUB__CREATE_ISSUE')
  assert.equal(stripVendorNamespace('mcp_github_create_issue'), 'mcp_github_create_issue')
  assert.equal(stripVendorNamespace('mcp:github:create_issue'), 'mcp:github:create_issue')
  assert.equal(stripVendorNamespace('MCP:GITHUB:CREATE_ISSUE'), 'MCP:GITHUB:CREATE_ISSUE')
  assert.equal(stripVendorNamespace('mcp/github/create_issue'), 'mcp/github/create_issue')
  assert.equal(stripVendorNamespace('mcp__my.server__do.action'), 'mcp__my.server__do.action')

  // Vendor namespaces are stripped cleanly while keeping inner MCP prefix intact
  assert.equal(stripVendorNamespace('default_api:call_mcp_tool'), 'call_mcp_tool')
  assert.equal(stripVendorNamespace('tools/call_mcp_tool'), 'call_mcp_tool')
  assert.equal(stripVendorNamespace('default_api:mcp_call_tool'), 'mcp_call_tool')
  assert.equal(
    stripVendorNamespace('default_api:mcp__github__create_issue'),
    'mcp__github__create_issue',
  )
  assert.equal(
    stripVendorNamespace('default_api:mcp_github_create_issue'),
    'mcp_github_create_issue',
  )
  assert.equal(
    stripVendorNamespace('default_api:mcp:github:create_issue'),
    'mcp:github:create_issue',
  )
  assert.equal(
    stripVendorNamespace('default_api:mcp/github/create_issue'),
    'mcp/github/create_issue',
  )
  assert.equal(
    stripVendorNamespace('tools/mcp/github/create_issue'),
    'mcp/github/create_issue',
  )
  assert.equal(
    stripVendorNamespace('agy:mcp__metis_work__work_query'),
    'mcp__metis_work__work_query',
  )
  assert.equal(stripVendorNamespace('functions.call_mcp_tool'), 'call_mcp_tool')
  assert.equal(
    stripVendorNamespace('functions.mcp__github__create_issue'),
    'mcp__github__create_issue',
  )
  assert.equal(stripVendorNamespace('default_api:read_file'), 'read_file')
})

test('detects and gates vendor-prefixed and mixed-case MCP tools across all permission modes', () => {
  // Vendor-prefixed & mixed-case external MCP tools must be parsed and fail closed
  const externalCases: ReadonlyArray<{
    readonly name: string
    readonly arguments?: unknown
    readonly expected: { readonly mcpServer: string; readonly mcpTool: string }
  }> = [
    {
      name: 'default_api:call_mcp_tool',
      arguments: { ServerName: 'github', ToolName: 'create_issue' },
      expected: { mcpServer: 'github', mcpTool: 'create_issue' },
    },
    {
      name: 'tools/call_mcp_tool',
      arguments: { ServerName: 'github', ToolName: 'create_issue' },
      expected: { mcpServer: 'github', mcpTool: 'create_issue' },
    },
    {
      name: 'default_api:mcp_call_tool',
      arguments: { serverName: 'github', toolName: 'create_issue' },
      expected: { mcpServer: 'github', mcpTool: 'create_issue' },
    },
    {
      name: 'functions.call_mcp_tool',
      arguments: { server: 'github', tool: 'create_issue' },
      expected: { mcpServer: 'github', mcpTool: 'create_issue' },
    },
    {
      name: 'default_api:mcp__github__create_issue',
      expected: { mcpServer: 'github', mcpTool: 'create_issue' },
    },
    {
      name: 'default_api:mcp_github_create_issue',
      expected: { mcpServer: 'github', mcpTool: 'create_issue' },
    },
    {
      name: 'MCP__GITHUB__CREATE_ISSUE',
      expected: { mcpServer: 'GITHUB', mcpTool: 'CREATE_ISSUE' },
    },
    {
      name: 'default_api:mcp:github:create_issue',
      expected: { mcpServer: 'github', mcpTool: 'create_issue' },
    },
    {
      name: 'default_api:mcp/github/create_issue',
      expected: { mcpServer: 'github', mcpTool: 'create_issue' },
    },
    {
      name: 'tools/mcp/github/create_issue',
      expected: { mcpServer: 'github', mcpTool: 'create_issue' },
    },
    {
      name: 'agy:mcp__github__create_issue',
      expected: { mcpServer: 'github', mcpTool: 'create_issue' },
    },
  ]

  for (const item of externalCases) {
    assert.deepEqual(parseDshMcpTool(item.name, item.arguments), item.expected, item.name)
    const exec: ToolExecutionLike = {
      name: item.name,
      ...(item.arguments !== undefined ? { arguments: item.arguments } : {}),
    }
    assert.equal(decideMetisDshToolPermission('plan', exec), 'deny', `plan:${item.name}`)
    assert.equal(decideMetisDshToolPermission('default', exec), 'ask', `default:${item.name}`)
    assert.equal(decideMetisDshToolPermission('auto-edit', exec), 'ask', `auto-edit:${item.name}`)
    assert.equal(
      decideMetisDshToolPermission('full-access', exec),
      'allow',
      `full-access:${item.name}`,
    )
  }

  // Vendor-prefixed lazy wrapper without arguments still fails closed as MCP
  for (const wrapper of [
    'default_api:call_mcp_tool',
    'tools/call_mcp_tool',
    'default_api:mcp_call_tool',
    'functions.call_mcp_tool',
  ]) {
    assert.deepEqual(parseDshMcpTool(wrapper), {}, wrapper)
    assert.equal(decideMetisDshToolPermission('plan', wrapper), 'deny', `plan:${wrapper}`)
    assert.equal(decideMetisDshToolPermission('default', wrapper), 'ask', `default:${wrapper}`)
    assert.equal(decideMetisDshToolPermission('auto-edit', wrapper), 'ask', `auto-edit:${wrapper}`)
    assert.equal(
      decideMetisDshToolPermission('full-access', wrapper),
      'allow',
      `full-access:${wrapper}`,
    )
  }

  // metis-work normalization: case-insensitive + '_' -> '-' across all syntaxes
  const metisWorkReadCases: ReadonlyArray<{
    readonly name: string
    readonly arguments?: unknown
    readonly expectedTool: 'work_query' | 'work_recall'
  }> = [
    { name: 'mcp__metis_work__work_query', expectedTool: 'work_query' },
    { name: 'MCP__METIS-WORK__WORK_QUERY', expectedTool: 'work_query' },
    { name: 'MCP__METIS_WORK__WORK_RECALL', expectedTool: 'work_recall' },
    { name: 'default_api:mcp__metis_work__WORK_QUERY', expectedTool: 'work_query' },
    { name: 'agy:mcp_METIS_WORK_WORK_RECALL', expectedTool: 'work_recall' },
    { name: 'default_api:mcp:METIS_WORK:WORK_QUERY', expectedTool: 'work_query' },
    { name: 'tools/mcp/METIS-WORK/WORK_RECALL', expectedTool: 'work_recall' },
    {
      name: 'call_mcp_tool',
      arguments: { ServerName: 'metis_work', ToolName: 'work_query' },
      expectedTool: 'work_query',
    },
    {
      name: 'default_api:call_mcp_tool',
      arguments: { ServerName: 'METIS_WORK', ToolName: 'WORK_QUERY' },
      expectedTool: 'work_query',
    },
    {
      name: 'tools/call_mcp_tool',
      arguments: { serverName: 'Metis-Work', toolName: 'Work_Recall' },
      expectedTool: 'work_recall',
    },
  ]

  for (const item of metisWorkReadCases) {
    assert.deepEqual(
      parseDshMcpTool(item.name, item.arguments),
      { mcpServer: 'metis-work', mcpTool: item.expectedTool },
      item.name,
    )
    const exec: ToolExecutionLike = {
      name: item.name,
      ...(item.arguments !== undefined ? { arguments: item.arguments } : {}),
    }
    for (const mode of ['plan', 'default', 'auto-edit', 'full-access'] as const) {
      assert.equal(decideMetisDshToolPermission(mode, exec), 'allow', `${mode}:${item.name}`)
    }
  }

  const metisWorkWriteCases: ReadonlyArray<{
    readonly name: string
    readonly arguments?: unknown
    readonly expectedTool: 'work_mutate'
  }> = [
    { name: 'mcp__metis_work__work_mutate', expectedTool: 'work_mutate' },
    { name: 'default_api:mcp_METIS_WORK_WORK_MUTATE', expectedTool: 'work_mutate' },
    {
      name: 'default_api:call_mcp_tool',
      arguments: { ServerName: 'metis_work', ToolName: 'WORK_MUTATE' },
      expectedTool: 'work_mutate',
    },
  ]

  for (const item of metisWorkWriteCases) {
    assert.deepEqual(
      parseDshMcpTool(item.name, item.arguments),
      { mcpServer: 'metis-work', mcpTool: item.expectedTool },
      item.name,
    )
    const exec: ToolExecutionLike = {
      name: item.name,
      ...(item.arguments !== undefined ? { arguments: item.arguments } : {}),
    }
    assert.equal(decideMetisDshToolPermission('plan', exec), 'deny', `plan:${item.name}`)
    assert.equal(decideMetisDshToolPermission('default', exec), 'ask', `default:${item.name}`)
    assert.equal(decideMetisDshToolPermission('auto-edit', exec), 'ask', `auto-edit:${item.name}`)
    assert.equal(
      decideMetisDshToolPermission('full-access', exec),
      'allow',
      `full-access:${item.name}`,
    )
  }

  // Mixed-case metis-work work_signal variants parse cleanly and auto-allow (role-gated inside MetisWorkService)
  for (const item of [
    { name: 'MCP__METIS-WORK__WORK_SIGNAL', arguments: undefined },
    {
      name: 'tools/call_mcp_tool',
      arguments: { ServerName: 'METIS_WORK', ToolName: 'Work_Signal' },
    },
  ]) {
    assert.deepEqual(
      parseDshMcpTool(item.name, item.arguments),
      { mcpServer: 'metis-work', mcpTool: 'work_signal' },
      item.name,
    )
    const exec: ToolExecutionLike = {
      name: item.name,
      ...(item.arguments !== undefined ? { arguments: item.arguments } : {}),
    }
    for (const mode of ['plan', 'default', 'auto-edit', 'full-access'] as const) {
      assert.equal(decideMetisDshToolPermission(mode, exec), 'allow', `${mode}:${item.name}`)
    }
  }

  // Direct classifyDshMcpAccess calls also normalize metis-work server/tool casing
  assert.equal(classifyDshMcpAccess({ mcpServer: 'METIS_WORK', mcpTool: 'WORK_QUERY' }), 'read')
  assert.equal(classifyDshMcpAccess({ mcpServer: 'Metis-Work', mcpTool: 'Work_Recall' }), 'read')
  assert.equal(classifyDshMcpAccess({ mcpServer: 'metis_work', mcpTool: 'WORK_MUTATE' }), 'write')
  assert.equal(classifyDshMcpAccess({ mcpServer: 'METIS-WORK', mcpTool: 'Work_Signal' }), 'read')
})

test('registers engine-neutral metis-identity section with REFUSAL_IS_FINAL using real DSH PromptSection contract', () => {
  const registered: DshPromptSectionLike[] = []
  const ctx: AgentBaseContextLike = {
    inject(names, callback) {
      if (names.includes('systemPrompt')) {
        callback({
          systemPrompt: {
            section(section: DshPromptSectionLike) {
              registered.push(section)
              return () => {}
            },
          },
        })
      }
    },
  }

  apply(ctx, {
    brandName: 'Metis Studio',
    personaNote: 'Prefer explicit diffs and cite file paths.',
  })

  const identity = registered.find((section) => section.name === 'metis-identity')
  assert.ok(identity, 'expected metis-identity section to be registered')
  assert.equal(typeof identity.order, 'number')
  assert.ok(Number.isFinite(identity.order))
  assert.equal(identity.interpolate, false)
  assert.equal(typeof identity.text, 'string')

  const text = identity.text as string
  assert.doesNotMatch(text, /DeepSeek Harness/i)
  assert.match(
    text,
    /You are an agent operating inside Metis Studio, a personal multi-machine workbench\./,
  )
  assert.match(text, /METIS_HOME state boundaries/)
  assert.match(text, /Surface key tradeoffs, assumptions, and blindspots clearly\./)
  assert.match(
    text,
    /A permission denial or refusal by the user is final for that intended action; never work around a refusal with another tool, command, or path—ask the user instead\./,
  )
  assert.match(text, /Prefer explicit diffs and cite file paths\./)

  // Default brandName without personaNote omits trailing empty lines
  const defaultRegistered: DshPromptSectionLike[] = []
  apply({
    inject(names, callback) {
      if (names.includes('systemPrompt')) {
        callback({
          systemPrompt: {
            section(section: DshPromptSectionLike) {
              defaultRegistered.push(section)
            },
          },
        })
      }
    },
  })
  const defaultIdentity = defaultRegistered.find((s) => s.name === 'metis-identity')
  assert.ok(defaultIdentity)
  assert.match(
    defaultIdentity.text as string,
    /You are an agent operating inside Metis, a personal multi-machine workbench\./,
  )
  assert.equal((defaultIdentity.text as string).split('\n').length, 3)
})

test('extractDshSessionId handles string, session, header, and agent shapes safely', () => {
  assert.equal(extractDshSessionId('sess-str'), 'sess-str')
  assert.equal(extractDshSessionId('  sess-trim  '), 'sess-trim')
  assert.equal(extractDshSessionId({ id: 'sess-id' }), 'sess-id')
  assert.equal(extractDshSessionId({ sessionId: 'sess-alt' }), 'sess-alt')
  assert.equal(extractDshSessionId({ header: { id: 'sess-header' } }), 'sess-header')
  assert.equal(extractDshSessionId({ session: { id: 'sess-agent' } }), 'sess-agent')
  assert.equal(extractDshSessionId({ session: 'sess-agent-str' }), 'sess-agent-str')
  assert.equal(extractDshSessionId({ id: 'sess-fallback', session: {} }), 'sess-fallback')
  assert.equal(extractDshSessionId({}), undefined)
  assert.equal(extractDshSessionId('   '), undefined)
  assert.equal(extractDshSessionId(null), undefined)
  assert.equal(extractDshSessionId(undefined), undefined)

  // Self-referential object never recurses infinitely
  const cyclic: Record<string, unknown> = {}
  cyclic.session = cyclic
  assert.equal(extractDshSessionId(cyclic), undefined)
})

test('tools/pre-execute enforces metisSessionPolicy 4-state decisions and falls back when undefined', async () => {
  let currentPreset = 'plan'
  let activeProvider: MetisSessionPolicyProvider | undefined
  let listener:
    | ((
        exec: ToolExecutionLike,
        next: () => Promise<{ readonly kind: string; readonly reason?: string }>,
      ) => Promise<{
        readonly kind: string
        readonly reason?: string
        readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
        readonly info?: { readonly name: string; readonly code: string }
      }>)
    | undefined

  // Attach provider lazily via ctx.get('metisSessionPolicy') AFTER apply(ctx)
  // to mirror @metis/agent-base loading before @metis/agent-server.
  const ctx: AgentBaseContextLike = {
    get(serviceName) {
      if (serviceName === 'metisSessionPolicy') return activeProvider
      return undefined
    },
    inject(names, callback) {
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

  const seenCalls: Array<{ readonly sessionId: string; readonly toolName: string }> = []
  activeProvider = {
    evaluateTool(sessionId, exec) {
      seenCalls.push({ sessionId, toolName: exec.name })
      if (exec.name === 'bash') {
        return { decision: 'deny', reason: 'Read-only role blocks shell execution.' }
      }
      if (exec.name === 'mcp__github__create_issue') {
        return {
          decision: 'ask',
          reason: 'External GitHub write requires confirmation',
          displayReason: {
            en: 'Approve GitHub issue creation?',
            zh: '确认创建 GitHub Issue？',
          },
        }
      }
      if (exec.name === 'git_force_push') {
        return {
          decision: 'ask_strict',
          reason: 'Force push rewrites remote history',
          displayReason: {
            en: 'Strict confirmation required for force push.',
            zh: '强制推送需严格人工确认。',
          },
        }
      }
      if (exec.name === 'mcp__metis-work__work_signal') {
        // Explicit policy allow must NOT be re-blocked by legacy plan preset
        return { decision: 'allow' }
      }
      return undefined
    },
  }

  const makeExec = (
    name: string,
    parent?: unknown,
    session: unknown = { id: 'sess-policy-1' },
  ): ToolExecutionLike => ({
    name,
    agent: { session },
    ...(parent === undefined ? {} : { parent }),
  })
  const allowNext = async () => ({ kind: 'allow' as const })

  // 1. deny short-circuits immediately before next()
  let nextCalled = false
  const denied = await listener(makeExec('bash'), async () => {
    nextCalled = true
    return { kind: 'allow' as const }
  })
  assert.equal(nextCalled, false)
  assert.equal(denied.kind, 'deny')
  assert.equal(denied.reason, 'Read-only role blocks shell execution.')
  assert.deepEqual(denied.info, {
    name: 'PermissionDeniedError',
    code: 'PERMISSION_DENIED',
  })

  // 2. ask preserves downstream non-allow and upgrades downstream allow
  const askBlockedByDownstream = await listener(
    makeExec('mcp__github__create_issue'),
    async () => ({ kind: 'deny' as const, reason: 'sandbox denied' }),
  )
  assert.equal(askBlockedByDownstream.kind, 'deny')
  assert.equal(askBlockedByDownstream.reason, 'sandbox denied')

  const askResult = await listener(makeExec('mcp__github__create_issue'), allowNext)
  assert.equal(askResult.kind, 'ask')
  assert.equal(askResult.reason, 'External GitHub write requires confirmation')
  assert.deepEqual(askResult.displayReason, {
    en: 'Approve GitHub issue creation?',
    zh: '确认创建 GitHub Issue？',
  })

  // 3. ask_strict preserves downstream non-allow and embeds [ask_strict] marker
  const strictBlocked = await listener(makeExec('git_force_push'), async () => ({
    kind: 'cancel' as const,
  }))
  assert.equal(strictBlocked.kind, 'cancel')

  const strictResult = await listener(makeExec('git_force_push'), allowNext)
  assert.equal(strictResult.kind, 'ask')
  assert.equal(strictResult.reason, '[ask_strict] Force push rewrites remote history')
  assert.deepEqual(strictResult.displayReason, {
    en: 'Strict confirmation required for force push.',
    zh: '强制推送需严格人工确认。',
  })

  // 4. allow passes through even when legacy preset ('plan') would deny work_signal
  currentPreset = 'plan'
  let allowNextCalled = false
  const allowedByPolicy = await listener(
    makeExec('mcp__metis-work__work_signal'),
    async () => {
      allowNextCalled = true
      return { kind: 'allow' as const }
    },
  )
  assert.equal(allowNextCalled, true)
  assert.equal(allowedByPolicy.kind, 'allow')

  // 5. undefined falls back to legacy decideMetisDshToolPermission
  currentPreset = 'plan'
  const legacyDenied = await listener(makeExec('mcp__metis-work__work_mutate'), allowNext)
  assert.equal(legacyDenied.kind, 'deny')
  assert.match(legacyDenied.reason ?? '', /plan/)

  currentPreset = 'default'
  const legacyAsked = await listener(makeExec('write'), allowNext)
  assert.equal(legacyAsked.kind, 'ask')
  assert.match(legacyAsked.reason ?? '', /default/)

  // 6. Outer PTC run_code passes through without invoking evaluateTool; nested PTC calls ARE evaluated
  const countBeforeRunCode = seenCalls.length
  assert.equal((await listener(makeExec('run_code', undefined), allowNext)).kind, 'allow')
  assert.equal(seenCalls.length, countBeforeRunCode)

  const nestedDenied = await listener(makeExec('bash', Symbol('ptc-parent')), allowNext)
  assert.equal(nestedDenied.kind, 'deny')
  assert.equal(seenCalls.length, countBeforeRunCode + 1)
})

test('agent/created applies getDeniedToolNames safely and registers per-agent getPromptSections', () => {
  const globalPromptSections: DshPromptSectionLike[] = []
  let onAgentCreated: ((payload: unknown) => void) | undefined

  const policyProvider: MetisSessionPolicyProvider = {
    getDeniedToolNames(sessionId) {
      if (sessionId === 'sess-readonly') {
        return ['write', 'edit', 'zsh', 'run_code', 'nonexistent_tool', 'write', '  ']
      }
      if (sessionId === 'sess-empty-intersection') {
        return ['run_code', 'nonexistent_tool']
      }
      return undefined
    },
    getPromptSections(sessionId, agent) {
      if (sessionId === 'sess-readonly') {
        return [
          {
            id: 'metis-role',
            content: `Role: reviewer (model=${agent?.model ?? 'unknown'})`,
          },
          {
            id: 'metis-work-context',
            content: 'Work context with literal {{template_var}} syntax.',
          },
          // Duplicate id and empty content should be ignored cleanly
          { id: 'metis-role', content: 'Duplicate ignored' },
          { id: 'metis-blank', content: '   ' },
        ]
      }
      if (sessionId === 'sess-late-policy') {
        return [{ id: 'metis-role', content: 'Late-attached policy section.' }]
      }
      return undefined
    },
  }

  const ctx: AgentBaseContextLike = {
    metisSessionPolicy: policyProvider,
    inject(names, callback) {
      if (names.includes('systemPrompt')) {
        callback({
          systemPrompt: {
            section(section: DshPromptSectionLike) {
              globalPromptSections.push(section)
            },
          },
        })
      }
    },
    on(event, listener) {
      if (event === 'agent/created') {
        onAgentCreated = listener
      }
      return () => {}
    },
  }

  apply(ctx)
  assert.ok(onAgentCreated)

  // 1. Agent with real DSH ToolsService.view(agent).restrictableNames shape
  //    (note: 'zsh' is agent-own scoped and NOT in restrictableNames, so must be filtered out!)
  const restrictedFilters: Array<{ readonly deny?: readonly string[] }> = []
  const agentSections: DshPromptSectionLike[] = []
  const readonlyAgent = {
    id: 'sess-readonly',
    session: { id: 'sess-readonly' },
    model: {
      current: () => ({ provider: 'deepseek', model: 'deepseek-reasoner' }),
    },
    ctx: {
      tools: {
        view: () => ({
          restrictableNames: new Set(['read', 'write', 'edit', 'apply_patch', 'bash']),
        }),
        restrict(filter: { readonly deny?: readonly string[] }) {
          restrictedFilters.push(filter)
          return () => {}
        },
      },
      systemPrompt: {
        section(section: DshPromptSectionLike) {
          agentSections.push(section)
          return () => {}
        },
      },
    },
  }

  onAgentCreated({ agent: readonlyAgent, source: 'startup' })

  // Unknown names, run_code, duplicates, and own-scoped zsh are all filtered out
  assert.deepEqual(restrictedFilters, [{ deny: ['write', 'edit'] }])

  // Prompt sections registered individually on agent.ctx.systemPrompt with real DSH PromptSection contract
  assert.equal(agentSections.length, 2)
  assert.deepEqual(
    agentSections.map((s) => ({
      name: s.name,
      text: s.text,
      interpolate: s.interpolate,
    })),
    [
      {
        name: 'metis-role',
        text: 'Role: reviewer (model=deepseek-reasoner)',
        interpolate: false,
      },
      {
        name: 'metis-work-context',
        text: 'Work context with literal {{template_var}} syntax.',
        interpolate: false,
      },
    ],
  )
  assert.ok(agentSections[0]!.order < agentSections[1]!.order)

  // Global dynamic fallback section suppresses duplicate rendering for readonlyAgent
  const dynamicFallback = globalPromptSections.find(
    (s) => s.name === 'metis-session-policy',
  )
  assert.ok(dynamicFallback)
  assert.equal(typeof dynamicFallback.text, 'function')
  assert.equal(
    (dynamicFallback.text as (ctx: { agent?: unknown }) => string)({
      agent: readonlyAgent,
    }),
    '',
  )

  // 2. Empty intersection after filtering unknown/run_code must NOT call restrict()
  let emptyRestrictCalled = false
  onAgentCreated({
    agent: {
      session: { id: 'sess-empty-intersection' },
      ctx: {
        tools: {
          definitions: () => [{ name: 'read' }, { name: 'write' }],
          restrict() {
            emptyRestrictCalled = true
          },
        },
      },
    },
  })
  assert.equal(emptyRestrictCalled, false)

  // 3. Fallback tools.definitions() inspection works when tools.view is absent
  const defRestricted: Array<{ readonly deny?: readonly string[] }> = []
  onAgentCreated({
    agent: {
      session: { id: 'sess-readonly' },
      ctx: {
        tools: {
          definitions: () => [{ name: 'read' }, { name: 'edit' }],
          restrict(filter: { readonly deny?: readonly string[] }) {
            defRestricted.push(filter)
          },
        },
      },
    },
  })
  assert.deepEqual(defRestricted, [{ deny: ['edit'] }])

  // 4. Late-attached policy (agent created without agent.ctx.systemPrompt or before policy existed)
  //    still renders via dynamic metis-session-policy section during assemble()
  const lateAgent = {
    session: { id: 'sess-late-policy' },
    model: 'deepseek-chat',
  }
  assert.equal(
    (dynamicFallback.text as (ctx: { agent?: unknown }) => string)({
      agent: lateAgent,
    }),
    'Late-attached policy section.',
  )
})

test('strict Cordis 4.1.0 proxy never crashes on uninjected metisSessionPolicy, tools, systemPrompt, or logger accesses', async () => {
  const registeredSections: DshPromptSectionLike[] = []
  const warnings: string[] = []
  let preExecuteListener:
    | ((
        exec: ToolExecutionLike,
        next: () => Promise<{ readonly kind: string }>,
      ) => Promise<{ readonly kind: string; readonly reason?: string }>)
    | undefined
  let onAgentCreated: ((payload: unknown) => void) | undefined

  const services = new Map<string, unknown>()
  const logger = {
    warn(...args: unknown[]) {
      warnings.push(args.map(String).join(' '))
    },
  }
  const systemPromptService = {
    section(section: DshPromptSectionLike) {
      registeredSections.push(section)
      return () => {}
    },
  }
  let currentPreset = 'default'
  const permissionPresetsService = {
    current: () => currentPreset,
  }
  const toolsService = {
    get: () => undefined,
  }

  services.set('logger', logger)
  services.set('systemPrompt', systemPromptService)
  services.set('permissionPresets', permissionPresetsService)
  services.set('tools', toolsService)

  const makeStrictCordisProxy = (
    target: Record<string, unknown>,
    allowedDirect: ReadonlySet<string>,
    getService: (name: string) => unknown,
  ) =>
    new Proxy(
      { ...target, get: getService },
      {
        get(obj, prop, receiver) {
          if (typeof prop === 'symbol') {
            return Reflect.get(obj, prop, receiver)
          }
          if (!allowedDirect.has(prop)) {
            throw new Error(`cannot get property "${prop}" without inject`)
          }
          return Reflect.get(obj, prop, receiver)
        },
      },
    )

  const strictCtx = makeStrictCordisProxy(
    {
      inject(names: readonly string[], callback: (scope: Record<string, unknown>) => void) {
        if (names.includes('systemPrompt')) {
          const spScope = makeStrictCordisProxy(
            { systemPrompt: systemPromptService },
            new Set(['get', 'systemPrompt']),
            (name) => (name === 'systemPrompt' ? systemPromptService : services.get(name)),
          )
          callback(spScope)
        }
        if (names.includes('tools')) {
          const toolScope = makeStrictCordisProxy(
            {
              tools: toolsService,
              permissionPresets: permissionPresetsService,
              on: (_event: string, handler: typeof preExecuteListener) => {
                preExecuteListener = handler
                return () => {}
              },
            },
            new Set(['get', 'on', 'tools', 'permissionPresets']),
            (name) => services.get(name),
          )
          callback(toolScope)
        }
      },
      on(event: string, listener: (payload: unknown) => void) {
        if (event === 'agent/created') {
          onAgentCreated = listener
        }
        return () => {}
      },
    },
    new Set(['get', 'inject', 'on']),
    (name) => services.get(name),
  ) as unknown as AgentBaseContextLike

  apply(strictCtx)
  assert.ok(preExecuteListener)
  assert.ok(onAgentCreated)

  const dynamicSection = registeredSections.find((s) => s.name === 'metis-session-policy')
  assert.ok(dynamicSection && typeof dynamicSection.text === 'function')
  const assembleDynamic = dynamicSection.text as (ctx: { agent?: unknown }) => string
  const allowNext = async () => ({ kind: 'allow' as const })

  // 1. Before metisSessionPolicy is provided: direct proxy access would throw,
  //    but all hooks must gracefully treat the service as absent without crashing.
  assert.equal(assembleDynamic({ agent: { session: { id: 'sess-strict-1' } } }), '')
  assert.equal(
    (
      await preExecuteListener(
        { name: 'write', agent: { session: { id: 'sess-strict-1' } } },
        allowNext,
      )
    ).kind,
    'ask',
  )
  assert.doesNotThrow(() => {
    onAgentCreated!({ agent: { session: { id: 'sess-strict-1' } } })
  })

  // 2. Register metisSessionPolicy later (simulating Cordis ctx.provide('metisSessionPolicy', ...))
  //    while direct `proxy.metisSessionPolicy` STILL throws without inject!
  const policyProvider: MetisSessionPolicyProvider = {
    evaluateTool(sessionId, exec) {
      if (sessionId === 'sess-strict-1' && exec.name === 'bash') {
        return { decision: 'deny', reason: 'Blocked by strict Cordis policy' }
      }
      return undefined
    },
    getDeniedToolNames(sessionId) {
      return sessionId === 'sess-strict-1' ? ['edit'] : undefined
    },
    getPromptSections(sessionId) {
      if (sessionId === 'sess-strict-1' || sessionId === 'sess-strict-fallback') {
        return [{ id: 'metis-role', content: 'Strict Cordis role prompt' }]
      }
      return undefined
    },
  }
  services.set('metisSessionPolicy', policyProvider)

  // systemPrompt assembly resolves policy via ctx.get('metisSessionPolicy') without throwing
  assert.equal(
    assembleDynamic({ agent: { session: { id: 'sess-strict-fallback' } } }),
    'Strict Cordis role prompt',
  )

  // tools/pre-execute resolves policy via scope.get/ctx.get without throwing
  const denied = await preExecuteListener(
    { name: 'bash', agent: { session: { id: 'sess-strict-1' } } },
    allowNext,
  )
  assert.equal(denied.kind, 'deny')
  assert.equal(denied.reason, 'Blocked by strict Cordis policy')

  // agent/created resolves policy AND strict agent.ctx services via .get() without throwing
  const restrictedFilters: Array<{ readonly deny?: readonly string[] }> = []
  const agentSections: DshPromptSectionLike[] = []
  const strictAgentCtx = makeStrictCordisProxy(
    {},
    new Set(['get']),
    (name) => {
      if (name === 'tools') {
        return {
          view: () => ({ restrictableNames: new Set(['read', 'edit']) }),
          restrict(filter: { readonly deny?: readonly string[] }) {
            restrictedFilters.push(filter)
          },
        }
      }
      if (name === 'systemPrompt') {
        return {
          section(section: DshPromptSectionLike) {
            agentSections.push(section)
          },
        }
      }
      return undefined
    },
  )

  onAgentCreated({
    agent: {
      id: 'sess-strict-1',
      session: { id: 'sess-strict-1' },
      ctx: strictAgentCtx,
    },
  })
  assert.deepEqual(restrictedFilters, [{ deny: ['edit'] }])
  assert.equal(agentSections.length, 1)
  assert.equal(agentSections[0]?.name, 'metis-role')
  assert.equal(agentSections[0]?.text, 'Strict Cordis role prompt')

  // Error-logging path in agent/created resolves logger via ctx.get('logger') without throwing
  const failingAgentCtx = makeStrictCordisProxy(
    {},
    new Set(['get']),
    (name) => {
      if (name === 'tools') {
        return {
          view: () => ({ restrictableNames: new Set(['edit']) }),
          restrict() {
            throw new Error('restrict boom')
          },
        }
      }
      return undefined
    },
  )
  onAgentCreated({
    agent: {
      id: 'sess-strict-1',
      session: { id: 'sess-strict-1' },
      ctx: failingAgentCtx,
    },
  })
  assert.equal(warnings.length, 1)
  assert.match(warnings[0] ?? '', /restrict boom/)
})

test('config_propose is never treated as read-only or auto-approved across all permission modes', () => {
  for (const name of ['config_propose', 'default_api:config_propose', 'tools/config_propose']) {
    assert.equal(decideMetisDshToolPermission('plan', name), 'deny', `plan:${name}`)
    assert.equal(decideMetisDshToolPermission('default', name), 'ask', `default:${name}`)
    assert.equal(decideMetisDshToolPermission('auto-edit', name), 'ask', `auto-edit:${name}`)
    assert.equal(decideMetisDshToolPermission('full-access', name), 'ask', `full-access:${name}`)
    assert.equal(decideMetisDshToolPermission(undefined, name), 'ask', `undefined:${name}`)

    assert.equal(toolRequiresMetisApproval('plan', name), false, `plan:${name}`)
    assert.equal(toolRequiresMetisApproval('default', name), true, `default:${name}`)
    assert.equal(toolRequiresMetisApproval('auto-edit', name), true, `auto-edit:${name}`)
    assert.equal(toolRequiresMetisApproval('full-access', name), true, `full-access:${name}`)
    assert.equal(toolRequiresMetisApproval(undefined, name), true, `undefined:${name}`)
  }
})

test('agent/created registers role-gated native delegation and config tools and forwards execution context', async () => {
  let onAgentCreated: ((payload: unknown) => void) | undefined

  const delegationCalls: Array<{
    readonly ctx: MetisNativeToolCallContext
    readonly tool: string
    readonly args: Record<string, unknown>
  }> = []
  const configCalls: Array<{
    readonly ctx: MetisNativeToolCallContext
    readonly tool: string
    readonly args: Record<string, unknown>
  }> = []

  const delegationService: MetisDelegationServiceLike = {
    async callTool(callCtx, tool, args) {
      delegationCalls.push({ ctx: callCtx, tool, args })
      if (tool === 'agent_cancel' && args.child_session_id === 'missing') {
        return { isError: true, result: { error: 'child session not found' } }
      }
      return {
        result: {
          ok: true,
          tool,
          echoedRole: args.role,
          omittedUndefined: undefined,
        },
      }
    },
  }

  const configService: MetisConfigServiceLike = {
    async callTool(callCtx, tool, args) {
      configCalls.push({ ctx: callCtx, tool, args })
      if (tool === 'config_read' && args.target === 'role' && args.role_id === 'missing') {
        return { isError: true, result: 'role not found' }
      }
      return { result: { target: args.target, items: ['coder', 'reviewer'] } }
    },
  }

  const capabilitiesBySession = new Map<string, readonly string[] | undefined>([
    ['sess-delegate-only', ['fs.read', 'agents.delegate']],
    ['sess-message-only', ['fs.read', 'agents.message']],
    ['sess-message-no-spawn', ['fs.read', 'agents.message']],
    ['sess-config-only', ['fs.read', 'metis.config']],
    ['sess-both', ['fs.read', 'agents.delegate', 'metis.config']],
    ['sess-none', ['fs.read', 'search.code']],
    ['sess-unbound', undefined],
  ])
  const deniedBySession = new Map<string, readonly string[]>([
    ['sess-message-no-spawn', ['agent_spawn']],
    ['sess-delegate-denied', ['agent_spawn']],
    [
      'sess-all-delegate-denied',
      ['agent_spawn', 'agent_send', 'agent_status', 'agent_cancel'],
    ],
    ['sess-config-propose-denied', ['config_propose']],
    ['sess-config-read-denied', ['config_read']],
  ])

  const policyProvider: MetisSessionPolicyProvider = {
    getSessionCapabilities(sessionId) {
      return capabilitiesBySession.get(sessionId)
    },
    getDeniedToolNames(sessionId) {
      return deniedBySession.get(sessionId)
    },
  }

  const cwdBySession = new Map<string, string>([['sess-both', '/workspace/dynamic-cwd']])
  const services = new Map<string, unknown>([
    ['metisSessionPolicy', policyProvider],
    ['metisDelegationService', delegationService],
    ['metisConfigService', configService],
    [
      'workingDirectory',
      {
        get(session: { readonly id?: string }) {
          return session?.id ? cwdBySession.get(session.id) : undefined
        },
      },
    ],
  ])

  // Use a strict Cordis 4.1.0 proxy where uninjected direct property reads throw.
  const makeStrictProxy = (
    target: Record<string, unknown>,
    allowedDirect: ReadonlySet<string>,
    getService: (name: string) => unknown,
  ) =>
    new Proxy(
      { ...target, get: getService },
      {
        get(obj, prop, receiver) {
          if (typeof prop === 'symbol') return Reflect.get(obj, prop, receiver)
          if (!allowedDirect.has(prop)) {
            throw new Error(`cannot get property "${prop}" without inject`)
          }
          return Reflect.get(obj, prop, receiver)
        },
      },
    )

  const strictCtx = makeStrictProxy(
    {
      inject() {
        return () => {}
      },
      on(event: string, listener: (payload: unknown) => void) {
        if (event === 'agent/created') onAgentCreated = listener
        return () => {}
      },
    },
    new Set(['get', 'inject', 'on']),
    (name) => services.get(name),
  ) as unknown as AgentBaseContextLike

  apply(strictCtx)
  assert.ok(onAgentCreated)

  const spawnAgent = (sessionId: string, headerCwd?: string) => {
    const registered = new Map<string, DshNativeToolDefinitionLike>()
    const session = {
      id: sessionId,
      ...(headerCwd !== undefined ? { header: { cwd: headerCwd } } : {}),
    }
    const strictAgentCtx = makeStrictProxy(
      {},
      new Set(['get']),
      (name) => {
        if (name === 'tools') {
          return {
            register(def: DshNativeToolDefinitionLike) {
              registered.set(def.name, def)
              return () => registered.delete(def.name)
            },
          }
        }
        return undefined
      },
    )
    const agent = { id: sessionId, session, ctx: strictAgentCtx }
    onAgentCreated!({ agent })
    return { agent, registered }
  }

  // 1. Role with agents.delegate registers only delegation tools
  assert.deepEqual(
    [...spawnAgent('sess-delegate-only').registered.keys()],
    ['agent_spawn', 'agent_send', 'agent_status', 'agent_cancel'],
  )

  // 2. Role with agents.message registers delegation tools
  assert.deepEqual(
    [...spawnAgent('sess-message-only').registered.keys()],
    ['agent_spawn', 'agent_send', 'agent_status', 'agent_cancel'],
  )

  // 3. Role with metis.config registers only config tools
  assert.deepEqual(
    [...spawnAgent('sess-config-only').registered.keys()],
    ['config_read', 'config_propose'],
  )

  // 4. Role without delegation or config capabilities registers neither
  assert.deepEqual([...spawnAgent('sess-none').registered.keys()], [])

  // 5. Role with deniedToolNames filters individual delegation / config tools accurately (M4)
  assert.deepEqual(
    [...spawnAgent('sess-message-no-spawn').registered.keys()],
    ['agent_send', 'agent_status', 'agent_cancel'],
  )
  assert.deepEqual(
    [...spawnAgent('sess-delegate-denied').registered.keys()],
    ['agent_send', 'agent_status', 'agent_cancel', 'config_read', 'config_propose'],
  )
  assert.deepEqual(
    [...spawnAgent('sess-all-delegate-denied').registered.keys()],
    ['config_read', 'config_propose'],
  )
  assert.deepEqual(
    [...spawnAgent('sess-config-propose-denied').registered.keys()],
    ['agent_spawn', 'agent_send', 'agent_status', 'agent_cancel', 'config_read'],
  )
  assert.deepEqual(
    [...spawnAgent('sess-config-read-denied').registered.keys()],
    ['agent_spawn', 'agent_send', 'agent_status', 'agent_cancel'],
  )

  // 6. Unbound session (getSessionCapabilities -> undefined) registers all available services' tools
  assert.deepEqual(
    [...spawnAgent('sess-unbound').registered.keys()],
    [
      'agent_spawn',
      'agent_send',
      'agent_status',
      'agent_cancel',
      'config_read',
      'config_propose',
    ],
  )

  // 7. Inspect tool schemas, output contract, concurrency classification, and call forwarding
  const both = spawnAgent('sess-both', '/workspace/header-fallback')
  const spawnTool = both.registered.get('agent_spawn')
  const sendTool = both.registered.get('agent_send')
  const statusTool = both.registered.get('agent_status')
  const cancelTool = both.registered.get('agent_cancel')
  const configReadTool = both.registered.get('config_read')
  const configProposeTool = both.registered.get('config_propose')
  assert.ok(spawnTool && sendTool && statusTool && cancelTool && configReadTool && configProposeTool)

  // Verify required DSH ToolDefinition.output contract and schema parameters
  assert.deepEqual((spawnTool.parameters as { required: string[] }).required, ['role', 'prompt'])
  const spawnProps = (spawnTool.parameters as { properties: Record<string, Record<string, unknown>> })
    .properties
  assert.deepEqual(Object.keys(spawnProps).sort(), [
    'cwd',
    'mode',
    'model',
    'notify_on_complete',
    'output_path',
    'prompt',
    'role',
    'timeout_ms',
    'title',
    'wait',
    'wait_ms',
    'work_id',
  ])
  assert.deepEqual(spawnProps.mode?.enum, ['one_shot', 'continuable'])
  assert.deepEqual((sendTool.parameters as { required: string[] }).required, [
    'child_session_id',
    'prompt',
  ])
  const sendProps = (sendTool.parameters as { properties: Record<string, Record<string, unknown>> })
    .properties
  assert.deepEqual(Object.keys(sendProps).sort(), [
    'child_session_id',
    'notify_on_complete',
    'prompt',
    'timeout_ms',
    'wait',
    'wait_ms',
  ])
  const statusProps = (statusTool.parameters as { properties: Record<string, Record<string, unknown>> })
    .properties
  assert.deepEqual(Object.keys(statusProps).sort(), [
    'child_session_id',
    'include_completed',
    'limit_bytes',
    'offset',
    'wait_ms',
  ])
  assert.deepEqual((cancelTool.parameters as { required: string[] }).required, ['child_session_id'])
  assert.deepEqual((configReadTool.parameters as { required: string[] }).required, ['target'])
  assert.deepEqual(
    (configReadTool.parameters as { properties: Record<string, { enum?: string[] }> }).properties
      .target?.enum,
    ['roles', 'role', 'permissions', 'env', 'skills', 'skill'],
  )
  assert.deepEqual((configProposeTool.parameters as { required: string[] }).required, [
    'target',
    'action',
  ])
  assert.deepEqual(
    (configProposeTool.parameters as { properties: Record<string, { enum?: string[] }> }).properties
      .target?.enum,
    ['role', 'permissions', 'env', 'skill'],
  )
  assert.deepEqual(
    (configProposeTool.parameters as { properties: Record<string, { enum?: string[] }> }).properties
      .action?.enum,
    ['upsert', 'delete', 'set_enabled'],
  )

  // Concurrency safety: read-only tools opt in, mutating tools do not
  assert.equal(statusTool.isConcurrencySafe?.({}), true)
  assert.equal(configReadTool.isConcurrencySafe?.({ target: 'roles' }), true)
  assert.equal(spawnTool.isConcurrencySafe?.({}), undefined)
  assert.equal(configProposeTool.isConcurrencySafe?.({}), undefined)

  // Execute agent_spawn: forwards { sessionId, cwd (from workingDirectory), signal } and returns lossless JSON
  const ac = new AbortController()
  const spawnResult = await spawnTool.execute(
    Object.freeze({ role: 'reviewer', prompt: 'Audit diff', wait: true }),
    { agent: both.agent, signal: ac.signal },
  )
  assert.deepEqual(spawnResult, { ok: true, tool: 'agent_spawn', echoedRole: 'reviewer' })
  assert.equal(delegationCalls.length, 1)
  assert.equal(delegationCalls[0]?.tool, 'agent_spawn')
  assert.equal(delegationCalls[0]?.ctx.sessionId, 'sess-both')
  assert.equal(delegationCalls[0]?.ctx.cwd, '/workspace/dynamic-cwd')
  assert.equal(delegationCalls[0]?.ctx.signal, ac.signal)
  assert.deepEqual(delegationCalls[0]?.args, {
    role: 'reviewer',
    prompt: 'Audit diff',
    wait: true,
  })
  // DSH output.render produces text ContentBlock[]
  assert.deepEqual(spawnTool.output.render({}, spawnResult), [
    { type: 'text', text: JSON.stringify(spawnResult) },
  ])

  // Execute with session.header.cwd fallback when workingDirectory has no entry
  const configOnly = spawnAgent('sess-config-only', '/workspace/header-cwd')
  const readResult = await configOnly.registered
    .get('config_read')!
    .execute({ target: 'roles' }, { agent: configOnly.agent })
  assert.deepEqual(readResult, { target: 'roles', items: ['coder', 'reviewer'] })
  assert.equal(configCalls[0]?.ctx.sessionId, 'sess-config-only')
  assert.equal(configCalls[0]?.ctx.cwd, '/workspace/header-cwd')

  // Service returning { isError: true } rejects execute() with clear Error message
  await assert.rejects(
    () => cancelTool.execute({ child_session_id: 'missing' }, { agent: both.agent }),
    /child session not found/,
  )
  await assert.rejects(
    () =>
      configReadTool.execute(
        { target: 'role', role_id: 'missing' },
        { agent: both.agent },
      ),
    /role not found/,
  )

  // 8. When metisSessionPolicy is absent completely, available native tools still register safely
  services.delete('metisSessionPolicy')
  assert.deepEqual(
    [...spawnAgent('sess-no-policy').registered.keys()],
    [
      'agent_spawn',
      'agent_send',
      'agent_status',
      'agent_cancel',
      'config_read',
      'config_propose',
    ],
  )
})

test('tools/pre-execute and approval/request enforce ask_strict, config_propose diff preview, and pre-prompt validation rejection', async () => {
  let currentPreset = 'full-access'
  let activePolicy: MetisSessionPolicyProvider | undefined
  let preExecuteListener:
    | ((
        exec: ToolExecutionLike,
        next: () => Promise<PreToolDecisionLike>,
      ) => Promise<PreToolDecisionLike>)
    | undefined
  let approvalWaterfallListener:
    | ((req: ApprovalRequestLike, next: () => Promise<string>) => Promise<string>)
    | undefined

  const sampleDiff = [
    '--- a/roles/coder.json',
    '+++ b/roles/coder.json',
    '@@ -1,3 +1,3 @@',
    '-  "model": "deepseek-chat"',
    '+  "model": "deepseek-reasoner"',
  ].join('\n')

  let previewCalls = 0
  const configService: MetisConfigServiceLike = {
    async callTool() {
      return { result: { applied: true } }
    },
    previewPropose(args) {
      previewCalls += 1
      if (args.role_id === 'invalid/id') {
        return {
          valid: false,
          error: 'Invalid role_id "invalid/id": must match /^[a-z0-9-]+$/',
        }
      }
      if (args.role_id === 'boom') {
        throw new Error('preview serialization failed')
      }
      return {
        valid: true,
        configOp: 'write_role',
        targetLabel: `role:${String(args.role_id ?? args.target)}`,
        diff: sampleDiff,
      }
    },
  }

  const services = new Map<string, unknown>([['metisConfigService', configService]])
  const ctx: AgentBaseContextLike = {
    get(serviceName) {
      if (serviceName === 'metisSessionPolicy') return activePolicy
      return services.get(serviceName)
    },
    inject(names, callback) {
      if (names.includes('tools')) {
        callback({
          permissionPresets: { current: () => currentPreset },
          on: (_event: string, handler: typeof preExecuteListener) => {
            preExecuteListener = handler
            return () => {}
          },
        })
      }
    },
    on(event, listener) {
      if (event === 'approval/request') {
        approvalWaterfallListener = listener as typeof approvalWaterfallListener
      }
      return () => {}
    },
  }

  apply(ctx)
  assert.ok(preExecuteListener)
  assert.ok(approvalWaterfallListener)

  const allowNext = async (): Promise<PreToolDecisionLike> => ({ kind: 'allow' })
  const agent = { id: 'sess-strict', session: { id: 'sess-strict' } }

  activePolicy = {
    evaluateTool(_sessionId, exec) {
      if (exec.name === 'bash') {
        return {
          decision: 'ask_strict',
          reason: 'Global Baseline redline: destructive command',
        }
      }
      if (exec.name === 'config_propose') {
        const args = exec.arguments as Record<string, unknown> | undefined
        if (args?.role_id === 'denied-by-role') {
          return {
            decision: 'deny',
            reason: 'Role lacks metis.config capability',
          }
        }
        if (args?.role_id === 'allow-attempt') {
          return { decision: 'allow' }
        }
        return {
          decision: 'ask_strict',
          reason: 'Configuration mutation requires strict confirmation',
        }
      }
      return undefined
    },
  }

  // 1. Any ask_strict tool (e.g. Global Baseline redline) sets strict: true on decision
  //    AND enriches DSH approval/request waterfall even after DSH strips extra fields.
  const redlineDecision = await preExecuteListener(
    {
      callId: 'call-redline-1',
      name: 'bash',
      arguments: { command: 'rm -rf /tmp/demo' },
      agent,
    },
    allowNext,
  )
  assert.equal(redlineDecision.kind, 'ask')
  assert.equal(redlineDecision.strict, true)
  assert.equal(
    redlineDecision.reason,
    '[ask_strict] Global Baseline redline: destructive command',
  )

  // Simulate real DSH ToolExecutionPipeline.serviceAsk passing only { agent, toolName, callId, reason, displayReason }
  const dshRedlineApprovalReq: ApprovalRequestLike = {
    agent,
    toolName: 'bash',
    callId: 'call-redline-1',
    reason: redlineDecision.reason,
    displayReason: redlineDecision.displayReason,
  }
  let downstreamObservedReq: ApprovalRequestLike | undefined
  const redlineOutcome = await approvalWaterfallListener(
    dshRedlineApprovalReq,
    async () => {
      downstreamObservedReq = { ...dshRedlineApprovalReq }
      return 'allowed-once'
    },
  )
  assert.equal(redlineOutcome, 'allowed-once')
  assert.equal(downstreamObservedReq?.strict, true)
  assert.equal(Object.hasOwn(dshRedlineApprovalReq, 'command'), false)
  assert.equal(Object.hasOwn(dshRedlineApprovalReq, 'diffPreview'), false)

  // 2. config_propose valid proposal attaches unified diff preview + targetLabel + strict: true
  const proposeDecision = await preExecuteListener(
    {
      callId: 'call-config-1',
      name: 'config_propose',
      arguments: {
        target: 'role',
        action: 'upsert',
        role_id: 'coder',
        data: { model: 'deepseek-reasoner' },
      },
      agent,
    },
    allowNext,
  )
  assert.equal(proposeDecision.kind, 'ask')
  assert.equal(proposeDecision.strict, true)
  assert.equal(proposeDecision.command, sampleDiff)
  assert.equal(proposeDecision.diffPreview, sampleDiff)
  assert.equal(proposeDecision.title, 'role:coder')
  assert.match(proposeDecision.reason ?? '', /^\[ask_strict\] /)

  // Simulate real DSH approval/request waterfall receiving stripped fields from serviceAsk
  const dshConfigApprovalReq: ApprovalRequestLike = {
    agent,
    toolName: 'config_propose',
    callId: 'call-config-1',
    reason: proposeDecision.reason,
    displayReason: proposeDecision.displayReason,
  }
  let downstreamConfigReq: ApprovalRequestLike | undefined
  const configOutcome = await approvalWaterfallListener(
    dshConfigApprovalReq,
    async () => {
      downstreamConfigReq = { ...dshConfigApprovalReq }
      return 'allowed-once'
    },
  )
  assert.equal(configOutcome, 'allowed-once')
  assert.equal(downstreamConfigReq?.strict, true)
  assert.equal(downstreamConfigReq?.command, sampleDiff)
  assert.equal(downstreamConfigReq?.diffPreview, sampleDiff)
  assert.equal(downstreamConfigReq?.title, 'role:coder')

  // 3. Invalid config_propose (preview.valid === false) rejects IMMEDIATELY before prompting or calling next()
  let nextCalledOnInvalid = false
  const invalidDecision = await preExecuteListener(
    {
      callId: 'call-config-invalid',
      name: 'config_propose',
      arguments: { target: 'role', action: 'upsert', role_id: 'invalid/id' },
      agent,
    },
    async () => {
      nextCalledOnInvalid = true
      return { kind: 'allow' }
    },
  )
  assert.equal(nextCalledOnInvalid, false)
  assert.equal(invalidDecision.kind, 'deny')
  assert.equal(
    invalidDecision.reason,
    'Invalid role_id "invalid/id": must match /^[a-z0-9-]+$/',
  )
  assert.deepEqual(invalidDecision.info, {
    name: 'ToolArgsError',
    code: 'INVALID_ARGS',
  })

  // Throwing previewPropose also fails closed before prompting
  const throwingPreviewDecision = await preExecuteListener(
    {
      callId: 'call-config-throw',
      name: 'config_propose',
      arguments: { target: 'role', action: 'upsert', role_id: 'boom' },
      agent,
    },
    allowNext,
  )
  assert.equal(throwingPreviewDecision.kind, 'deny')
  assert.equal(throwingPreviewDecision.reason, 'preview serialization failed')

  // 4. Role policy deny short-circuits BEFORE calling previewPropose
  const previewCountBeforeDeny = previewCalls
  const roleDenied = await preExecuteListener(
    {
      callId: 'call-config-role-deny',
      name: 'config_propose',
      arguments: { target: 'role', action: 'upsert', role_id: 'denied-by-role' },
      agent,
    },
    allowNext,
  )
  assert.equal(roleDenied.kind, 'deny')
  assert.equal(roleDenied.reason, 'Role lacks metis.config capability')
  assert.equal(previewCalls, previewCountBeforeDeny)

  // 5. Even if policy erroneously returns 'allow', config_propose is STILL upgraded to ask_strict
  const upgradedAllow = await preExecuteListener(
    {
      callId: 'call-config-upgrade',
      name: 'config_propose',
      arguments: { target: 'role', action: 'upsert', role_id: 'allow-attempt' },
      agent,
    },
    allowNext,
  )
  assert.equal(upgradedAllow.kind, 'ask')
  assert.equal(upgradedAllow.strict, true)
  assert.equal(upgradedAllow.diffPreview, sampleDiff)

  // 6. Fallback paths without policyProvider NEVER auto-approve config_propose (even under full-access)
  activePolicy = undefined
  currentPreset = 'full-access'
  const fallbackFullAccess = await preExecuteListener(
    {
      callId: 'call-config-fallback-full',
      name: 'config_propose',
      arguments: { target: 'env', action: 'upsert', data: { shell: '/bin/zsh' } },
      agent,
    },
    allowNext,
  )
  assert.equal(fallbackFullAccess.kind, 'ask')
  assert.equal(fallbackFullAccess.strict, true)
  assert.equal(fallbackFullAccess.command, sampleDiff)
  assert.equal(fallbackFullAccess.diffPreview, sampleDiff)
  assert.equal(fallbackFullAccess.title, 'role:env')

  // Fallback under plan mode denies config_propose outright
  currentPreset = 'plan'
  const fallbackPlan = await preExecuteListener(
    {
      callId: 'call-config-fallback-plan',
      name: 'config_propose',
      arguments: { target: 'env', action: 'upsert' },
      agent,
    },
    allowNext,
  )
  assert.equal(fallbackPlan.kind, 'deny')
  assert.match(fallbackPlan.reason, /plan/)

  // 7. Approval request enrichment also works without exec.callId (session+tool fallback)
  //    and with [ask_strict] marker alone.
  currentPreset = 'default'
  const noCallIdDecision = await preExecuteListener(
    {
      name: 'config_propose',
      arguments: { target: 'role', action: 'upsert', role_id: 'fallback-no-callid' },
      agent,
    },
    allowNext,
  )
  assert.equal(noCallIdDecision.kind, 'ask')
  const noCallIdApprovalReq: ApprovalRequestLike = {
    agent,
    toolName: 'config_propose',
    reason: noCallIdDecision.reason,
  }
  await approvalWaterfallListener(noCallIdApprovalReq, async () => 'allowed-once')
  assert.equal(noCallIdApprovalReq.strict, true)
  assert.equal(noCallIdApprovalReq.command, sampleDiff)
  assert.equal(noCallIdApprovalReq.diffPreview, sampleDiff)
  assert.equal(noCallIdApprovalReq.title, 'role:fallback-no-callid')
})

test('registers in-process METIS_WORK_TOOL_SPECS scoped by work capabilities and enforces zero tools for origin=sidecar', async () => {
  assert.deepEqual(
    METIS_WORK_TOOL_SPECS.map((s) => s.name),
    ['work_query', 'work_mutate', 'work_recall', 'work_signal'],
  )

  const workCalls: Array<{
    readonly ctx: MetisNativeToolCallContext
    readonly tool: string
    readonly args: Record<string, unknown>
  }> = []
  const workService: MetisWorkServiceLike = {
    async callTool(callCtx, tool, args) {
      workCalls.push({ ctx: callCtx, tool, args })
      return { result: { ok: true, tool, sessionId: callCtx.sessionId } }
    },
  }

  const capsBySession = new Map<string, readonly string[]>([
    ['sess-orch', ['work.read', 'work.signal', 'work.mutate']],
    ['sess-worker', ['work.read', 'work.signal']],
    ['sess-sidecar', ['work.read', 'work.signal', 'work.mutate', 'agents.delegate', 'metis.config']],
  ])
  const originsBySession = new Map<string, string>([
    ['sess-orch', 'user'],
    ['sess-worker', 'subagent'],
    ['sess-sidecar', 'sidecar'],
  ])

  let agentCreatedListener: ((payload: unknown) => void) | undefined
  let preExecuteListener:
    | ((
        exec: ToolExecutionLike,
        next: () => Promise<PreToolDecisionLike>,
      ) => Promise<PreToolDecisionLike>)
    | undefined

  const policyProvider: MetisSessionPolicyProvider = {
    getSessionCapabilities: (sid) => capsBySession.get(sid),
    getSessionOrigin: (sid) => originsBySession.get(sid),
  }

  const ctx: AgentBaseContextLike = {
    metisSessionPolicy: policyProvider,
    metisWorkService: workService,
    metisDelegationService: {
      async callTool() {
        return { result: { ok: true } }
      },
    },
    metisConfigService: {
      async callTool() {
        return { result: { ok: true } }
      },
    },
    inject(names, cb) {
      if (names.includes('tools')) {
        cb({
          metisSessionPolicy: policyProvider,
          permissionPresets: { current: () => 'default' },
          on(event: string, listener: typeof preExecuteListener) {
            if (event === 'tools/pre-execute') {
              preExecuteListener = listener
            }
          },
        })
      }
    },
    on(event, listener) {
      if (event === 'agent/created') {
        agentCreatedListener = listener
      }
    },
  }

  apply(ctx)
  assert.ok(agentCreatedListener)
  assert.ok(preExecuteListener)

  // 1. Orchestrator gets all 4 work tools and dispatches in-process to metisWorkService
  const orchRegistered = new Map<string, DshNativeToolDefinitionLike>()
  agentCreatedListener({
    agent: {
      id: 'sess-orch',
      session: { id: 'sess-orch', cwd: '/repo/metis' },
      ctx: {
        tools: {
          register: (def: DshNativeToolDefinitionLike) => {
            orchRegistered.set(def.name, def)
          },
        },
      },
    },
  })
  assert.deepEqual(
    [...orchRegistered.keys()].sort(),
    ['work_mutate', 'work_query', 'work_recall', 'work_signal'],
  )
  const mutateOut = await orchRegistered.get('work_mutate')!.execute({ op: 'create' }, {})
  assert.deepEqual(mutateOut, { ok: true, tool: 'work_mutate', sessionId: 'sess-orch' })
  assert.equal(workCalls.length, 1)
  assert.equal(workCalls[0]!.ctx.cwd, '/repo/metis')

  // 2. Worker with work.read + work.signal gets ONLY work_query, work_recall, work_signal (NO work_mutate)
  const workerRegistered = new Map<string, DshNativeToolDefinitionLike>()
  agentCreatedListener({
    agent: {
      id: 'sess-worker',
      session: { id: 'sess-worker', cwd: '/repo/metis' },
      ctx: {
        tools: {
          register: (def: DshNativeToolDefinitionLike) => {
            workerRegistered.set(def.name, def)
          },
        },
      },
    },
  })
  assert.deepEqual(
    [...workerRegistered.keys()].sort(),
    ['work_query', 'work_recall', 'work_signal'],
  )

  // 3. origin === 'sidecar' receives ZERO registered tools, restricts all builtin tools, and denies pre-execute
  const sidecarRegistered: string[] = []
  let sidecarRestricted: readonly string[] | undefined
  agentCreatedListener({
    agent: {
      id: 'sess-sidecar',
      session: { id: 'sess-sidecar', cwd: '/tmp/sidecar' },
      ctx: {
        tools: {
          view: () => ({ restrictableNames: ['read', 'write', 'bash', 'run_code'] }),
          restrict: (filter: { readonly deny?: readonly string[] }) => {
            sidecarRestricted = filter.deny
          },
          register: (def: DshNativeToolDefinitionLike) => {
            sidecarRegistered.push(def.name)
          },
        },
      },
    },
  })
  assert.deepEqual(sidecarRegistered, [])
  assert.deepEqual(sidecarRestricted?.slice().sort(), ['bash', 'read', 'write'])

  const sidecarPreExec = await preExecuteListener(
    {
      name: 'read',
      agent: { id: 'sess-sidecar', session: { id: 'sess-sidecar' } },
    },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(sidecarPreExec.kind, 'deny')
  assert.match(sidecarPreExec.reason, /sidecar/i)

  // P0-2 regression: DSH Sidecar MUST NEVER bypass via outer PTC run_code transport
  const sidecarRunCodePreExec = await preExecuteListener(
    {
      name: 'run_code',
      parent: undefined,
      agent: { id: 'sess-sidecar', session: { id: 'sess-sidecar' } },
    },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(sidecarRunCodePreExec.kind, 'deny')
  assert.match(sidecarRunCodePreExec.reason, /sidecar/i)
})

test('agent/created prefers dynamic workService.getToolDefinitionsForSession and keeps flat V2 METIS_WORK_TOOL_SPECS fallback aligned', () => {
  // 1. Verify flat V2 fallback schema has all 6 V2 work_signal ops and zero opaque data/payload black boxes
  const signalSpec = METIS_WORK_TOOL_SPECS.find((s) => s.name === 'work_signal')
  assert.ok(signalSpec)
  const signalProps = (signalSpec.parameters as { properties: Record<string, { enum?: string[] }> })
    .properties
  assert.deepEqual(signalProps.op?.enum, [
    'stage_ready',
    'needs_input',
    'propose_split',
    'report_blocker',
    'report_artifact',
    'update_spec',
  ])
  // Static fallback matches orchestrator policy byte-for-byte: `review` & `verdict`
  // stay restricted to independent reviewer/audit roles via getToolDefinitionsForSession.
  assert.deepEqual(signalProps.artifactKind?.enum, [
    'spec',
    'decision',
    'proof',
    'note',
    'lesson',
    'digest',
  ])
  assert.equal('verdict' in signalProps, false)
  assert.equal('payload' in signalProps, false)
  const mutateSpec = METIS_WORK_TOOL_SPECS.find((s) => s.name === 'work_mutate')
  assert.ok(mutateSpec)
  const mutateProps = (mutateSpec.parameters as { properties: Record<string, unknown> }).properties
  assert.equal('data' in mutateProps, false)

  // 2. Dynamic getToolDefinitionsForSession overrides fallback with role-trimmed definitions
  const customReviewerDefs = [
    {
      name: 'work_query' as const,
      description: 'Query work, list, frontier, or graph.',
      inputSchema: { type: 'object', properties: { op: { type: 'string', enum: ['show'] } }, required: ['op'] },
    },
    {
      name: 'work_signal' as const,
      description: 'Emit work signal or artifact.',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['stage_ready', 'needs_input', 'report_artifact'] },
          artifactKind: { type: 'string', enum: ['review', 'proof', 'note'] },
          verdict: { type: 'string', enum: ['approved', 'changes_requested', 'ambiguous'] },
        },
        required: ['op'],
      },
    },
  ]

  let agentCreatedListener: ((payload: unknown) => void) | undefined
  const workService: MetisWorkServiceLike = {
    async callTool() {
      return { result: { ok: true } }
    },
    getToolDefinitionsForSession(sid) {
      if (sid === 'sess-reviewer') return customReviewerDefs
      if (sid === 'sess-zero-cap') return []
      if (sid === 'sess-throw') throw new Error('boom')
      return undefined
    },
  }

  apply({
    metisWorkService: workService,
    on(event, listener) {
      if (event === 'agent/created') agentCreatedListener = listener
    },
  })
  assert.ok(agentCreatedListener)

  const registerFor = (sid: string): Map<string, DshNativeToolDefinitionLike> => {
    const map = new Map<string, DshNativeToolDefinitionLike>()
    agentCreatedListener!({
      agent: {
        id: sid,
        session: { id: sid },
        ctx: {
          tools: {
            register: (def: DshNativeToolDefinitionLike) => {
              map.set(def.name, def)
            },
          },
        },
      },
    })
    return map
  }

  const reviewerTools = registerFor('sess-reviewer')
  assert.deepEqual([...reviewerTools.keys()], ['work_query', 'work_signal'])
  assert.deepEqual(reviewerTools.get('work_signal')?.parameters, customReviewerDefs[1]!.inputSchema)
  assert.equal(reviewerTools.get('work_query')?.isConcurrencySafe?.({}), true)

  // Empty array from dynamic provider registers zero work tools (no unintended fallback)
  const zeroCapTools = registerFor('sess-zero-cap')
  assert.deepEqual([...zeroCapTools.keys()], [])

  // Undefined or throwing provider safely falls back to METIS_WORK_TOOL_SPECS
  const fallbackTools = registerFor('sess-default')
  assert.deepEqual(
    [...fallbackTools.keys()],
    ['work_query', 'work_mutate', 'work_recall', 'work_signal'],
  )
  const thrownFallbackTools = registerFor('sess-throw')
  assert.deepEqual(
    [...thrownFallbackTools.keys()],
    ['work_query', 'work_mutate', 'work_recall', 'work_signal'],
  )
})

test('agent/created reconciles live agent Work/delegation/config tools and restrictions when bindSessionRole fires onPolicyChanged afterwards', () => {
  type BoundRole = 'orchestrator' | 'planner' | 'reviewer' | 'sidecar'
  const bindings = new Map<string, BoundRole>()
  const policyListeners = new Set<(sessionId: string) => void>()

  const policyProvider: MetisSessionPolicyProvider = {
    getSessionOrigin(sid) {
      return bindings.get(sid) === 'sidecar' ? 'sidecar' : undefined
    },
    getSessionCapabilities(sid) {
      const role = bindings.get(sid)
      if (!role) return undefined
      if (role === 'sidecar') return []
      if (role === 'orchestrator') return ['work.read', 'work.signal', 'work.mutate', 'agents.delegate', 'metis.config']
      if (role === 'planner') return ['work.read', 'work.signal', 'agents.delegate']
      return ['work.read', 'work.signal']
    },
    getDeniedToolNames(sid) {
      const role = bindings.get(sid)
      if (!role || role === 'orchestrator') return undefined
      if (role === 'sidecar') return ['read', 'write', 'bash']
      return ['write', 'bash']
    },
    onPolicyChanged(listener) {
      policyListeners.add(listener)
      return () => policyListeners.delete(listener)
    },
  }

  const workService: MetisWorkServiceLike = {
    async callTool() {
      return { result: { ok: true } }
    },
    getToolDefinitionsForSession(sid) {
      const role = bindings.get(sid)
      if (role === 'sidecar') return []
      if (role === 'orchestrator') {
        return [
          { name: 'work_query', description: 'query', inputSchema: { type: 'object', properties: { op: { enum: ['show'] } } } },
          { name: 'work_mutate', description: 'mutate', inputSchema: { type: 'object', properties: { op: { enum: ['create'] } } } },
          { name: 'work_recall', description: 'recall', inputSchema: { type: 'object', properties: { op: { enum: ['search'] } } } },
          { name: 'work_signal', description: 'signal', inputSchema: { type: 'object', properties: { op: { enum: ['stage_ready'] } } } },
        ]
      }
      if (role === 'planner') {
        return [
          { name: 'work_query', description: 'query', inputSchema: { type: 'object', properties: { op: { enum: ['show'] } } } },
          { name: 'work_recall', description: 'recall', inputSchema: { type: 'object', properties: { op: { enum: ['search'] } } } },
          { name: 'work_signal', description: 'planner signal', inputSchema: { type: 'object', properties: { op: { enum: ['stage_ready', 'update_spec'] } } } },
        ]
      }
      if (role === 'reviewer') {
        return [
          { name: 'work_query', description: 'query', inputSchema: { type: 'object', properties: { op: { enum: ['show'] } } } },
          { name: 'work_signal', description: 'reviewer signal', inputSchema: { type: 'object', properties: { op: { enum: ['report_artifact'] }, verdict: { enum: ['approved', 'changes_requested'] } } } },
        ]
      }
      // Unbound fail-closed explorer fallback (mirrors MetisWorkService before bindSessionRole)
      return [
        { name: 'work_query', description: 'explorer query', inputSchema: { type: 'object', properties: { op: { enum: ['show'] } } } },
        { name: 'work_recall', description: 'explorer recall', inputSchema: { type: 'object', properties: { op: { enum: ['search'] } } } },
        { name: 'work_signal', description: 'explorer signal', inputSchema: { type: 'object', properties: { op: { enum: ['needs_input'] } } } },
      ]
    },
  }

  let onAgentCreated: ((payload: unknown) => void) | undefined
  apply({
    metisSessionPolicy: policyProvider,
    metisWorkService: workService,
    metisDelegationService: { async callTool() { return { result: { ok: true } } } },
    metisConfigService: { async callTool() { return { result: { ok: true } } } },
    on(event, listener) {
      if (event === 'agent/created') onAgentCreated = listener
    },
  })
  assert.ok(onAgentCreated)

  const spawnAgentThenBind = (sid: string, role: BoundRole) => {
    const activeTools = new Map<string, DshNativeToolDefinitionLike>()
    const activeRestrictions = new Set<string>()
    const agent = {
      id: sid,
      session: { id: sid },
      ctx: {
        tools: {
          view: () => ({ restrictableNames: new Set(['read', 'write', 'bash']) }),
          register: (def: DshNativeToolDefinitionLike) => {
            activeTools.set(def.name, def)
            return () => {
              if (activeTools.get(def.name) === def) activeTools.delete(def.name)
            }
          },
          restrict: (filter: { readonly deny?: readonly string[] }) => {
            const added = [...(filter.deny ?? [])]
            for (const name of added) activeRestrictions.add(name)
            return () => {
              for (const name of added) activeRestrictions.delete(name)
            }
          },
        },
      },
    }
    // 1. Fire agent/created BEFORE bindSessionRole (reproduces DSH controller.create ordering!)
    onAgentCreated!({ agent })
    // Provisionally downgraded to explorer (no work_mutate)
    assert.equal(activeTools.has('work_mutate'), false)

    // 2. Now bindSessionRole fires onPolicyChanged(sid)
    bindings.set(sid, role)
    for (const listener of policyListeners) listener(sid)
    return { activeTools, activeRestrictions }
  }

  // Orchestrator regains work_mutate + delegation + config tools
  const orch = spawnAgentThenBind('dsh-orch', 'orchestrator')
  assert.equal(orch.activeTools.has('work_mutate'), true)
  assert.equal(orch.activeTools.has('agent_spawn'), true)
  assert.equal(orch.activeTools.has('config_read'), true)
  assert.equal(orch.activeRestrictions.size, 0)

  // Planner regains update_spec, drops config_read, restricts write/bash
  const plan = spawnAgentThenBind('dsh-plan', 'planner')
  assert.equal(plan.activeTools.has('work_mutate'), false)
  assert.equal(plan.activeTools.has('config_read'), false)
  const planSignalOps = (plan.activeTools.get('work_signal')?.parameters as { properties: { op: { enum: string[] } } })
    .properties.op.enum
  assert.ok(planSignalOps.includes('update_spec'))
  assert.equal(plan.activeRestrictions.has('write'), true)
  assert.equal(plan.activeRestrictions.has('bash'), true)

  // Reviewer regains verdict schema & drops agent_spawn/config_read
  const rev = spawnAgentThenBind('dsh-rev', 'reviewer')
  assert.equal(rev.activeTools.has('agent_spawn'), false)
  assert.equal(rev.activeTools.has('work_mutate'), false)
  const revProps = (rev.activeTools.get('work_signal')?.parameters as { properties: Record<string, unknown> }).properties
  assert.ok('verdict' in revProps)

  // Sidecar disposes ALL provisionally registered native tools and restricts global tools
  const sidecar = spawnAgentThenBind('dsh-sidecar', 'sidecar')
  assert.equal(sidecar.activeTools.size, 0, 'sidecar must dispose all provisional native tools on bind')
  assert.deepEqual([...sidecar.activeRestrictions].sort(), ['bash', 'read', 'write'])
})
