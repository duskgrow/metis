import assert from 'node:assert/strict'
import test from 'node:test'
import {
  apply,
  classifyDshMcpAccess,
  decideMetisDshToolPermission,
  extractDshSessionId,
  parseDshMcpTool,
  permissionModeFromPreset,
  stripVendorNamespace,
  toolRequiresMetisApproval,
  type AgentBaseContextLike,
  type DshPromptSectionLike,
  type MetisSessionPolicyProvider,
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
  assert.equal(toolRequiresMetisApproval('auto-edit', 'mcp__metis-work__work_signal'), true)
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
  assert.equal(classifyDshMcpAccess({ mcpServer: 'metis-work', mcpTool: 'work_signal' }), 'write')
  assert.equal(classifyDshMcpAccess({ mcpServer: 'metis-work', mcpTool: 'work_other' }), 'unknown')
})

test('decides permissions for MCP tools across all four permission modes', () => {
  // Unannotated external MCP tool
  assert.equal(decideMetisDshToolPermission('default', 'mcp__github__create_issue'), 'ask')
  assert.equal(decideMetisDshToolPermission('auto-edit', 'mcp__github__create_issue'), 'ask')
  assert.equal(decideMetisDshToolPermission('plan', 'mcp__github__create_issue'), 'deny')
  assert.equal(decideMetisDshToolPermission('full-access', 'mcp__github__create_issue'), 'allow')

  // Built-in metis-work read verbs auto-allow in all modes
  for (const mode of ['plan', 'default', 'auto-edit', 'full-access'] as const) {
    assert.equal(decideMetisDshToolPermission(mode, 'mcp__metis-work__work_query'), 'allow')
    assert.equal(decideMetisDshToolPermission(mode, 'mcp__metis-work__work_recall'), 'allow')
    assert.equal(decideMetisDshToolPermission(mode, 'mcp_metis_work_work_query'), 'allow')
  }

  // Built-in metis-work write verbs require approval or deny in plan
  for (const tool of ['mcp__metis-work__work_mutate', 'mcp__metis-work__work_signal']) {
    assert.equal(decideMetisDshToolPermission('default', tool), 'ask')
    assert.equal(decideMetisDshToolPermission('auto-edit', tool), 'ask')
    assert.equal(decideMetisDshToolPermission('plan', tool), 'deny')
    assert.equal(decideMetisDshToolPermission('full-access', tool), 'allow')
  }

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
  assert.equal((await listener(exec('mcp__metis-work__work_signal'), allowNext)).kind, 'ask')

  // auto-edit must NOT auto-approve external MCP or metis-work mutations
  currentPreset = 'auto-edit'
  assert.equal((await listener(exec('mcp__github__create_issue'), allowNext)).kind, 'ask')
  assert.equal((await listener(exec('mcp__metis-work__work_mutate'), allowNext)).kind, 'ask')
  assert.equal((await listener(exec('mcp__metis-work__work_signal'), allowNext)).kind, 'ask')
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
  assert.equal((await listener(exec('mcp__metis-work__work_signal'), allowNext)).kind, 'deny')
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
    readonly expectedTool: 'work_mutate' | 'work_signal'
  }> = [
    { name: 'mcp__metis_work__work_mutate', expectedTool: 'work_mutate' },
    { name: 'MCP__METIS-WORK__WORK_SIGNAL', expectedTool: 'work_signal' },
    { name: 'default_api:mcp_METIS_WORK_WORK_MUTATE', expectedTool: 'work_mutate' },
    {
      name: 'default_api:call_mcp_tool',
      arguments: { ServerName: 'metis_work', ToolName: 'WORK_MUTATE' },
      expectedTool: 'work_mutate',
    },
    {
      name: 'tools/call_mcp_tool',
      arguments: { ServerName: 'METIS_WORK', ToolName: 'Work_Signal' },
      expectedTool: 'work_signal',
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

  // Direct classifyDshMcpAccess calls also normalize metis-work server/tool casing
  assert.equal(classifyDshMcpAccess({ mcpServer: 'METIS_WORK', mcpTool: 'WORK_QUERY' }), 'read')
  assert.equal(classifyDshMcpAccess({ mcpServer: 'Metis-Work', mcpTool: 'Work_Recall' }), 'read')
  assert.equal(classifyDshMcpAccess({ mcpServer: 'metis_work', mcpTool: 'WORK_MUTATE' }), 'write')
  assert.equal(classifyDshMcpAccess({ mcpServer: 'METIS-WORK', mcpTool: 'Work_Signal' }), 'write')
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
