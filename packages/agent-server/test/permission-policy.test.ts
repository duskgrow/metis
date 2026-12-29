import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
  type MetisRoleSpec,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  buildPermissionEvalRequestFromAcp,
  classifyAcpPermissionRequest,
  decideAcpPermission,
  evaluateAcpRolePermission,
  evaluateRolePermissionWithBuiltinSemantics,
  legacyHostPermissionModeFromAcpMode,
  normalizeEvalPathAgainstCwd,
  parseHostPermissionMode,
} from '../src/permission-policy.ts'
import { BUILTIN_METIS_ROLES } from '../src/roles.ts'

const USER_IMAGE_GEN_ROLE: MetisRoleSpec = {
  schemaVersion: 1,
  id: 'image-gen',
  name: '生图专员',
  description: '用户自定义图像生成专员',
  source: 'user',
  capabilities: ['fs.read', 'media.generate_image'],
  permissions: {
    sandbox: 'read-only',
    onAsk: 'deny',
    defaults: { 'fs.read': 'allow', 'media.generate_image': 'allow' },
  },
  delegation: { allow: [], maxDepth: 0, interaction: 'one_shot' },
  runtime: { engineAffinity: 'acp:agy', excludeEngineDefaults: true },
  prompt: 'Generate images directly.',
}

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

test('Phase 2B: maps metis-terminal and metis-search across direct, slash, and wrapped call_mcp_tool forms into the 4-state engine', () => {
  const defaultRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!
  const explorerRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'explorer')!
  const allowAllTerminalRole: MetisRoleSpec = {
    ...defaultRole,
    id: 'auto-coder',
    permissions: {
      ...defaultRole.permissions,
      defaults: {
        ...defaultRole.permissions.defaults,
        'terminal.exec': 'allow',
      },
    },
  }
  const deniedTerminalRole: MetisRoleSpec = {
    ...defaultRole,
    id: 'no-shell',
    permissions: {
      ...defaultRole.permissions,
      defaults: {
        ...defaultRole.permissions.defaults,
        'terminal.exec': 'deny',
      },
    },
  }
  const cwd = '/workspace/metis'

  // 1. metis-terminal/run_command wrapped (`call_mcp_tool`), direct (`mcp_metis-terminal_run_command`), and slash (`metis-terminal/run_command`)
  const forms = [
    (command: string, extra?: Record<string, unknown>) => ({
      toolKind: 'execute',
      toolName: 'call_mcp_tool',
      title: 'call_mcp_tool',
      raw: {
        toolCall: {
          name: 'call_mcp_tool',
          rawInput: {
            server: 'metis-terminal',
            tool: 'run_command',
            arguments: { command, ...(extra ?? {}) },
          },
        },
      },
    }),
    (command: string, extra?: Record<string, unknown>) => ({
      toolKind: 'execute',
      toolName: 'mcp_metis-terminal_run_command',
      title: 'run_command',
      raw: {
        toolCall: {
          name: 'mcp_metis-terminal_run_command',
          rawInput: { command, ...(extra ?? {}) },
        },
      },
    }),
    (command: string, extra?: Record<string, unknown>) => ({
      toolKind: 'execute',
      toolName: 'metis-terminal/run_command',
      title: 'metis-terminal/run_command',
      raw: {
        toolCall: {
          name: 'metis-terminal/run_command',
          rawInput: { command, ...(extra ?? {}) },
        },
      },
    }),
  ]

  for (const buildReq of forms) {
    // Normal command governed by role terminal.exec default ('ask' on defaultRole, 'allow' on allowAllTerminalRole)
    const normalEval = evaluateAcpRolePermission({
      role: defaultRole,
      req: buildReq('npm test'),
      cwd,
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    })
    assert.equal(normalEval.request.capability, 'terminal.exec')
    assert.equal(normalEval.request.command, 'npm test')
    assert.equal(normalEval.result.effectiveDecision, 'ask')

    // Session Grant unlocks normal command
    const grantedEval = evaluateAcpRolePermission({
      role: defaultRole,
      req: buildReq('npm test'),
      cwd,
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
      sessionGrants: [
        {
          id: 'g-1',
          capability: 'terminal.exec',
          scopeKey: 'terminal.exec:npm test',
          label: 'Allow npm test',
          match: { commands: ['npm test'] },
          createdAt: '2026-12-23T00:00:00.000Z',
        },
      ],
    })
    assert.equal(grantedEval.result.effectiveDecision, 'allow')

    // Global Baseline hard deny (`rm -rf /`, including chained via shell splitter `echo ok && rm -rf /`)
    const catastrophicEval = evaluateAcpRolePermission({
      role: allowAllTerminalRole,
      req: buildReq('echo ok && rm -rf /'),
      cwd,
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    })
    assert.equal(catastrophicEval.result.effectiveDecision, 'deny')
    assert.equal(catastrophicEval.result.source, 'global_baseline')

    // Global Baseline high-risk redline (`git push --force`) cannot be downgraded by role allow or grants
    const forcePushEval = evaluateAcpRolePermission({
      role: allowAllTerminalRole,
      req: buildReq('git push --force origin main'),
      cwd,
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    })
    assert.equal(forcePushEval.result.effectiveDecision, 'ask_strict')
    assert.equal(forcePushEval.result.source, 'global_baseline')

    // With onAskOverride='deny' or baseline hard-deny, git push --force resolves to 'deny'
    const forcePushDenied = evaluateAcpRolePermission({
      role: allowAllTerminalRole,
      req: buildReq('git push --force origin main'),
      cwd,
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
      onAskOverride: 'deny',
    })
    assert.equal(forcePushDenied.result.effectiveDecision, 'deny')

    // Escaping workspace via args.cwd is denied under workspace-write & read-only sandboxes
    const cwdEscapeEval = evaluateAcpRolePermission({
      role: allowAllTerminalRole,
      req: buildReq('ls', { cwd: '/etc' }),
      cwd,
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    })
    assert.equal(cwdEscapeEval.result.effectiveDecision, 'deny')

    // Subdirectory inside workspace is allowed
    const cwdInsideEval = evaluateAcpRolePermission({
      role: allowAllTerminalRole,
      req: buildReq('ls', { cwd: 'packages/agent-server' }),
      cwd,
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    })
    assert.equal(cwdInsideEval.result.effectiveDecision, 'allow')
  }

  // 2. task_control governed by role terminal.exec rules
  const taskControlAsk = evaluateAcpRolePermission({
    role: defaultRole,
    req: {
      toolName: 'mcp_metis-terminal_task_control',
      raw: { toolCall: { rawInput: { task_id: 't1', action: 'kill' } } },
    },
    cwd,
  })
  assert.equal(taskControlAsk.request.capability, 'terminal.exec')
  assert.equal(taskControlAsk.result.effectiveDecision, 'ask')

  const taskControlDenied = evaluateAcpRolePermission({
    role: explorerRole,
    req: {
      toolName: 'mcp_metis-terminal_task_control',
      raw: { toolCall: { rawInput: { task_id: 't1', action: 'kill' } } },
    },
    cwd,
  })
  assert.equal(taskControlDenied.result.effectiveDecision, 'deny')

  // 3. task_output & task_list: allowed when terminal.exec allowed/asked, denied when terminal.exec denied
  for (const obsTool of ['task_output', 'task_list'] as const) {
    const req = {
      toolName: `mcp_metis-terminal_${obsTool}`,
      raw: { toolCall: { rawInput: obsTool === 'task_output' ? { task_id: 't1' } : {} } },
    }
    assert.equal(
      evaluateAcpRolePermission({ role: defaultRole, req, cwd }).result.effectiveDecision,
      'allow',
    )
    assert.equal(
      evaluateAcpRolePermission({ role: allowAllTerminalRole, req, cwd }).result.effectiveDecision,
      'allow',
    )
    assert.equal(
      evaluateAcpRolePermission({ role: explorerRole, req, cwd }).result.effectiveDecision,
      'deny',
    )
    assert.equal(
      evaluateAcpRolePermission({ role: deniedTerminalRole, req, cwd }).result.effectiveDecision,
      'deny',
    )
  }

  // 4. metis-search: search_files & search_content map to search.code + Global Baseline secret-path deny + workspace confinement
  const searchOk = evaluateAcpRolePermission({
    role: explorerRole,
    req: {
      toolName: 'call_mcp_tool',
      raw: {
        toolCall: {
          rawInput: {
            ServerName: 'metis-search',
            ToolName: 'search_content',
            Arguments: { query: 'MetisHostRuntime', path: 'packages/agent-server' },
          },
        },
      },
    },
    cwd,
    globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
  })
  assert.equal(searchOk.request.capability, 'search.code')
  assert.equal(searchOk.result.effectiveDecision, 'allow')

  for (const secretPath of ['.env', '.env.local', 'certs/server.pem', '~/.ssh/id_rsa']) {
    const secretEval = evaluateAcpRolePermission({
      role: explorerRole,
      req: {
        toolName: 'metis-search/search_content',
        raw: { toolCall: { rawInput: { query: 'SECRET', path: secretPath } } },
      },
      cwd,
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    })
    assert.equal(
      secretEval.result.effectiveDecision,
      'deny',
      `expected metis-search secret path ${secretPath} to be denied`,
    )
    assert.equal(secretEval.result.source, 'global_baseline')
  }

  // Workspace escape via metis-search path is denied
  const searchEscape = evaluateAcpRolePermission({
    role: explorerRole,
    req: {
      toolName: 'mcp_metis-search_search_files',
      raw: { toolCall: { rawInput: { pattern: '*.ts', path: '../../etc' } } },
    },
    cwd,
    globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
  })
  assert.equal(searchEscape.result.effectiveDecision, 'deny')

  // Role without search.code (user custom image-gen) is denied
  const imageGenRole = USER_IMAGE_GEN_ROLE
  const imageGenSearch = evaluateAcpRolePermission({
    role: imageGenRole,
    req: {
      toolName: 'mcp_metis-search_search_files',
      raw: { toolCall: { rawInput: { pattern: '*.png' } } },
    },
    cwd,
  })
  assert.equal(imageGenSearch.result.effectiveDecision, 'deny')
  assert.equal(
    buildPermissionEvalRequestFromAcp(
      { toolName: 'metis-search/search_files', raw: { toolCall: { rawInput: { pattern: '*' } } } },
      { cwd },
    ).capability,
    'search.code',
  )
})

test('C3: normalizeEvalPathAgainstCwd & permission-policy block symlink workspace escape, expand ~, and reject NUL bytes', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'metis-perm-c3-'))
  const workspaceDir = join(rootDir, 'workspace')
  const outsideDir = join(rootDir, 'outside-secret')
  const fakeHome = join(rootDir, 'fake-home')
  const insideHomeProject = join(fakeHome, 'my-repo')
  const insideHomeSub = join(insideHomeProject, 'sub')
  mkdirSync(workspaceDir, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  mkdirSync(insideHomeSub, { recursive: true })
  symlinkSync(outsideDir, join(workspaceDir, 'escape-link'))
  symlinkSync(join(rootDir, 'dangling-outside-target'), join(workspaceDir, 'dangling-escape'))

  const defaultRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!
  const allowAllTerminalRole: MetisRoleSpec = {
    ...defaultRole,
    id: 'allow-term-ws',
    permissions: {
      ...defaultRole.permissions,
      sandbox: 'workspace-write',
      defaults: {
        ...defaultRole.permissions.defaults,
        'terminal.exec': 'allow',
      },
    },
  }

  try {
    // 1. Symlink inside workspace pointing outside resolves to inWorkspace: false
    const directEscape = normalizeEvalPathAgainstCwd('escape-link', workspaceDir, fakeHome)
    assert.equal(directEscape.inWorkspace, false)

    // Non-existent child through symlink also resolves to inWorkspace: false
    const nestedEscape = normalizeEvalPathAgainstCwd(
      'escape-link/not-yet-created/deep',
      workspaceDir,
      fakeHome,
    )
    assert.equal(nestedEscape.inWorkspace, false)

    // Dangling symlink pointing outside resolves to inWorkspace: false
    const danglingEscape = normalizeEvalPathAgainstCwd('dangling-escape', workspaceDir, fakeHome)
    assert.equal(danglingEscape.inWorkspace, false)

    // metis-terminal/run_command with symlink escape cwd is DENIED under workspace-write sandbox
    const runEscapeEval = evaluateAcpRolePermission({
      role: allowAllTerminalRole,
      req: {
        toolName: 'mcp_metis-terminal_run_command',
        raw: { toolCall: { rawInput: { command: 'ls', cwd: 'escape-link' } } },
      },
      cwd: workspaceDir,
      homeDir: fakeHome,
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    })
    assert.equal(runEscapeEval.request.inWorkspace, false)
    assert.equal(runEscapeEval.result.effectiveDecision, 'deny')

    // 2. Leading ~ / ~/ expansion matches homeDir consistently
    const tildeOutside = normalizeEvalPathAgainstCwd('~', workspaceDir, fakeHome)
    assert.equal(tildeOutside.inWorkspace, false)

    const tildeInside = normalizeEvalPathAgainstCwd('~/my-repo/sub', insideHomeProject, fakeHome)
    assert.equal(tildeInside.inWorkspace, true)
    assert.equal(tildeInside.path, 'sub')

    const tildeCwdBoth = normalizeEvalPathAgainstCwd('~/my-repo/sub', '~/my-repo', fakeHome)
    assert.equal(tildeCwdBoth.inWorkspace, true)
    assert.equal(tildeCwdBoth.path, 'sub')

    // 3. NUL bytes in args.cwd and args.command are denied unconditionally
    assert.equal(normalizeEvalPathAgainstCwd('sub\0evil', workspaceDir, fakeHome).inWorkspace, false)

    const nulCmdEval = evaluateAcpRolePermission({
      role: allowAllTerminalRole,
      req: {
        toolName: 'mcp_metis-terminal_run_command',
        raw: { toolCall: { rawInput: { command: 'echo ok\0rm -rf /' } } },
      },
      cwd: workspaceDir,
      homeDir: fakeHome,
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    })
    assert.equal(nulCmdEval.result.effectiveDecision, 'deny')
    assert.match(nulCmdEval.result.reason ?? '', /NUL/i)

    const nulCwdEval = evaluateAcpRolePermission({
      role: allowAllTerminalRole,
      req: {
        toolName: 'mcp_metis-terminal_run_command',
        raw: { toolCall: { rawInput: { command: 'ls', cwd: 'src\0bad' } } },
      },
      cwd: workspaceDir,
      homeDir: fakeHome,
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    })
    assert.equal(nulCwdEval.result.effectiveDecision, 'deny')
    assert.match(nulCwdEval.result.reason ?? '', /NUL/i)
  } finally {
    safeRemoveTree(rootDir)
  }
})

test('Phase 2C: evaluates metis-agents and metis-config MCP calls with strict baseline and fail-closed unknown targets', () => {
  const defaultRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!
  const plannerRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'planner')!
  const workerRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'worker')!
  const explorerRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'explorer')!
  const reviewerRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'reviewer')!
  const imageGenRole = USER_IMAGE_GEN_ROLE
  const permissiveConfigRole: MetisRoleSpec = {
    ...defaultRole,
    id: 'permissive-config',
    permissions: {
      ...defaultRole.permissions,
      defaults: {
        ...defaultRole.permissions.defaults,
        'metis.config': 'allow',
      },
    },
  }
  const restrictedDelegateRole: MetisRoleSpec = {
    ...defaultRole,
    id: 'restricted-delegate',
    delegation: {
      allow: ['explorer'],
      maxDepth: 1,
    },
  }

  // metis-agents/agent_spawn -> agents.delegate + targetRole
  const spawnDefault = evaluateAcpRolePermission({
    role: defaultRole,
    req: {
      toolName: 'metis-agents/agent_spawn',
      raw: { toolCall: { rawInput: { role: 'image-gen', prompt: 'Draw a logo' } } },
    },
    globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
  })
  assert.equal(spawnDefault.request.capability, 'agents.delegate')
  assert.equal(spawnDefault.request.targetRole, 'image-gen')
  assert.equal(spawnDefault.result.effectiveDecision, 'ask')

  // Restricted delegation.allow denies disallowed targetRole
  const spawnRestrictedDenied = evaluateAcpRolePermission({
    role: restrictedDelegateRole,
    req: {
      toolName: 'mcp_metis-agents_agent_spawn',
      raw: { toolCall: { rawInput: { role: 'image-gen', prompt: 'Draw a logo' } } },
    },
    globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
  })
  assert.equal(spawnRestrictedDenied.result.effectiveDecision, 'deny')

  // metis-agents/agent_send -> agents.message
  const sendDefault = evaluateAcpRolePermission({
    role: defaultRole,
    req: {
      toolName: 'metis-agents/agent_send',
      raw: { toolCall: { rawInput: { child_session_id: 'c1', prompt: 'More', role: 'explorer' } } },
    },
    globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
  })
  assert.equal(sendDefault.request.capability, 'agents.message')
  assert.equal(sendDefault.request.targetRole, 'explorer')
  assert.equal(sendDefault.result.effectiveDecision, 'ask')

  // metis-agents/agent_status & agent_cancel -> allow for default/planner, deny when both capabilities denied
  for (const tool of ['agent_status', 'agent_cancel'] as const) {
    assert.equal(
      evaluateAcpRolePermission({
        role: defaultRole,
        req: { toolName: `metis-agents/${tool}`, raw: {} },
        globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
      }).result.effectiveDecision,
      'allow',
    )
    assert.equal(
      evaluateAcpRolePermission({
        role: explorerRole,
        req: { toolName: `metis-agents/${tool}`, raw: {} },
        globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
      }).result.effectiveDecision,
      'deny',
    )
    assert.equal(
      evaluateAcpRolePermission({
        role: imageGenRole,
        req: { toolName: `metis-agents/${tool}`, raw: {} },
        globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
      }).result.effectiveDecision,
      'deny',
    )
  }

  // metis-config/config_read -> allow for default, deny for planner/explorer/image-gen
  const readDefault = evaluateAcpRolePermission({
    role: defaultRole,
    req: {
      toolName: 'metis-config/config_read',
      raw: { toolCall: { rawInput: { target: 'roles' } } },
    },
    globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
  })
  assert.equal(readDefault.request.capability, 'metis.config')
  assert.equal(readDefault.request.configOp, 'read')
  assert.equal(readDefault.result.effectiveDecision, 'allow')

  for (const nonConfigRole of [plannerRole, workerRole, explorerRole, reviewerRole, imageGenRole]) {
    assert.equal(
      evaluateAcpRolePermission({
        role: nonConfigRole,
        req: {
          toolName: 'metis-config/config_read',
          raw: { toolCall: { rawInput: { target: 'roles' } } },
        },
        globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
      }).result.effectiveDecision,
      'deny',
    )
  }

  // metis-config/config_propose -> Global Baseline enforces ask_strict even when role defaults allow
  for (const [target, expectedOp] of [
    ['role', 'write_role'],
    ['permissions', 'write_permissions'],
    ['env', 'write_env'],
  ] as const) {
    const evalRes = evaluateAcpRolePermission({
      role: permissiveConfigRole,
      req: {
        toolName: 'mcp_metis-config_config_propose',
        raw: { toolCall: { rawInput: { target, action: 'upsert', data: {} } } },
      },
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    })
    assert.equal(evalRes.request.capability, 'metis.config')
    assert.equal(evalRes.request.configOp, expectedOp)
    assert.equal(evalRes.result.effectiveDecision, 'ask_strict')
    assert.equal(evalRes.result.source, 'global_baseline')
  }

  // Unknown or missing config_propose target fails closed to deny
  for (const badInput of [{ action: 'upsert' }, { target: 'secrets', action: 'upsert' }]) {
    const badEval = evaluateAcpRolePermission({
      role: permissiveConfigRole,
      req: {
        toolName: 'metis-config/config_propose',
        raw: { toolCall: { rawInput: badInput } },
      },
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    })
    assert.equal(badEval.result.effectiveDecision, 'deny')
  }

  // C2: default allows all built-in & custom targets; planner/router/overlap enforce allowedSubagents intersection
  for (const allowedTarget of ['worker', 'planner', 'explorer', 'reviewer', 'router', 'image-gen'] as const) {
    const spawnFromDefault = evaluateAcpRolePermission({
      role: defaultRole, // allow: ['*'], no allowedSubagents restriction
      req: {
        toolName: 'metis-agents/agent_spawn',
        raw: { toolCall: { rawInput: { role: allowedTarget, prompt: 'Delegate work' } } },
      },
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    })
    assert.equal(
      spawnFromDefault.result.effectiveDecision,
      'ask',
      `expected default role to permit delegating to "${allowedTarget}"`,
    )
  }

  // Planner allows ['explorer'] only (D2: reviewer is reserved for independent program review)
  assert.equal(
    evaluateAcpRolePermission({
      role: plannerRole,
      req: {
        toolName: 'metis-agents/agent_spawn',
        raw: { toolCall: { rawInput: { role: 'explorer', prompt: 'Inspect codebase' } } },
      },
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    }).result.effectiveDecision,
    'ask',
  )
  for (const deniedByPlanner of ['default', 'worker', 'reviewer', 'router', 'image-gen'] as const) {
    assert.equal(
      evaluateAcpRolePermission({
        role: plannerRole,
        req: {
          toolName: 'metis-agents/agent_spawn',
          raw: { toolCall: { rawInput: { role: deniedByPlanner, prompt: 'Blocked' } } },
        },
        globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
      }).result.effectiveDecision,
      'deny',
    )
  }

  // Planner allows ['explorer', 'reviewer'], denies worker delegation and terminal.exec
  assert.equal(
    evaluateAcpRolePermission({
      role: plannerRole,
      req: {
        toolName: 'metis-agents/agent_spawn',
        raw: { toolCall: { rawInput: { role: 'explorer', prompt: 'Inspect repo' } } },
      },
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    }).result.effectiveDecision,
    'ask',
  )
  assert.equal(
    evaluateAcpRolePermission({
      role: plannerRole,
      req: {
        toolName: 'metis-agents/agent_spawn',
        raw: { toolCall: { rawInput: { role: 'worker', prompt: 'Blocked' } } },
      },
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    }).result.effectiveDecision,
    'deny',
  )
  assert.equal(
    evaluateRolePermissionWithBuiltinSemantics({
      role: explorerRole,
      request: { capability: 'fs.write', path: 'docs/guide.md', inWorkspace: true },
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    }).effectiveDecision,
    'deny',
  )
  assert.equal(
    evaluateRolePermissionWithBuiltinSemantics({
      role: explorerRole,
      request: { capability: 'terminal.exec', command: 'ls' },
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    }).effectiveDecision,
    'deny',
  )

  // Built-in planner is strictly read-only: .metis/plans/spec.md, docs/guide.md, and src/app.ts are all denied
  assert.equal(
    evaluateRolePermissionWithBuiltinSemantics({
      role: plannerRole,
      request: { capability: 'fs.write', path: '.metis/plans/spec.md', inWorkspace: true },
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    }).effectiveDecision,
    'deny',
  )
  assert.equal(
    evaluateRolePermissionWithBuiltinSemantics({
      role: plannerRole,
      request: { capability: 'fs.write', path: 'docs/guide.md', inWorkspace: true },
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    }).effectiveDecision,
    'deny',
  )
  assert.equal(
    evaluateRolePermissionWithBuiltinSemantics({
      role: plannerRole,
      request: { capability: 'fs.write', path: 'src/app.ts', inWorkspace: true },
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    }).effectiveDecision,
    'deny',
  )

  // Reviewer is strictly read-only with no delegation
  assert.equal(
    evaluateRolePermissionWithBuiltinSemantics({
      role: reviewerRole,
      request: { capability: 'fs.read', path: 'src/app.ts', inWorkspace: true },
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    }).effectiveDecision,
    'allow',
  )
  assert.equal(
    evaluateRolePermissionWithBuiltinSemantics({
      role: reviewerRole,
      request: { capability: 'fs.write', path: 'src/app.ts', inWorkspace: true },
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    }).effectiveDecision,
    'deny',
  )
  assert.equal(
    evaluateRolePermissionWithBuiltinSemantics({
      role: reviewerRole,
      request: { capability: 'agents.delegate', targetRole: 'explorer' },
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    }).effectiveDecision,
    'deny',
  )

  const overlapRole: MetisRoleSpec = {
    ...defaultRole,
    id: 'overlap-delegate',
    delegation: {
      allow: ['explorer', 'planner'],
      allowedSubagents: ['explorer', 'image-gen'],
      maxDepth: 1,
    },
  }
  assert.equal(
    evaluateAcpRolePermission({
      role: overlapRole,
      req: {
        toolName: 'metis-agents/agent_spawn',
        raw: { toolCall: { rawInput: { role: 'explorer', prompt: 'Inspect' } } },
      },
      globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
    }).result.effectiveDecision,
    'ask',
  )
  for (const blockedTarget of ['planner', 'image-gen', 'default'] as const) {
    assert.equal(
      evaluateAcpRolePermission({
        role: overlapRole,
        req: {
          toolName: 'metis-agents/agent_spawn',
          raw: { toolCall: { rawInput: { role: blockedTarget, prompt: 'Blocked' } } },
        },
        globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
      }).result.effectiveDecision,
      'deny',
      `expected intersection to deny target "${blockedTarget}"`,
    )
  }

  // C5: Immutable ask_strict floor for metis.config writes even with empty baseline + permissive defaults
  const emptyBaseline = { schemaVersion: 1 as const, rules: [] }
  for (const [target, expectedOp] of [
    ['role', 'write_role'],
    ['permissions', 'write_permissions'],
    ['env', 'write_env'],
  ] as const) {
    const mcpFloorEval = evaluateAcpRolePermission({
      role: permissiveConfigRole,
      req: {
        toolName: 'mcp_metis-config_config_propose',
        raw: { toolCall: { rawInput: { target, action: 'upsert', data: {} } } },
      },
      globalBaseline: emptyBaseline,
    })
    assert.equal(mcpFloorEval.request.configOp, expectedOp)
    assert.equal(mcpFloorEval.result.effectiveDecision, 'ask_strict')

    const directFloorEval = evaluateRolePermissionWithBuiltinSemantics({
      role: permissiveConfigRole,
      request: { capability: 'metis.config', configOp: expectedOp },
      globalBaseline: emptyBaseline,
    })
    assert.equal(directFloorEval.effectiveDecision, 'ask_strict')

    const onAskDenyFloorEval = evaluateRolePermissionWithBuiltinSemantics({
      role: permissiveConfigRole,
      request: { capability: 'metis.config', configOp: expectedOp },
      globalBaseline: emptyBaseline,
      onAskOverride: 'deny',
    })
    assert.equal(onAskDenyFloorEval.effectiveDecision, 'deny')
  }
})

test('AGY hashed built-in MCP aliases authorize only when session-attached and unshadowed', () => {
  const chiefRole: MetisRoleSpec = {
    schemaVersion: 1,
    id: 'chief',
    name: 'Chief',
    description: 'Chief of staff',
    capabilities: [
      'fs.read',
      'search.code',
      'agents.delegate',
      'agents.message',
      'work.read',
      'work.signal',
      'work.mutate',
    ],
    permissions: {
      sandbox: 'read-only',
      onAsk: 'prompt',
      defaults: {
        'fs.read': 'allow',
        'search.code': 'allow',
        'agents.delegate': 'allow',
        'agents.message': 'allow',
        'work.read': 'allow',
        'work.signal': 'allow',
        'work.mutate': 'allow',
      },
      rules: [],
    },
    delegation: { allow: ['explorer', 'planner', 'orchestrator'], maxDepth: 2 },
    prompt: '',
  }

  // Without hashedBuiltinMcpServers allowlist, both hashed forms stay fail-closed denied.
  assert.equal(
    evaluateAcpRolePermission({
      role: chiefRole,
      cwd: '/workspace',
      req: { toolName: 'mcp_metis-agents_f40692af_agent_status', toolKind: 'other' },
    }).result.effectiveDecision,
    'deny',
  )
  assert.equal(
    evaluateAcpRolePermission({
      role: chiefRole,
      cwd: '/workspace',
      req: {
        toolName: 'mcp_metis-search_fe50b861_search_files',
        toolKind: 'other',
        raw: { toolCall: { rawInput: { path: '/workspace', pattern: 'docs/**/*.md' } } },
      },
    }).result.effectiveDecision,
    'deny',
  )
  assert.equal(
    evaluateAcpRolePermission({
      role: chiefRole,
      cwd: '/workspace',
      req: { toolName: 'metis-agents_f40692af/agent_status', toolKind: 'other' },
    }).result.effectiveDecision,
    'deny',
  )

  // With only metis-agents and metis-search authorized, both allow cleanly (incl. slash form).
  const hashedBuiltinMcpServers = ['metis-agents', 'metis-search']
  const agentStatusAllowed = evaluateAcpRolePermission({
    role: chiefRole,
    cwd: '/workspace',
    hashedBuiltinMcpServers,
    req: { toolName: 'mcp_metis-agents_f40692af_agent_status', toolKind: 'other' },
  })
  assert.equal(agentStatusAllowed.request.mcpServer, 'metis-agents')
  assert.equal(agentStatusAllowed.request.mcpTool, 'agent_status')
  assert.equal(agentStatusAllowed.result.effectiveDecision, 'allow')

  const searchFilesAllowed = evaluateAcpRolePermission({
    role: chiefRole,
    cwd: '/workspace',
    hashedBuiltinMcpServers,
    req: {
      toolName: 'mcp_metis-search_fe50b861_search_files',
      toolKind: 'other',
      raw: { toolCall: { rawInput: { path: '/workspace', pattern: 'docs/**/*.md' } } },
    },
  })
  assert.equal(searchFilesAllowed.request.capability, 'search.code')
  assert.equal(searchFilesAllowed.request.mcpServer, 'metis-search')
  assert.equal(searchFilesAllowed.request.mcpTool, 'search_files')
  assert.equal(searchFilesAllowed.result.effectiveDecision, 'allow')

  const slashAllowed = evaluateAcpRolePermission({
    role: chiefRole,
    cwd: '/workspace',
    hashedBuiltinMcpServers,
    req: { toolName: 'metis-agents_f40692af/agent_status', toolKind: 'other' },
  })
  assert.equal(slashAllowed.request.mcpServer, 'metis-agents')
  assert.equal(slashAllowed.request.mcpTool, 'agent_status')
  assert.equal(slashAllowed.result.effectiveDecision, 'allow')

  // Unattached built-in (metis-terminal) stays denied.
  assert.equal(
    evaluateAcpRolePermission({
      role: chiefRole,
      cwd: '/workspace',
      hashedBuiltinMcpServers,
      req: { toolName: 'metis-terminal_9de17c95/task_list', toolKind: 'other' },
    }).result.effectiveDecision,
    'deny',
  )

  // Explicit external MCP server named metis-agents_f40692af shadows alias folding and stays denied.
  assert.equal(
    evaluateAcpRolePermission({
      role: chiefRole,
      cwd: '/workspace',
      knownMcpServers: ['metis-agents_f40692af'],
      hashedBuiltinMcpServers,
      req: { toolName: 'mcp_metis-agents_f40692af_agent_status', toolKind: 'other' },
    }).result.effectiveDecision,
    'deny',
  )
  assert.equal(
    evaluateAcpRolePermission({
      role: chiefRole,
      cwd: '/workspace',
      knownMcpServers: ['metis-agents_f40692af'],
      hashedBuiltinMcpServers,
      req: { toolName: 'metis-agents_f40692af/agent_status', toolKind: 'other' },
    }).result.effectiveDecision,
    'deny',
  )
})

test('work_signal aligns with non-write access in legacy modes while strictly obeying explicit role deny', () => {
  // Legacy mode fallback (role-less ACP): work_signal classifies as mcp_read (allowed in plan/default/auto-edit),
  // whereas work_mutate remains mcp_write (denied in plan, ask in default/auto-edit).
  assert.equal(
    classifyAcpPermissionRequest({
      toolName: 'mcp_metis-work_work_signal',
      toolKind: 'other',
    }),
    'mcp_read',
  )
  assert.equal(decideAcpPermission('plan', 'mcp_read'), 'allow')
  assert.equal(decideAcpPermission('default', 'mcp_read'), 'allow')
  assert.equal(
    classifyAcpPermissionRequest({
      toolName: 'mcp_metis-work_work_mutate',
      toolKind: 'other',
    }),
    'mcp_write',
  )
  assert.equal(decideAcpPermission('plan', 'mcp_write'), 'deny')
  assert.equal(decideAcpPermission('default', 'mcp_write'), 'ask')

  // Role-bound session: custom role with explicit work.signal deny MUST remain strictly denied!
  const noSignalRole: MetisRoleSpec = {
    schemaVersion: 1,
    id: 'custom-read-only',
    name: 'Strict Reader',
    capabilities: ['work.read', 'work.signal'],
    permissions: {
      sandbox: 'read-only',
      onAsk: 'prompt',
      defaults: { 'work.signal': 'deny' },
    },
  }
  const deniedEval = evaluateAcpRolePermission({
    role: noSignalRole,
    cwd: '/workspace',
    req: {
      toolName: 'mcp_metis-work_work_signal',
      toolKind: 'other',
      raw: { toolCall: { rawInput: { op: 'stage_ready', targetStage: 'review' } } },
    },
  })
  assert.equal(deniedEval.request.capability, 'work.signal')
  assert.equal(deniedEval.result.effectiveDecision, 'deny')

  // Role lacking work.signal capability altogether also strictly denies work_signal
  const readOnlyNoCapRole: MetisRoleSpec = {
    schemaVersion: 1,
    id: 'custom-work-read-only',
    name: 'Work Reader Only',
    capabilities: ['work.read'],
    permissions: {
      sandbox: 'read-only',
      onAsk: 'prompt',
    },
  }
  const missingCapEval = evaluateAcpRolePermission({
    role: readOnlyNoCapRole,
    cwd: '/workspace',
    req: {
      toolName: 'mcp_metis-work_work_signal',
      toolKind: 'other',
      raw: { toolCall: { rawInput: { op: 'stage_ready', targetStage: 'review' } } },
    },
  })
  assert.equal(missingCapEval.request.capability, 'work.signal')
  assert.equal(missingCapEval.result.effectiveDecision, 'deny')
})
