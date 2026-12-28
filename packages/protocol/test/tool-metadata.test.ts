import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  BUILTIN_KNOWN_MCP_SERVERS,
  LAZY_MCP_DISPATCHER_NAMES,
  MCP_SYNTHETIC_INPUT_KEYS,
  METIS_AGENTS_MCP_SERVER,
  METIS_CONFIG_MCP_SERVER,
  METIS_MCP_SEMANTIC_KINDS,
  METIS_SEARCH_MCP_SERVER,
  METIS_TERMINAL_MCP_SERVER,
  METIS_TOOL_KINDS,
  METIS_WORK_MCP_SERVER,
  METIS_WORK_TOOL_NAMES,
  RAW_TOOL_KIND_ALIASES,
  SEARCH_TOOL_NAMES,
  SUBAGENT_TOOL_NAMES,
  classifyMcpSemanticKind,
  classifyMcpToolAccess,
  classifyMetisToolKind,
  extractConfigModelAndEffort,
  extractToolBrief,
  extractToolCommand,
  isAnyBuiltinMcpServer,
  isBareMetisWorkToolName,
  isFileModifyingToolName,
  isLazyMcpToolName,
  isMetisAgentsMcpServer,
  isMetisConfigMcpServer,
  isMetisSearchMcpServer,
  isMetisTerminalMcpServer,
  isMetisWorkMcpServer,
  isRedundantToolBrief,
  isSubagentDelegationToolName,
  isSubagentManagementToolName,
  isSubagentToolName,
  mapDshPermissionPreset,
  normalizeSubagentMode,
  parseMcpToolCall,
  parseMetisMcpSemanticKind,
  parseMetisToolViewPayload,
  resolveHashedBuiltinMcpServerAlias,
  stripMcpSyntheticInputKeys,
  type MetisMcpAccessClass,
  type MetisMcpSemanticKind,
  type MetisToolCallEvent,
} from '../dist/runtime.js'

describe('@metis/protocol/runtime SSOT tool metadata & helpers', () => {
  it('classifies unified tool-name sets across DSH, ACP, and AGY vendors', () => {
    assert.equal(classifyMetisToolKind({ name: 'google_web_search' }), 'fetch')
    assert.equal(classifyMetisToolKind({ name: 'read_many_files' }), 'read')
    assert.equal(classifyMetisToolKind({ name: 'fs_read' }), 'read')
    assert.equal(classifyMetisToolKind({ name: 'fs_write' }), 'edit')
    assert.equal(classifyMetisToolKind({ name: 'fs_edit' }), 'edit')
    assert.equal(classifyMetisToolKind({ name: 'multi_edit' }), 'edit')
    assert.equal(classifyMetisToolKind({ name: 'fs_delete' }), 'delete')
    assert.equal(classifyMetisToolKind({ name: 'fs_move' }), 'move')
    assert.equal(classifyMetisToolKind({ name: 'fs_list' }), 'search')
    assert.equal(classifyMetisToolKind({ name: 'fs_glob' }), 'search')
    assert.equal(classifyMetisToolKind({ name: 'shell_exec' }), 'execute')
    assert.equal(classifyMetisToolKind({ name: 'run_terminal_cmd' }), 'execute')
    assert.equal(classifyMetisToolKind({ name: 'dispatch_agent' }), 'subagent')
    assert.equal(classifyMetisToolKind({ name: 'invoke_subagent' }), 'subagent')
    assert.equal(classifyMetisToolKind({ name: 'manage_subagents' }), 'subagent')
    assert.equal(classifyMetisToolKind({ name: 'unknown', rawKind: 'skills' }), 'skill')
    assert.equal(RAW_TOOL_KIND_ALIASES.skills, 'skill')
    assert.equal(
      classifyMetisToolKind({ name: 'custom_tool', delegatedChildSessionId: 'acp-agy-sub-1' }),
      'subagent',
    )
    assert.equal(classifyMetisToolKind({ name: 'mcp__github__list_issues' }), 'mcp')
  })

  it('detects subagent and file-modifying tool names consistently', () => {
    assert.equal(isSubagentToolName('invoke_subagent'), true)
    assert.equal(isSubagentToolName('default_api:invoke_subagent'), true)
    assert.equal(isSubagentToolName('manage_subagents'), true)
    assert.equal(isSubagentToolName('dispatch_agent'), true)
    assert.equal(isSubagentToolName('read_file'), false)

    assert.equal(isFileModifyingToolName('edit_file'), true)
    assert.equal(isFileModifyingToolName('fs_write'), true)
    assert.equal(isFileModifyingToolName('run_command'), true)
    assert.equal(isFileModifyingToolName('custom_tool', 'delete'), true)
    assert.equal(isFileModifyingToolName('read_file', 'read'), false)
    assert.equal(isFileModifyingToolName('grep_search', 'search'), false)
  })

  it('extracts concise tool briefs without echoing raw commands or bare tool names', () => {
    assert.equal(
      extractToolBrief({
        structuredInput: { CommandLine: 'pnpm test', toolSummary: 'Run unit tests' },
        command: 'pnpm test',
        name: 'run_command',
      }),
      'Run unit tests',
    )
    assert.equal(
      extractToolBrief({
        structuredInput: { command: 'git status', description: 'Check working tree status' },
        command: 'git status',
        name: 'bash',
      }),
      'Check working tree status',
    )
    assert.equal(
      extractToolBrief({
        explicitBrief: 'Build protocol package',
        structuredInput: { description: 'Fallback desc' },
        command: 'pnpm build',
        name: 'bash',
      }),
      'Build protocol package',
    )
    // ACP title that differs from raw command is accepted
    assert.equal(
      extractToolBrief({
        title: 'Run contract verification',
        command: 'pnpm run verify:contract',
        name: 'run_command',
      }),
      'Run contract verification',
    )
    // Title identical to command or bare tool name is suppressed
    assert.equal(
      extractToolBrief({
        title: 'pnpm test',
        command: 'pnpm test',
        name: 'run_command',
      }),
      undefined,
    )
    assert.equal(
      extractToolBrief({
        title: 'run_command',
        command: 'pnpm test',
        name: 'run_command',
      }),
      undefined,
    )
    assert.equal(
      extractToolBrief({
        title: 'run_command: pnpm test',
        command: 'pnpm test',
        name: 'run_command',
      }),
      undefined,
    )
  })

  it('extracts execute commands, subagent modes, permission presets, and config model/effort', () => {
    assert.equal(
      extractToolCommand({
        toolKind: 'execute',
        structuredInput: { CommandLine: 'pnpm --filter @metis/protocol test' },
      }),
      'pnpm --filter @metis/protocol test',
    )
    assert.equal(
      extractToolCommand({
        toolKind: 'execute',
        structuredInput: { command: ['git', 'status', '-sb'] },
      }),
      'git status -sb',
    )
    assert.equal(
      extractToolCommand({
        toolKind: 'read',
        structuredInput: { command: 'ignored' },
      }),
      undefined,
    )

    assert.equal(normalizeSubagentMode('ONE-SHOT'), 'one-shot')
    assert.equal(normalizeSubagentMode('continuable'), 'continuable')
    assert.equal(normalizeSubagentMode('external'), 'external')
    assert.equal(normalizeSubagentMode('invalid'), undefined)

    assert.equal(mapDshPermissionPreset('read-only'), 'plan')
    assert.equal(mapDshPermissionPreset('workspace-write'), 'default')
    assert.equal(mapDshPermissionPreset('auto-edit'), 'auto-edit')
    assert.equal(mapDshPermissionPreset('danger-full-access'), 'full-access')
    assert.equal(mapDshPermissionPreset('unknown'), undefined)

    assert.deepEqual(
      extractConfigModelAndEffort([
        { id: 'model', name: 'Model', type: 'select', currentValue: 'claude-sonnet-4' },
        { id: 'thought_level', name: 'Thinking', type: 'select', currentValue: 'high' },
      ]),
      { model: 'claude-sonnet-4', effort: 'high' },
    )
  })

  it('preserves execute viewPayload.brief and MetisToolCallEvent brief & startedAtMs', () => {
    const parsed = parseMetisToolViewPayload({
      kind: 'execute',
      command: 'pnpm test',
      brief: 'Run unit tests',
      exitCode: 0,
    })
    assert.deepEqual(parsed, {
      kind: 'execute',
      command: 'pnpm test',
      brief: 'Run unit tests',
      exitCode: 0,
    })

    const event: MetisToolCallEvent = {
      seq: 1,
      sessionId: 'acp-agy-1',
      protocol: 'acp',
      timestampMs: 2_000,
      kind: 'tool_call',
      callId: 'tc-1',
      name: 'run_command',
      toolKind: 'execute',
      brief: 'Run unit tests',
      startedAtMs: 1_500,
      status: 'done',
      command: 'pnpm test',
      viewPayload: parsed,
    }
    assert.equal(event.brief, 'Run unit tests')
    assert.equal(event.startedAtMs, 1_500)
  })

  it('classifies lazy MCP dispatchers and all MCP tool forms as mcp even with rawKind execute', () => {
    assert.equal(LAZY_MCP_DISPATCHER_NAMES.has('call_mcp_tool'), true)
    assert.equal(LAZY_MCP_DISPATCHER_NAMES.has('mcp_call_tool'), true)
    assert.equal(METIS_TERMINAL_MCP_SERVER, 'metis-terminal')
    assert.equal(METIS_SEARCH_MCP_SERVER, 'metis-search')
    assert.equal(METIS_AGENTS_MCP_SERVER, 'metis-agents')
    assert.equal(METIS_CONFIG_MCP_SERVER, 'metis-config')
    assert.deepEqual(BUILTIN_KNOWN_MCP_SERVERS, [
      'metis-work',
      'metis-terminal',
      'metis-search',
      'metis-agents',
      'metis-config',
      'metis-skills',
    ])
    assert.deepEqual(
      [...MCP_SYNTHETIC_INPUT_KEYS].sort(),
      ['ToolSummary', 'toolSummary', 'tool_summary'],
    )

    assert.equal(isLazyMcpToolName('call_mcp_tool'), true)
    assert.equal(isLazyMcpToolName('default_api:call_mcp_tool'), true)
    assert.equal(isLazyMcpToolName('tools/CALL_MCP_TOOL'), true)
    assert.equal(isLazyMcpToolName('mcp_call_tool'), true)
    assert.equal(isLazyMcpToolName('default_api:mcp_call_tool'), true)
    assert.equal(isLazyMcpToolName('mcp__github__call_mcp_tool'), false)
    assert.equal(isLazyMcpToolName('read_file'), false)
    assert.equal(isLazyMcpToolName(undefined), false)

    // Invariants: all MCP tools classify as 'mcp'
    assert.equal(classifyMetisToolKind({ name: 'mcp__github__list_issues' }), 'mcp')
    assert.equal(classifyMetisToolKind({ name: 'mcp_fs_read_file' }), 'mcp')
    assert.equal(classifyMetisToolKind({ name: 'custom_call', mcpServer: 'docs' }), 'mcp')
    assert.equal(classifyMetisToolKind({ name: 'call_mcp_tool', rawKind: 'execute' }), 'mcp')
    assert.equal(
      classifyMetisToolKind({ name: 'default_api:call_mcp_tool', rawKind: 'execute' }),
      'mcp',
    )
    assert.equal(classifyMetisToolKind({ name: 'mcp_call_tool', rawKind: 'execute' }), 'mcp')
  })

  it('parses lazy call_mcp_tool invocations from object and JSON-string inputs', () => {
    // 1. Plain object rawInput with ServerName/ToolName/Arguments and outer toolSummary
    const objParsed = parseMcpToolCall({
      name: 'default_api:call_mcp_tool',
      rawInput: {
        ServerName: 'metis_work',
        ToolName: 'work_query',
        Arguments: { action: 'list_items', limit: 5 },
        toolSummary: 'List active work items',
      },
    })
    assert.deepEqual(objParsed, {
      isMcp: true,
      isLazyCall: true,
      mcpServer: 'metis-work',
      mcpTool: 'work_query',
      unwrappedInput: { action: 'list_items', limit: 5 },
      toolSummary: 'List active work items',
    })

    // 2. JSON-string rawInput + JSON-string arguments + inner tool_summary fallback
    const jsonParsed = parseMcpToolCall({
      name: 'call_mcp_tool',
      rawInput: JSON.stringify({
        server_name: 'github',
        tool_name: 'list_issues',
        arguments: JSON.stringify({
          owner: 'metis',
          repo: 'core',
          tool_summary: 'List open GitHub issues',
        }),
      }),
    })
    assert.deepEqual(jsonParsed, {
      isMcp: true,
      isLazyCall: true,
      mcpServer: 'github',
      mcpTool: 'list_issues',
      unwrappedInput: { owner: 'metis', repo: 'core' },
      toolSummary: 'List open GitHub issues',
    })

    // 3. mcp_call_tool must be handled as lazy dispatcher (not server='call', tool='tool')
    const altLazy = parseMcpToolCall({
      name: 'mcp_call_tool',
      structuredInput: {
        server: 'docs',
        tool: 'search_docs',
        args: { query: 'protocol' },
        ToolSummary: 'Search docs',
      },
      meta: {
        mcp: {
          annotations: { readOnlyHint: true, idempotentHint: true },
          semanticKind: 'search',
        },
      },
    })
    assert.deepEqual(altLazy, {
      isMcp: true,
      isLazyCall: true,
      mcpServer: 'docs',
      mcpTool: 'search_docs',
      unwrappedInput: { query: 'protocol' },
      toolSummary: 'Search docs',
      annotations: { readOnlyHint: true, idempotentHint: true },
      explicitSemanticKind: 'search',
    })

    // 4. Fallback to explicit/meta when outer fields are absent; malformed JSON does not throw
    const fallbackLazy = parseMcpToolCall({
      name: 'call_mcp_tool',
      rawInput: '{"ServerName":"incomplete',
      explicitServer: 'probe_mcp',
      meta: {
        mcp: { toolName: 'echo' },
        metis: { semanticKind: 'read' },
        annotations: { openWorldHint: false },
      },
    })
    assert.deepEqual(fallbackLazy, {
      isMcp: true,
      isLazyCall: true,
      mcpServer: 'probe_mcp',
      mcpTool: 'echo',
      annotations: { openWorldHint: false },
      explicitSemanticKind: 'read',
    })
  })

  it('disambiguates mcp_<server>_<tool> prefixes using longest known-server match and canonicalizes servers', () => {
    const known = ['probe_mcp', 'metis-work', 'metis']

    // Longest match wins: probe_mcp beats first-'_' split, metis_work beats metis
    assert.deepEqual(
      parseMcpToolCall({ name: 'mcp_probe_mcp_echo', knownMcpServers: known }),
      {
        isMcp: true,
        isLazyCall: false,
        mcpServer: 'probe_mcp',
        mcpTool: 'echo',
      },
    )
    assert.deepEqual(
      parseMcpToolCall({ name: 'mcp_metis_work_work_query', knownMcpServers: known }),
      {
        isMcp: true,
        isLazyCall: false,
        mcpServer: 'metis-work',
        mcpTool: 'work_query',
      },
    )
    assert.deepEqual(
      parseMcpToolCall({ name: 'mcp_metis_status', knownMcpServers: known }),
      {
        isMcp: true,
        isLazyCall: false,
        mcpServer: 'metis',
        mcpTool: 'status',
      },
    )

    // Built-in metis-work canonicalization works even without explicit knownMcpServers
    assert.deepEqual(parseMcpToolCall({ name: 'mcp_metis_work_work_mutate' }), {
      isMcp: true,
      isLazyCall: false,
      mcpServer: 'metis-work',
      mcpTool: 'work_mutate',
    })
    assert.deepEqual(parseMcpToolCall({ name: 'mcp__metis_work__work_recall' }), {
      isMcp: true,
      isLazyCall: false,
      mcpServer: 'metis-work',
      mcpTool: 'work_recall',
    })
    assert.deepEqual(parseMcpToolCall({ name: 'mcp:metis_work:work_query' }), {
      isMcp: true,
      isLazyCall: false,
      mcpServer: 'metis-work',
      mcpTool: 'work_query',
    })
    assert.deepEqual(parseMcpToolCall({ name: 'mcp/metis_work/work_signal' }), {
      isMcp: true,
      isLazyCall: false,
      mcpServer: 'metis-work',
      mcpTool: 'work_signal',
    })

    // Fallback when no known server matches: split at first '_'
    assert.deepEqual(parseMcpToolCall({ name: 'mcp_fs_read_file' }), {
      isMcp: true,
      isLazyCall: false,
      mcpServer: 'fs',
      mcpTool: 'read_file',
    })

    // Vendor-namespaced prefixed tool & non-prefixed tool with explicitServer / meta
    assert.deepEqual(parseMcpToolCall({ name: 'default_api:mcp__github__list_issues' }), {
      isMcp: true,
      isLazyCall: false,
      mcpServer: 'github',
      mcpTool: 'list_issues',
    })
    assert.deepEqual(
      parseMcpToolCall({
        name: 'custom_call',
        explicitServer: 'docs',
        structuredInput: { query: 'mcp', toolSummary: 'Query docs' },
      }),
      {
        isMcp: true,
        isLazyCall: false,
        mcpServer: 'docs',
        mcpTool: 'custom_call',
        toolSummary: 'Query docs',
      },
    )

    // Non-MCP tool returns isMcp: false
    assert.deepEqual(
      parseMcpToolCall({
        name: 'read_file',
        structuredInput: { path: 'README.md' },
      }),
      {
        isMcp: false,
        isLazyCall: false,
      },
    )
  })

  it('classifies MCP semantic kinds and fail-closed access classes accurately', () => {
    // METIS_MCP_SEMANTIC_KINDS matches METIS_TOOL_KINDS minus mcp/other
    assert.deepEqual(
      [...METIS_MCP_SEMANTIC_KINDS],
      METIS_TOOL_KINDS.filter((k) => k !== 'mcp' && k !== 'other'),
    )
    assert.equal(parseMetisMcpSemanticKind('READ'), 'read')
    assert.equal(parseMetisMcpSemanticKind('mcp'), undefined)
    assert.equal(parseMetisMcpSemanticKind('other'), undefined)
    assert.equal(parseMetisMcpSemanticKind('unknown'), undefined)

    // 1. Explicit semantic kind wins
    assert.equal(
      classifyMcpSemanticKind({
        mcpServer: 'metis-work',
        mcpTool: 'work_query',
        explicitSemanticKind: 'search',
      }),
      'search',
    )
    // Invalid explicitSemanticKind ('mcp' / 'other' / garbage) falls through
    assert.equal(
      classifyMcpSemanticKind({
        mcpServer: 'metis-work',
        mcpTool: 'work_query',
        explicitSemanticKind: 'mcp',
      }),
      'read',
    )

    // 2. Metis-owned metis-work mapping
    assert.equal(
      classifyMcpSemanticKind({ mcpServer: 'metis-work', mcpTool: 'work_query' }),
      'read',
    )
    assert.equal(
      classifyMcpSemanticKind({ mcpServer: 'metis_work', mcpTool: 'work_recall' }),
      'search',
    )
    assert.equal(
      classifyMcpSemanticKind({ mcpServer: 'metis-work', mcpTool: 'work_mutate' }),
      'edit',
    )
    assert.equal(
      classifyMcpSemanticKind({
        mcpServer: 'metis-work',
        mcpTool: 'work_signal',
        rawKind: 'execute',
      }),
      undefined,
    )

    // 3. Informative non-execute rawKind is respected; generic transport rawKind: 'execute'
    // is NEVER blindly trusted for either lazy or eager MCP tools unless mcpTool is a
    // canonical execute tool (or explicitSemanticKind was supplied).
    assert.equal(
      classifyMcpSemanticKind({
        mcpServer: 'github',
        mcpTool: 'list_issues',
        rawKind: 'execute',
        isLazyCall: true,
      }),
      undefined,
    )
    assert.equal(
      classifyMcpSemanticKind({
        mcpServer: 'github',
        mcpTool: 'list_issues',
        rawKind: 'search',
        isLazyCall: true,
      }),
      'search',
    )
    assert.equal(
      classifyMcpSemanticKind({
        mcpServer: 'probe_mcp',
        mcpTool: 'echo',
        rawKind: 'execute',
        isLazyCall: false,
      }),
      undefined,
    )
    assert.equal(
      classifyMcpSemanticKind({
        mcpServer: 'github',
        mcpTool: 'create_gist',
        rawKind: 'execute',
        isLazyCall: false,
      }),
      undefined,
    )
    assert.equal(
      classifyMcpSemanticKind({
        mcpServer: 'runner',
        mcpTool: 'custom_exec',
        rawKind: 'execute',
        isLazyCall: false,
      }),
      undefined,
    )
    assert.equal(
      classifyMcpSemanticKind({
        mcpServer: 'metis-term',
        mcpTool: 'run_command',
        rawKind: 'execute',
        isLazyCall: false,
      }),
      'execute',
    )
    assert.equal(
      classifyMcpSemanticKind({
        mcpServer: 'runner',
        mcpTool: 'custom_exec',
        rawKind: 'execute',
        explicitSemanticKind: 'execute',
        isLazyCall: false,
      }),
      'execute',
    )
    assert.equal(
      classifyMcpSemanticKind({
        mcpServer: 'fs',
        mcpTool: 'read_file',
        rawKind: 'execute',
        isLazyCall: false,
      }),
      'read',
    )

    // 4. High-confidence canonical mcpTool matching; arbitrary 3rd-party verbs return undefined
    assert.equal(classifyMcpSemanticKind({ mcpServer: 'fs', mcpTool: 'read_file' }), 'read')
    assert.equal(classifyMcpSemanticKind({ mcpServer: 'fs', mcpTool: 'edit_file' }), 'edit')
    assert.equal(classifyMcpSemanticKind({ mcpServer: 'fs', mcpTool: 'write_file' }), 'edit')
    assert.equal(classifyMcpSemanticKind({ mcpServer: 'fs', mcpTool: 'apply_patch' }), 'edit')
    assert.equal(classifyMcpSemanticKind({ mcpServer: 'fs', mcpTool: 'delete_file' }), 'delete')
    assert.equal(classifyMcpSemanticKind({ mcpServer: 'fs', mcpTool: 'move_file' }), 'move')
    assert.equal(classifyMcpSemanticKind({ mcpServer: 'fs', mcpTool: 'grep' }), 'search')
    assert.equal(classifyMcpSemanticKind({ mcpServer: 'fs', mcpTool: 'glob' }), 'search')
    assert.equal(classifyMcpSemanticKind({ mcpServer: 'fs', mcpTool: 'search_files' }), 'search')
    assert.equal(classifyMcpSemanticKind({ mcpServer: 'sh', mcpTool: 'run_command' }), 'execute')
    assert.equal(classifyMcpSemanticKind({ mcpServer: 'sh', mcpTool: 'bash' }), 'execute')
    assert.equal(classifyMcpSemanticKind({ mcpServer: 'sh', mcpTool: 'exec_command' }), 'execute')
    assert.equal(classifyMcpSemanticKind({ mcpServer: 'web', mcpTool: 'web_search' }), 'fetch')
    assert.equal(classifyMcpSemanticKind({ mcpServer: 'web', mcpTool: 'web_fetch' }), 'fetch')
    assert.equal(classifyMcpSemanticKind({ mcpServer: 't', mcpTool: 'todo_write' }), 'todo')
    assert.equal(classifyMcpSemanticKind({ mcpServer: 't', mcpTool: 'ask_user' }), 'ask_user')
    assert.equal(classifyMcpSemanticKind({ mcpServer: 't', mcpTool: 'load_skill' }), 'skill')

    assert.equal(classifyMcpSemanticKind({ mcpServer: 'github', mcpTool: 'list_issues' }), undefined)
    assert.equal(classifyMcpSemanticKind({ mcpServer: 'slack', mcpTool: 'post_message' }), undefined)
    assert.equal(classifyMcpSemanticKind({ mcpServer: 'db', mcpTool: 'query_db' }), undefined)

    // Fail-closed access classification
    const checks: Array<[Parameters<typeof classifyMcpToolAccess>[0], MetisMcpAccessClass]> = [
      [{ annotations: { destructiveHint: true, readOnlyHint: true } }, 'write'],
      [{ annotations: { destructiveHint: true } }, 'write'],
      [{ annotations: { readOnlyHint: true } }, 'read'],
      [{ mcpServer: 'metis-work', mcpTool: 'work_query' }, 'read'],
      [{ mcpServer: 'metis_work', mcpTool: 'work_recall' }, 'read'],
      [{ mcpServer: 'metis-work', mcpTool: 'work_mutate' }, 'write'],
      [{ mcpServer: 'metis_work', mcpTool: 'work_signal' }, 'read'],
      [{ mcpServer: 'metis-work', mcpTool: 'work_signal' }, 'read'],
      [
        {
          mcpServer: 'metis-work',
          mcpTool: 'work_signal',
          annotations: { destructiveHint: true },
        },
        'write',
      ],
      // Unannotated 3rd-party tools ALWAYS return 'unknown' (fail-closed)
      [{ mcpServer: 'fs', mcpTool: 'read_file' }, 'unknown'],
      [{ mcpServer: 'github', mcpTool: 'list_issues' }, 'unknown'],
      [{ mcpServer: 'github', mcpTool: 'delete_repo' }, 'unknown'],
    ]
    for (const [input, expected] of checks) {
      assert.equal(classifyMcpToolAccess(input), expected)
    }
  })

  it('strips MCP synthetic input keys and avoids false git refreshes for lazy and MCP tools', () => {
    assert.equal(stripMcpSyntheticInputKeys(undefined), undefined)
    const original = {
      path: 'src/index.ts',
      toolSummary: 'Read index',
      ToolSummary: 'Dup',
      tool_summary: 'Snake',
      limit: 10,
    }
    const stripped = stripMcpSyntheticInputKeys(original)
    assert.deepEqual(stripped, { path: 'src/index.ts', limit: 10 })
    assert.equal('toolSummary' in original, true)

    // Prototype-pollution keys parsed from untrusted JSON must be stripped safely
    const untrusted = JSON.parse(
      '{"safe":"ok","__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"toolSummary":"drop"}',
    ) as Record<string, unknown>
    const sanitized = stripMcpSyntheticInputKeys(untrusted)
    assert.deepEqual(sanitized, { safe: 'ok' })
    assert.equal(Object.getPrototypeOf(sanitized), Object.prototype)
    assert.equal(Object.prototype.hasOwnProperty.call(sanitized, '__proto__'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(sanitized, 'constructor'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(sanitized, 'prototype'), false)
    assert.equal((sanitized as Record<string, unknown>).polluted, undefined)
    assert.equal(({} as Record<string, unknown>).polluted, undefined)

    // Lazy call_mcp_tool JSON-string Arguments with prototype keys also strips safely
    const parsedUntrustedLazy = parseMcpToolCall({
      name: 'call_mcp_tool',
      rawInput:
        '{"ServerName":"github","ToolName":"list_issues","Arguments":{"repo":"metis","__proto__":{"polluted":true},"constructor":"x","prototype":"y"}}',
    })
    assert.deepEqual(parsedUntrustedLazy.unwrappedInput, { repo: 'metis' })
    assert.equal(Object.getPrototypeOf(parsedUntrustedLazy.unwrappedInput), Object.prototype)
    assert.equal(({} as Record<string, unknown>).polluted, undefined)

    // Lazy call_mcp_tool without mcpTool/mcpSemanticKind never triggers file-modifying refresh
    assert.equal(isFileModifyingToolName('call_mcp_tool'), false)
    assert.equal(isFileModifyingToolName('call_mcp_tool', 'execute'), false)
    assert.equal(isFileModifyingToolName('default_api:call_mcp_tool', 'mcp'), false)
    assert.equal(isFileModifyingToolName('mcp_call_tool', 'mcp'), false)

    // Lazy/MCP calls with explicit mcpTool or mcpSemanticKind
    assert.equal(isFileModifyingToolName('call_mcp_tool', 'mcp', { mcpTool: 'write_file' }), true)
    assert.equal(isFileModifyingToolName('call_mcp_tool', 'mcp', { mcpTool: 'list_issues' }), false)
    assert.equal(isFileModifyingToolName('call_mcp_tool', 'mcp', { mcpSemanticKind: 'edit' }), true)
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', { mcpSemanticKind: 'delete' }),
      true,
    )
    assert.equal(isFileModifyingToolName('call_mcp_tool', 'mcp', { mcpSemanticKind: 'move' }), true)
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', { mcpSemanticKind: 'execute' }),
      true,
    )
    assert.equal(isFileModifyingToolName('call_mcp_tool', 'mcp', { mcpSemanticKind: 'read' }), false)
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', { mcpSemanticKind: 'search' }),
      false,
    )
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', { mcpSemanticKind: 'fetch' }),
      false,
    )
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', { mcpSemanticKind: 'think' }),
      false,
    )
    assert.equal(isFileModifyingToolName('call_mcp_tool', 'mcp', { mcpSemanticKind: 'todo' }), false)
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', { mcpSemanticKind: 'ask_user' }),
      false,
    )
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', { mcpSemanticKind: 'skill' }),
      false,
    )
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', { mcpSemanticKind: 'subagent' }),
      false,
    )

    // metis-work modifies Work SQLite ledger, NOT git workspace files
    assert.equal(METIS_WORK_MCP_SERVER, 'metis-work')
    assert.deepEqual([...METIS_WORK_TOOL_NAMES], [
      'work_query',
      'work_recall',
      'work_mutate',
      'work_signal',
    ])
    assert.equal(isBareMetisWorkToolName('work_query'), true)
    assert.equal(isBareMetisWorkToolName('work_recall'), true)
    assert.equal(isBareMetisWorkToolName('work_mutate'), true)
    assert.equal(isBareMetisWorkToolName('work_signal'), true)
    assert.equal(isBareMetisWorkToolName(' WORK_QUERY '), true)
    assert.equal(isBareMetisWorkToolName('mcp_evil_work_query'), false)
    assert.equal(isBareMetisWorkToolName('mcp__metis-work__work_query'), false)
    assert.equal(isBareMetisWorkToolName('evil:work_query'), false)
    assert.equal(isBareMetisWorkToolName('evil/work_query'), false)
    assert.equal(isBareMetisWorkToolName('call_mcp_tool'), false)
    assert.equal(isBareMetisWorkToolName('read_file'), false)
    assert.equal(isBareMetisWorkToolName(''), false)
    assert.equal(isBareMetisWorkToolName(undefined), false)

    assert.equal(isFileModifyingToolName('work_mutate'), false)
    assert.equal(isFileModifyingToolName('work_signal'), false)
    assert.equal(isFileModifyingToolName('work_query'), false)
    assert.equal(isFileModifyingToolName('work_recall'), false)
    assert.equal(
      isFileModifyingToolName('work_mutate', 'mcp', {
        mcpServer: 'foreign',
        mcpTool: 'write_file',
      }),
      true,
    )
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', {
        mcpServer: 'metis-work',
        mcpTool: 'work_mutate',
        mcpSemanticKind: 'edit',
      }),
      false,
    )
    assert.equal(
      isFileModifyingToolName('mcp_metis_work_work_signal', 'mcp', {
        mcpServer: 'metis_work',
        mcpTool: 'work_signal',
      }),
      false,
    )

    // MCP server name containing 'exec' does not false-positive when mcpTool is provided
    assert.equal(
      isFileModifyingToolName('mcp__exec_server__list_jobs', 'mcp', { mcpTool: 'list_jobs' }),
      false,
    )
    assert.equal(
      isFileModifyingToolName('mcp__fs__edit_file', 'mcp', { mcpTool: 'edit_file' }),
      true,
    )
  })

  it('strips synthetic toolSummary keys in MCP view payloads and round-trips MetisToolCallEvent.mcpSemanticKind', () => {
    const mcpPayload = parseMetisToolViewPayload({
      kind: 'mcp',
      server: 'metis-work',
      tool: 'work_query',
      args: {
        action: 'list',
        toolSummary: 'List work items',
        ToolSummary: 'Dup summary',
        tool_summary: 'Snake summary',
        constructor: 'bad',
      },
      resultText: '[]',
    })
    assert.deepEqual(mcpPayload, {
      kind: 'mcp',
      server: 'metis-work',
      tool: 'work_query',
      args: { action: 'list' },
      resultText: '[]',
    })

    // When only synthetic keys are present, args collapses to undefined
    const onlySynthetic = parseMetisToolViewPayload({
      kind: 'mcp',
      server: 'docs',
      tool: 'ping',
      args: { toolSummary: 'Ping docs' },
    })
    assert.deepEqual(onlySynthetic, {
      kind: 'mcp',
      server: 'docs',
      tool: 'ping',
    })

    const semanticKind: MetisMcpSemanticKind = 'read'
    const event: MetisToolCallEvent = {
      seq: 2,
      sessionId: 'acp-agy-1',
      protocol: 'acp',
      timestampMs: 3_000,
      kind: 'tool_call',
      callId: 'tc-mcp-1',
      name: 'call_mcp_tool',
      toolKind: 'mcp',
      mcpServer: 'metis-work',
      mcpTool: 'work_query',
      mcpSemanticKind: semanticKind,
      status: 'done',
      viewPayload: mcpPayload,
    }
    const roundTripped = JSON.parse(JSON.stringify(event)) as Record<string, unknown>
    assert.equal(parseMetisMcpSemanticKind(roundTripped.mcpSemanticKind), 'read')
    assert.equal(roundTripped.toolKind, 'mcp')
    assert.equal(roundTripped.mcpServer, 'metis-work')
    assert.equal(roundTripped.mcpTool, 'work_query')
  })

  it('classifies metis-terminal and metis-search MCP servers, tools, access classes, and file-modification rules', () => {
    // Helper matching (case-insensitive, hyphen & underscore variants)
    assert.equal(isMetisTerminalMcpServer('metis-terminal'), true)
    assert.equal(isMetisTerminalMcpServer('metis_terminal'), true)
    assert.equal(isMetisTerminalMcpServer('METIS-TERMINAL'), true)
    assert.equal(isMetisTerminalMcpServer('  Metis_Terminal  '), true)
    assert.equal(isMetisTerminalMcpServer('metis-terminal-extra'), false)
    assert.equal(isMetisTerminalMcpServer('metis-work'), false)
    assert.equal(isMetisTerminalMcpServer(''), false)
    assert.equal(isMetisTerminalMcpServer(undefined), false)

    assert.equal(isMetisSearchMcpServer('metis-search'), true)
    assert.equal(isMetisSearchMcpServer('metis_search'), true)
    assert.equal(isMetisSearchMcpServer('METIS_SEARCH'), true)
    assert.equal(isMetisSearchMcpServer('  Metis-Search  '), true)
    assert.equal(isMetisSearchMcpServer('metis-search-v2'), false)
    assert.equal(isMetisSearchMcpServer('metis-work'), false)
    assert.equal(isMetisSearchMcpServer(''), false)
    assert.equal(isMetisSearchMcpServer(undefined), false)

    // search_content is in canonical SEARCH_TOOL_NAMES
    assert.equal(SEARCH_TOOL_NAMES.has('search_content'), true)
    assert.equal(classifyMetisToolKind({ name: 'search_content' }), 'search')
    assert.equal(
      classifyMcpSemanticKind({ mcpServer: 'third-party-search', mcpTool: 'search_content' }),
      'search',
    )

    // Built-in prefix disambiguation & canonicalization without explicit knownMcpServers
    assert.deepEqual(parseMcpToolCall({ name: 'mcp_metis_terminal_task_list' }), {
      isMcp: true,
      isLazyCall: false,
      mcpServer: 'metis-terminal',
      mcpTool: 'task_list',
    })
    assert.deepEqual(parseMcpToolCall({ name: 'mcp__metis_terminal__run_command' }), {
      isMcp: true,
      isLazyCall: false,
      mcpServer: 'metis-terminal',
      mcpTool: 'run_command',
    })
    assert.deepEqual(parseMcpToolCall({ name: 'mcp_metis_search_search_content' }), {
      isMcp: true,
      isLazyCall: false,
      mcpServer: 'metis-search',
      mcpTool: 'search_content',
    })
    assert.deepEqual(
      parseMcpToolCall({
        name: 'call_mcp_tool',
        rawInput: {
          ServerName: 'metis_terminal',
          ToolName: 'task_list',
          Arguments: { status: 'running' },
        },
      }),
      {
        isMcp: true,
        isLazyCall: true,
        mcpServer: 'metis-terminal',
        mcpTool: 'task_list',
        unwrappedInput: { status: 'running' },
      },
    )

    // metis-terminal semantic kinds: all 4 tools classify as 'execute', NEVER 'todo'!
    for (const server of ['metis-terminal', 'metis_terminal', 'METIS-TERMINAL']) {
      for (const tool of ['run_command', 'task_output', 'task_list', 'task_control']) {
        const semanticKind = classifyMcpSemanticKind({ mcpServer: server, mcpTool: tool })
        assert.equal(
          semanticKind,
          'execute',
          `Expected ${server}.${tool} to classify as execute, got ${String(semanticKind)}`,
        )
        assert.notEqual(semanticKind, 'todo')
      }
    }
    // Even if rawKind is 'todo' or 'other', metis-terminal task_list still classifies as 'execute'
    assert.equal(
      classifyMcpSemanticKind({
        mcpServer: 'metis-terminal',
        mcpTool: 'task_list',
        rawKind: 'todo',
      }),
      'execute',
    )
    // Generic third-party task_list STILL classifies as 'todo' (no regression!)
    assert.equal(
      classifyMcpSemanticKind({ mcpServer: 'third-party-tasks', mcpTool: 'task_list' }),
      'todo',
    )
    assert.equal(classifyMcpSemanticKind({ mcpTool: 'task_list' }), 'todo')
    assert.equal(classifyMetisToolKind({ name: 'task_list' }), 'todo')

    // metis-search semantic kinds
    for (const server of ['metis-search', 'metis_search', 'METIS-SEARCH']) {
      assert.equal(
        classifyMcpSemanticKind({ mcpServer: server, mcpTool: 'search_files' }),
        'search',
      )
      assert.equal(
        classifyMcpSemanticKind({
          mcpServer: server,
          mcpTool: 'search_content',
          rawKind: 'execute',
        }),
        'search',
      )
    }

    // Fail-closed access classification for metis-terminal and metis-search
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'metis-terminal', mcpTool: 'run_command' }),
      'write',
    )
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'metis_terminal', mcpTool: 'task_control' }),
      'write',
    )
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'metis-terminal', mcpTool: 'task_output' }),
      'read',
    )
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'metis_terminal', mcpTool: 'task_list' }),
      'read',
    )
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'metis-terminal', mcpTool: 'unknown_tool' }),
      'unknown',
    )
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'metis-search', mcpTool: 'search_files' }),
      'read',
    )
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'metis_search', mcpTool: 'search_content' }),
      'read',
    )
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'metis-search', mcpTool: 'unknown_tool' }),
      'unknown',
    )
    // Unannotated third-party tools still fail closed to 'unknown'
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'third-party', mcpTool: 'search_content' }),
      'unknown',
    )
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'third-party', mcpTool: 'task_list' }),
      'unknown',
    )

    // File-modification consistency: read-only metis-terminal/metis-search tools do not trigger false git refreshes
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', {
        mcpServer: 'metis-terminal',
        mcpTool: 'run_command',
        mcpSemanticKind: 'execute',
      }),
      true,
    )
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', {
        mcpServer: 'metis-terminal',
        mcpTool: 'task_control',
        mcpSemanticKind: 'execute',
      }),
      true,
    )
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', {
        mcpServer: 'metis-terminal',
        mcpTool: 'task_control',
      }),
      true,
    )
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', {
        mcpServer: 'metis-terminal',
        mcpTool: 'task_output',
        mcpSemanticKind: 'execute',
      }),
      false,
    )
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', {
        mcpServer: 'metis_terminal',
        mcpTool: 'task_list',
        mcpSemanticKind: 'execute',
      }),
      false,
    )
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', {
        mcpServer: 'metis-search',
        mcpTool: 'search_files',
        mcpSemanticKind: 'search',
      }),
      false,
    )
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', {
        mcpServer: 'metis_search',
        mcpTool: 'search_content',
      }),
      false,
    )
  })

  it('classifies metis-agents and metis-config MCP servers, subagent tools, access classes, and file-modification rules', () => {
    // Helper matching (case-insensitive, hyphen & underscore variants)
    assert.equal(isMetisAgentsMcpServer('metis-agents'), true)
    assert.equal(isMetisAgentsMcpServer('metis_agents'), true)
    assert.equal(isMetisAgentsMcpServer('METIS-AGENTS'), true)
    assert.equal(isMetisAgentsMcpServer('  Metis_Agents  '), true)
    assert.equal(isMetisAgentsMcpServer('metis-agents-v2'), false)
    assert.equal(isMetisAgentsMcpServer('metis-work'), false)
    assert.equal(isMetisAgentsMcpServer(''), false)
    assert.equal(isMetisAgentsMcpServer(undefined), false)

    assert.equal(isMetisConfigMcpServer('metis-config'), true)
    assert.equal(isMetisConfigMcpServer('metis_config'), true)
    assert.equal(isMetisConfigMcpServer('METIS_CONFIG'), true)
    assert.equal(isMetisConfigMcpServer('  Metis-Config  '), true)
    assert.equal(isMetisConfigMcpServer('metis-config-extra'), false)
    assert.equal(isMetisConfigMcpServer('metis-work'), false)
    assert.equal(isMetisConfigMcpServer(''), false)
    assert.equal(isMetisConfigMcpServer(undefined), false)

    // SUBAGENT_TOOL_NAMES includes metis-agents tools; bare names classify as 'subagent' while MCP forms remain 'mcp'
    for (const tool of ['agent_spawn', 'agent_send', 'agent_status', 'agent_cancel']) {
      assert.equal(SUBAGENT_TOOL_NAMES.has(tool), true)
      assert.equal(isSubagentToolName(tool), true)
      assert.equal(isSubagentToolName(`default_api:${tool}`), true)
      assert.equal(classifyMetisToolKind({ name: tool }), 'subagent')
      assert.equal(classifyMetisToolKind({ name: `mcp__metis_agents__${tool}` }), 'mcp')
    }

    // Built-in prefix disambiguation & canonicalization without explicit knownMcpServers
    assert.deepEqual(parseMcpToolCall({ name: 'mcp_metis_agents_agent_spawn' }), {
      isMcp: true,
      isLazyCall: false,
      mcpServer: 'metis-agents',
      mcpTool: 'agent_spawn',
    })
    assert.deepEqual(parseMcpToolCall({ name: 'mcp__metis_agents__agent_status' }), {
      isMcp: true,
      isLazyCall: false,
      mcpServer: 'metis-agents',
      mcpTool: 'agent_status',
    })
    assert.deepEqual(parseMcpToolCall({ name: 'mcp_metis_config_config_read' }), {
      isMcp: true,
      isLazyCall: false,
      mcpServer: 'metis-config',
      mcpTool: 'config_read',
    })
    assert.deepEqual(parseMcpToolCall({ name: 'mcp__metis_config__config_propose' }), {
      isMcp: true,
      isLazyCall: false,
      mcpServer: 'metis-config',
      mcpTool: 'config_propose',
    })
    assert.deepEqual(
      parseMcpToolCall({
        name: 'call_mcp_tool',
        rawInput: {
          ServerName: 'metis_agents',
          ToolName: 'agent_spawn',
          Arguments: { roleId: 'reviewer' },
        },
      }),
      {
        isMcp: true,
        isLazyCall: true,
        mcpServer: 'metis-agents',
        mcpTool: 'agent_spawn',
        unwrappedInput: { roleId: 'reviewer' },
      },
    )
    assert.deepEqual(
      parseMcpToolCall({
        name: 'call_mcp_tool',
        rawInput: {
          ServerName: 'metis_config',
          ToolName: 'config_propose',
          Arguments: { target: 'env' },
        },
      }),
      {
        isMcp: true,
        isLazyCall: true,
        mcpServer: 'metis-config',
        mcpTool: 'config_propose',
        unwrappedInput: { target: 'env' },
      },
    )

    // metis-agents semantic kinds: all 4 tools classify as 'subagent' even with generic transport rawKind
    for (const server of ['metis-agents', 'metis_agents', 'METIS-AGENTS']) {
      for (const tool of ['agent_spawn', 'agent_send', 'agent_status', 'agent_cancel']) {
        assert.equal(
          classifyMcpSemanticKind({ mcpServer: server, mcpTool: tool, rawKind: 'execute' }),
          'subagent',
        )
      }
      assert.equal(
        classifyMcpSemanticKind({ mcpServer: server, mcpTool: 'unknown_agent_op' }),
        undefined,
      )
    }

    // metis-config semantic kinds: config_read -> 'read', config_propose -> 'edit'
    for (const server of ['metis-config', 'metis_config', 'METIS-CONFIG']) {
      assert.equal(
        classifyMcpSemanticKind({ mcpServer: server, mcpTool: 'config_read', rawKind: 'execute' }),
        'read',
      )
      assert.equal(
        classifyMcpSemanticKind({
          mcpServer: server,
          mcpTool: 'config_propose',
          rawKind: 'execute',
        }),
        'edit',
      )
      assert.equal(
        classifyMcpSemanticKind({ mcpServer: server, mcpTool: 'unknown_config_op' }),
        undefined,
      )
    }

    // Fail-closed access classification for metis-agents and metis-config
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'metis-agents', mcpTool: 'agent_status' }),
      'read',
    )
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'metis_agents', mcpTool: 'agent_spawn' }),
      'write',
    )
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'metis-agents', mcpTool: 'agent_send' }),
      'write',
    )
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'metis-agents', mcpTool: 'agent_cancel' }),
      'write',
    )
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'metis-agents', mcpTool: 'unknown_tool' }),
      'unknown',
    )

    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'metis-config', mcpTool: 'config_read' }),
      'read',
    )
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'metis_config', mcpTool: 'config_propose' }),
      'write',
    )
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'metis-config', mcpTool: 'unknown_tool' }),
      'unknown',
    )

    // Unannotated third-party tools with matching names still fail closed to 'unknown'
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'third-party', mcpTool: 'agent_status' }),
      'unknown',
    )
    assert.equal(
      classifyMcpToolAccess({ mcpServer: 'third-party', mcpTool: 'config_read' }),
      'unknown',
    )

    // File-modification rules: config_propose -> true; config_read & agent_status -> false
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', {
        mcpServer: 'metis-config',
        mcpTool: 'config_propose',
      }),
      true,
    )
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', {
        mcpServer: 'metis_config',
        mcpTool: 'config_propose',
        mcpSemanticKind: 'edit',
      }),
      true,
    )
    assert.equal(isFileModifyingToolName('metis-config/config_propose'), true)
    assert.equal(isFileModifyingToolName('mcp__metis-config__config_propose'), true)
    assert.equal(isFileModifyingToolName('mcp_metis_config_config_propose'), true)

    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', {
        mcpServer: 'metis-config',
        mcpTool: 'config_read',
      }),
      false,
    )
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', {
        mcpServer: 'metis_config',
        mcpTool: 'config_read',
        mcpSemanticKind: 'edit',
      }),
      false,
    )
    assert.equal(isFileModifyingToolName('metis-config/config_read', 'edit'), false)
    assert.equal(isFileModifyingToolName('mcp__metis-config__config_read', 'edit'), false)

    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', {
        mcpServer: 'metis-agents',
        mcpTool: 'agent_status',
      }),
      false,
    )
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', {
        mcpServer: 'metis_agents',
        mcpTool: 'agent_status',
        mcpSemanticKind: 'execute',
      }),
      false,
    )
    assert.equal(isFileModifyingToolName('metis-agents/agent_status', 'execute'), false)
    assert.equal(isFileModifyingToolName('mcp__metis-agents__agent_status', 'execute'), false)
    assert.equal(
      isFileModifyingToolName('call_mcp_tool', 'mcp', {
        mcpServer: 'metis-agents',
        mcpTool: 'agent_spawn',
        mcpSemanticKind: 'subagent',
      }),
      false,
    )
  })

  it('normalizes AGY hashed built-in MCP server aliases only when explicitly authorized and unshadowed', () => {
    // Default (no opt-in allowlist): hashed suffixes are NOT folded into built-ins.
    assert.deepEqual(
      parseMcpToolCall({ name: 'mcp_metis-agents_f40692af_agent_status' }),
      {
        isMcp: true,
        isLazyCall: false,
        mcpServer: 'metis-agents',
        mcpTool: 'f40692af_agent_status',
      },
    )
    assert.deepEqual(
      parseMcpToolCall({ explicitServer: 'metis-agents_f40692af', explicitTool: 'agent_status' }),
      {
        isMcp: true,
        isLazyCall: false,
        mcpServer: 'metis-agents_f40692af',
        mcpTool: 'agent_status',
      },
    )
    assert.equal(
      resolveHashedBuiltinMcpServerAlias('metis-agents_f40692af'),
      undefined,
    )

    // Authorized allowlist: all transport shapes fold cleanly back to canonical built-in names.
    const hashedBuiltinMcpServers = ['metis-agents', 'metis-search', 'metis-terminal']
    assert.deepEqual(
      parseMcpToolCall({
        name: 'mcp_metis-agents_f40692af_agent_status',
        hashedBuiltinMcpServers,
      }),
      {
        isMcp: true,
        isLazyCall: false,
        mcpServer: 'metis-agents',
        mcpTool: 'agent_status',
      },
    )
    assert.deepEqual(
      parseMcpToolCall({
        name: 'mcp_metis-search_fe50b861_search_files',
        hashedBuiltinMcpServers,
      }),
      {
        isMcp: true,
        isLazyCall: false,
        mcpServer: 'metis-search',
        mcpTool: 'search_files',
      },
    )
    assert.deepEqual(
      parseMcpToolCall({
        name: 'mcp__metis-terminal_9de17c95__run_command',
        hashedBuiltinMcpServers,
      }),
      {
        isMcp: true,
        isLazyCall: false,
        mcpServer: 'metis-terminal',
        mcpTool: 'run_command',
      },
    )
    assert.deepEqual(
      parseMcpToolCall({
        name: 'mcp:metis-agents_f40692af:agent_spawn',
        hashedBuiltinMcpServers,
      }),
      {
        isMcp: true,
        isLazyCall: false,
        mcpServer: 'metis-agents',
        mcpTool: 'agent_spawn',
      },
    )
    assert.deepEqual(
      parseMcpToolCall({
        name: 'mcp/metis_search_fc22e342/search_content',
        hashedBuiltinMcpServers,
      }),
      {
        isMcp: true,
        isLazyCall: false,
        mcpServer: 'metis-search',
        mcpTool: 'search_content',
      },
    )
    assert.deepEqual(
      parseMcpToolCall({
        name: 'call_mcp_tool',
        rawInput: {
          ServerName: 'metis-agents_f40692af',
          ToolName: 'agent_status',
          Arguments: { include_completed: true },
        },
        hashedBuiltinMcpServers,
      }),
      {
        isMcp: true,
        isLazyCall: true,
        mcpServer: 'metis-agents',
        mcpTool: 'agent_status',
        unwrappedInput: { include_completed: true },
      },
    )
    assert.deepEqual(
      parseMcpToolCall({
        name: 'mcp_metis-agents_f40692af_agent_status',
        explicitServer: 'metis-agents_f40692af',
        explicitTool: 'agent_status',
        hashedBuiltinMcpServers,
      }),
      {
        isMcp: true,
        isLazyCall: false,
        mcpServer: 'metis-agents',
        mcpTool: 'agent_status',
      },
    )
    assert.deepEqual(
      parseMcpToolCall({
        name: 'mcp_metis-agents_f40692af_agent_status',
        meta: { mcp: { server: 'metis-agents_f40692af', tool: 'agent_status' } },
        hashedBuiltinMcpServers,
      }),
      {
        isMcp: true,
        isLazyCall: false,
        mcpServer: 'metis-agents',
        mcpTool: 'agent_status',
      },
    )

    // Unlisted built-in servers remain un-folded.
    assert.equal(
      resolveHashedBuiltinMcpServerAlias('metis-config_15ad1173', {
        hashedBuiltinMcpServers,
      }),
      undefined,
    )
    assert.deepEqual(
      parseMcpToolCall({
        name: 'mcp_metis-config_15ad1173_config_read',
        hashedBuiltinMcpServers,
      }),
      {
        isMcp: true,
        isLazyCall: false,
        mcpServer: 'metis-config',
        mcpTool: '15ad1173_config_read',
      },
    )

    // Explicitly configured external server in knownMcpServers always wins over alias folding.
    assert.equal(
      resolveHashedBuiltinMcpServerAlias('metis-agents_deadbeef', {
        knownMcpServers: ['metis-agents_deadbeef'],
        hashedBuiltinMcpServers,
      }),
      undefined,
    )
    assert.deepEqual(
      parseMcpToolCall({
        name: 'mcp_metis-agents_deadbeef_agent_status',
        knownMcpServers: ['metis-agents_deadbeef'],
        hashedBuiltinMcpServers,
      }),
      {
        isMcp: true,
        isLazyCall: false,
        mcpServer: 'metis-agents_deadbeef',
        mcpTool: 'agent_status',
      },
    )

    // Non-8-lowercase-hex suffixes must never fold.
    for (const invalid of [
      'metis-agents_v2',
      'metis-agents_1234',
      'metis-agents_123456789',
      'metis-agents_nothex00',
      'metis-agents_F40692AF',
    ]) {
      assert.equal(
        resolveHashedBuiltinMcpServerAlias(invalid, { hashedBuiltinMcpServers }),
        undefined,
        `expected ${invalid} not to fold`,
      )
    }
  })

  it('distinguishes subagent delegation tools from management tools across bare, prefixed, and AGY hashed names', () => {
    const delegationNames = [
      'agent_spawn',
      'agent_send',
      'default_api:agent_spawn',
      'default_api:agent_send',
      'mcp_metis-agents_agent_spawn',
      'mcp_metis-agents_agent_send',
      'mcp__metis_agents__agent_spawn',
      'mcp__metis_agents__agent_send',
      'mcp_metis-agents_f40692af_agent_spawn',
      'mcp_metis-agents_f40692af_agent_send',
      'metis-agents/agent_spawn',
      'metis-agents/agent_send',
      'spawn_subagent',
      'Agent',
    ]
    for (const name of delegationNames) {
      assert.equal(isSubagentToolName(name), true, `expected isSubagentToolName(${name})`)
      assert.equal(
        isSubagentDelegationToolName(name),
        true,
        `expected isSubagentDelegationToolName(${name})`,
      )
      assert.equal(
        isSubagentManagementToolName(name),
        false,
        `expected !isSubagentManagementToolName(${name})`,
      )
    }

    const managementNames = [
      'agent_status',
      'agent_cancel',
      'manage_subagents',
      'list_subagents',
      'default_api:agent_status',
      'default_api:agent_cancel',
      'mcp_metis-agents_agent_status',
      'mcp_metis-agents_agent_cancel',
      'mcp__metis_agents__agent_status',
      'mcp__metis_agents__agent_cancel',
      'mcp_metis-agents_f40692af_agent_status',
      'mcp_metis-agents_f40692af_agent_cancel',
      'metis-agents/agent_status',
      'metis-agents/agent_cancel',
    ]
    for (const name of managementNames) {
      assert.equal(
        isSubagentManagementToolName(name),
        true,
        `expected isSubagentManagementToolName(${name})`,
      )
      assert.equal(
        isSubagentDelegationToolName(name),
        false,
        `expected !isSubagentDelegationToolName(${name})`,
      )
    }

    // Prefixed metis-agents MCP forms keep toolKind='mcp' unless isSubagent/delegatedChildSessionId is set
    assert.equal(classifyMetisToolKind({ name: 'mcp_metis-agents_agent_spawn' }), 'mcp')
    assert.equal(
      classifyMetisToolKind({ name: 'mcp_metis-agents_agent_spawn', isSubagent: true }),
      'subagent',
    )
    assert.equal(
      classifyMetisToolKind({
        name: 'mcp_metis-agents_agent_spawn',
        delegatedChildSessionId: 'acp-agy-child-1',
      }),
      'subagent',
    )
  })

  it('recognizes all 5 built-in Metis MCP servers and filters redundant AGY/ACP MCP wrapper briefs', () => {
    for (const srv of [
      'metis-work',
      'metis_work',
      'metis-terminal',
      'metis-search',
      'metis-agents',
      'metis-config',
    ]) {
      assert.equal(isAnyBuiltinMcpServer(srv), true, `expected built-in server: ${srv}`)
    }
    assert.equal(isMetisWorkMcpServer('metis-work'), true)
    assert.equal(isAnyBuiltinMcpServer('github'), false)
    assert.equal(isAnyBuiltinMcpServer('metis-config_deadbeef'), false)

    // Redundant AGY / ACP MCP titles are rejected while meaningful human briefs pass
    const opts = {
      name: 'mcp_metis-config_f40692af_config_read',
      mcpServer: 'metis-config',
      mcpTool: 'config_read',
    }
    for (const redundant of [
      'Run mcp_metis-config_f40692af_config_read',
      'Running mcp_metis-config_config_read',
      'Call metis-config / config_read',
      'metis-config / config_read',
      'metis-config/config_read',
      'metis-config:config_read',
      'config_read',
      'mcp_metis-config_config_read',
    ]) {
      assert.equal(isRedundantToolBrief(redundant, opts), true, `expected redundant: ${redundant}`)
      assert.equal(
        extractToolBrief({ ...opts, explicitBrief: redundant, summary: redundant }),
        undefined,
        `expected extractToolBrief to drop redundant: ${redundant}`,
      )
    }

    assert.equal(
      extractToolBrief({
        ...opts,
        explicitBrief: 'Run mcp_metis-config_f40692af_config_read',
        structuredInput: { target: 'roles', summary: '读取内置角色配置' },
      }),
      '读取内置角色配置',
    )
    assert.equal(
      extractToolBrief({
        name: 'mcp_metis-agents_agent_spawn',
        mcpServer: 'metis-agents',
        mcpTool: 'agent_spawn',
        structuredInput: { role: 'explorer', title: '核验节点列表' },
      }),
      '核验节点列表',
    )

    // Regression (Minor #5): genuine sentence mentioning an mcp_* token is NOT falsely dropped
    assert.equal(
      isRedundantToolBrief('Run mcp_github_create_issue to file bug #42', {
        name: 'mcp_github_create_issue',
        mcpServer: 'github',
        mcpTool: 'create_issue',
      }),
      false,
    )
  })
})
