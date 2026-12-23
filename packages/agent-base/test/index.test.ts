import assert from 'node:assert/strict'
import test from 'node:test'
import {
  apply,
  classifyDshMcpAccess,
  decideMetisDshToolPermission,
  parseDshMcpTool,
  permissionModeFromPreset,
  stripVendorNamespace,
  toolRequiresMetisApproval,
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
