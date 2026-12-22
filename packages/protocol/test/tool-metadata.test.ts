import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  RAW_TOOL_KIND_ALIASES,
  classifyMetisToolKind,
  extractConfigModelAndEffort,
  extractToolBrief,
  extractToolCommand,
  isFileModifyingToolName,
  isSubagentToolName,
  mapDshPermissionPreset,
  normalizeSubagentMode,
  parseMetisToolViewPayload,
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
})
