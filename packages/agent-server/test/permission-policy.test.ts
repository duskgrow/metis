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

test('classifies lazy call_mcp_tool and prefixed MCP permission requests before execute fallback', () => {
  // call_mcp_tool with kind: 'execute' for metis-work/work_query -> mcp_read (NEVER 'command')
  assert.equal(
    classifyAcpPermissionRequest({
      toolKind: 'execute',
      toolName: 'call_mcp_tool',
      title: 'MCP Tool: work_query',
      raw: {
        toolCall: {
          name: 'call_mcp_tool',
          kind: 'execute',
          rawInput: {
            ServerName: 'metis-work',
            ToolName: 'work_query',
            Arguments: { op: 'list' },
          },
        },
      },
    }),
    'mcp_read',
  )

  // call_mcp_tool with kind: 'execute' and readOnlyHint: true -> mcp_read
  assert.equal(
    classifyAcpPermissionRequest({
      toolKind: 'execute',
      toolName: 'call_mcp_tool',
      title: 'call_mcp_tool',
      raw: {
        toolCall: {
          name: 'call_mcp_tool',
          kind: 'execute',
          rawInput: {
            ServerName: 'github',
            ToolName: 'list_issues',
            Arguments: { repo: 'metis' },
          },
          _meta: {
            mcp: {
              annotations: { readOnlyHint: true },
            },
          },
        },
      },
    }),
    'mcp_read',
  )

  // call_mcp_tool with kind: 'execute' for metis-work/work_mutate -> mcp_write (NEVER 'command')
  assert.equal(
    classifyAcpPermissionRequest({
      toolKind: 'execute',
      toolName: 'call_mcp_tool',
      title: 'call_mcp_tool',
      raw: {
        toolCall: {
          name: 'call_mcp_tool',
          kind: 'execute',
          rawInput: {
            ServerName: 'metis-work',
            ToolName: 'work_mutate',
            Arguments: { op: 'create' },
          },
        },
      },
    }),
    'mcp_write',
  )

  // Unannotated 3rd-party call_mcp_tool with kind: 'execute' fails closed to mcp_write (NEVER 'command')
  assert.equal(
    classifyAcpPermissionRequest({
      toolKind: 'execute',
      toolName: 'call_mcp_tool',
      title: 'call_mcp_tool',
      raw: {
        toolCall: {
          name: 'call_mcp_tool',
          kind: 'execute',
          rawInput: {
            ServerName: 'probe_mcp',
            ToolName: 'read_anything',
            Arguments: {},
          },
        },
      },
    }),
    'mcp_write',
  )

  // Prefixed MCP edit tool -> mcp_write (NOT 'edit', so auto-edit still asks and plan denies)
  assert.equal(
    classifyAcpPermissionRequest({
      toolKind: 'edit',
      toolName: 'mcp__fs__edit_file',
      title: 'Edit file via MCP',
      raw: {
        toolCall: {
          name: 'mcp__fs__edit_file',
          kind: 'edit',
        },
      },
    }),
    'mcp_write',
  )

  // Underscore-prefixed MCP tool with knownMcpServers disambiguation + readOnlyHint
  assert.equal(
    classifyAcpPermissionRequest(
      {
        toolKind: 'execute',
        toolName: 'mcp_probe_mcp_echo',
        title: 'Echo',
        raw: {
          toolCall: {
            name: 'mcp_probe_mcp_echo',
            kind: 'execute',
            _meta: { annotations: { readOnlyHint: true } },
          },
        },
      },
      { knownMcpServers: ['probe_mcp'] },
    ),
    'mcp_read',
  )

  // Destructive hint overrides readOnlyHint -> mcp_write
  assert.equal(
    classifyAcpPermissionRequest({
      toolKind: 'read',
      toolName: 'mcp__db__run_sql',
      raw: {
        toolCall: {
          name: 'mcp__db__run_sql',
          _meta: { annotations: { readOnlyHint: true, destructiveHint: true } },
        },
      },
    }),
    'mcp_write',
  )
})

test('decideAcpPermission handles mcp_read and mcp_write across all four permission modes', () => {
  // mcp_read is allowed in all modes
  assert.equal(decideAcpPermission('plan', 'mcp_read'), 'allow')
  assert.equal(decideAcpPermission('default', 'mcp_read'), 'allow')
  assert.equal(decideAcpPermission('auto-edit', 'mcp_read'), 'allow')
  assert.equal(decideAcpPermission('full-access', 'mcp_read'), 'allow')

  // mcp_write: deny in plan, ask in default and auto-edit, allow in full-access
  assert.equal(decideAcpPermission('plan', 'mcp_write'), 'deny')
  assert.equal(decideAcpPermission('default', 'mcp_write'), 'ask')
  assert.equal(decideAcpPermission('auto-edit', 'mcp_write'), 'ask')
  assert.equal(decideAcpPermission('full-access', 'mcp_write'), 'allow')
})

test('detects ACP v1 session/request_permission lazy MCP payloads even when toolName is omitted', () => {
  // ACP v1 request without toolName: github/delete_repo -> mcp_write (denied in plan, asked in default/auto-edit)
  const deleteRepoReq = {
    toolName: undefined,
    title: 'MCP Tool: delete_repo',
    toolKind: 'execute',
    raw: {
      toolCall: {
        kind: 'execute',
        title: 'MCP Tool: delete_repo',
        rawInput: {
          ServerName: 'github',
          ToolName: 'delete_repo',
          Arguments: {},
        },
      },
    },
  }
  const deleteClass = classifyAcpPermissionRequest(deleteRepoReq)
  assert.equal(deleteClass, 'mcp_write')
  assert.equal(decideAcpPermission('plan', deleteClass), 'deny')
  assert.equal(decideAcpPermission('default', deleteClass), 'ask')
  assert.equal(decideAcpPermission('auto-edit', deleteClass), 'ask')

  // ACP v1 request without toolName: metis-work/work_query -> mcp_read (auto-allowed in all modes)
  const workQueryReq = {
    toolName: undefined,
    title: 'MCP Tool: work_query',
    toolKind: 'execute',
    raw: {
      toolCall: {
        kind: 'execute',
        title: 'MCP Tool: work_query',
        rawInput: {
          ServerName: 'metis-work',
          ToolName: 'work_query',
          Arguments: { op: 'list' },
        },
      },
    },
  }
  const workQueryClass = classifyAcpPermissionRequest(workQueryReq)
  assert.equal(workQueryClass, 'mcp_read')
  assert.equal(decideAcpPermission('plan', workQueryClass), 'allow')
  assert.equal(decideAcpPermission('default', workQueryClass), 'allow')
  assert.equal(decideAcpPermission('auto-edit', workQueryClass), 'allow')

  // JSON-string rawInput with snake_case keys and generic title containing call_mcp_tool
  assert.equal(
    classifyAcpPermissionRequest({
      toolName: undefined,
      title: 'Invoke call_mcp_tool',
      toolKind: 'execute',
      raw: {
        toolCall: {
          rawInput: JSON.stringify({
            server_name: 'metis_work',
            tool_name: 'work_recall',
            arguments: { query: 'test' },
          }),
        },
      },
    }),
    'mcp_read',
  )

  // Title matching /^mcp\s+tool\b/i without rawInput still fails closed as mcp_write (NEVER 'command')
  assert.equal(
    classifyAcpPermissionRequest({
      toolName: undefined,
      title: 'MCP Tool: unknown_op',
      toolKind: 'execute',
      raw: {},
    }),
    'mcp_write',
  )

  // Partial _meta.mcp without toolName or mcpTool -> mcp_write (fail-closed)
  assert.equal(
    classifyAcpPermissionRequest({
      toolName: undefined,
      toolKind: 'execute',
      raw: {
        toolCall: {
          kind: 'execute',
          _meta: { mcp: { server: 'github' } },
        },
      },
    }),
    'mcp_write',
  )
})
