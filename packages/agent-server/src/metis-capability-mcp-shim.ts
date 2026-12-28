import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  WORK_MCP_ROLES,
  getWorkMcpToolDefinitions,
  measureWorkMcpToolsBytes,
  type WorkMcpRole,
  type WorkToolPolicyInput,
  type WorkToolPolicySpec,
} from '@metis/work-core'
import { parseWorkToolPolicyEnv } from './work-tool-policy.ts'

export type CapabilityMcpServerKind =
  | 'metis-terminal'
  | 'metis-search'
  | 'metis-agents'
  | 'metis-config'
  | 'metis-work'
  | 'metis-skills'

export const CAPABILITY_MCP_PROTOCOL_VERSION = '2024-11-05'
export const MAX_TERMINAL_TOOLS_SCHEMA_BYTES = 2_200
export const MAX_SEARCH_TOOLS_SCHEMA_BYTES = 1_400
export const MAX_AGENTS_TOOLS_SCHEMA_BYTES = 2_000
export const MAX_CONFIG_TOOLS_SCHEMA_BYTES = 1_250
export const MAX_WORK_TOOLS_SCHEMA_BYTES = 2_560
export const MAX_SKILLS_TOOLS_SCHEMA_BYTES = 1_050
export const MAX_SKILLS_LOAD_ONLY_SCHEMA_BYTES = 550
export const MAX_CAPABILITY_TOOL_OUTPUT_BYTES = 9_200
export const DEFAULT_MAX_SHIM_LINE_BYTES = 1024 * 1024

export interface CapabilityMcpToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: {
    readonly type: 'object'
    readonly properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>
    readonly required?: readonly string[]
    readonly additionalProperties?: boolean
  }
  readonly annotations?: Readonly<{
    readonly readOnlyHint?: boolean
    readonly destructiveHint?: boolean
    readonly idempotentHint?: boolean
    readonly openWorldHint?: boolean
  }>
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0'
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: {
    readonly code: number
    readonly message: string
    readonly data?: unknown
  }
}

export interface CapabilityMcpShimDispatcherOptions {
  readonly server: CapabilityMcpServerKind
  readonly baseUrl: string
  readonly token: string
  readonly workRole?: WorkMcpRole
  readonly workPolicy?: WorkToolPolicySpec
  readonly skillsEnableRun?: boolean
  readonly maxOutputBytes?: number
  readonly fetchImpl?: typeof fetch
}

export interface ServeCapabilityMcpStdioOptions {
  readonly dispatcher: CapabilityMcpShimDispatcher
  readonly input?: NodeJS.ReadableStream
  readonly output?: NodeJS.WritableStream
  readonly maxLineBytes?: number
  readonly maxConcurrent?: number
  readonly signal?: AbortSignal
}

export interface CapabilityMcpShimCliDeps {
  readonly env?: NodeJS.ProcessEnv
  readonly input?: NodeJS.ReadableStream
  readonly output?: NodeJS.WritableStream
  readonly stderr?: (line: string) => void
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
  readonly registerProcessSignals?: boolean
}

export interface CapabilityMcpShimDispatcher {
  handleMessage(message: unknown): Promise<JsonRpcResponse | null>
  handleRawLine(line: string): Promise<JsonRpcResponse | null>
}

// Compact, RE2-safe JSON schemas sized strictly within AGY 1.6.2 prompt budgets.
const TERMINAL_MCP_TOOLS: readonly CapabilityMcpToolDefinition[] = [
  {
    name: 'run_command',
    description: 'Run a shell command in the workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command.' },
        cwd: { type: 'string', description: 'Working directory.' },
        timeout_ms: { type: 'integer', description: 'Hard timeout ms.' },
        wait_ms: { type: 'integer', description: 'Sync wait ms.' },
        background: { type: 'boolean', description: 'Run in background.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: 'task_output',
    description: 'Read output and status of a terminal task.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID.' },
        offset: { type: 'integer', description: 'Byte offset.' },
        limit_bytes: { type: 'integer', description: 'Max bytes.' },
        wait_ms: { type: 'integer', description: 'Wait ms.' },
        tail: { type: 'boolean', description: 'Read from tail.' },
      },
      required: ['task_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'task_list',
    description: 'List terminal tasks in this session.',
    inputSchema: {
      type: 'object',
      properties: {
        include_completed: { type: 'boolean', description: 'Include finished.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'task_control',
    description: 'Kill or send stdin to a running task.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID.' },
        action: { type: 'string', enum: ['kill', 'send_input'], description: 'Action.' },
        input: { type: 'string', description: 'Stdin text.' },
      },
      required: ['task_id', 'action'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
]

const SEARCH_MCP_TOOLS: readonly CapabilityMcpToolDefinition[] = [
  {
    name: 'search_files',
    description: 'Find workspace files by glob or pattern.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob or name pattern.' },
        path: { type: 'string', description: 'Search subdirectory.' },
        max_results: { type: 'integer', description: 'Max files.' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'search_content',
    description: 'Search text or regex in workspace files.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text or regex query.' },
        path: { type: 'string', description: 'Search path.' },
        glob: { type: 'string', description: 'File glob filter.' },
        is_regex: { type: 'boolean', description: 'Regex mode.' },
        case_sensitive: { type: 'boolean', description: 'Case sensitive.' },
        max_results: { type: 'integer', description: 'Max matches.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
]

const AGENTS_MCP_TOOLS: readonly CapabilityMcpToolDefinition[] = [
  {
    name: 'agent_spawn',
    description: 'Spawn a child agent under a permitted role.',
    inputSchema: {
      type: 'object',
      properties: {
        role: { type: 'string', description: 'Role ID.' },
        prompt: { type: 'string', description: '6-field brief.' },
        title: { type: 'string' },
        cwd: { type: 'string' },
        wait: { type: 'boolean' },
        wait_ms: { type: 'integer', description: 'Soft wait ms.' },
        timeout_ms: { type: 'integer' },
        notify_on_complete: { type: 'boolean' },
        mode: { type: 'string', enum: ['one_shot', 'continuable'] },
        output_path: { type: 'string' },
        model: { type: 'string' },
        work_id: { type: 'string', description: 'Work ID.' },
      },
      required: ['role', 'prompt'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'agent_send',
    description: 'Send follow-up prompt to a continuable child.',
    inputSchema: {
      type: 'object',
      properties: {
        child_session_id: { type: 'string' },
        prompt: { type: 'string' },
        wait: { type: 'boolean' },
        wait_ms: { type: 'integer', description: 'Soft wait ms.' },
        timeout_ms: { type: 'integer' },
        notify_on_complete: { type: 'boolean' },
      },
      required: ['child_session_id', 'prompt'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'agent_status',
    description: 'Inspect or wait for child status and output.',
    inputSchema: {
      type: 'object',
      properties: {
        child_session_id: { type: 'string' },
        include_completed: { type: 'boolean' },
        wait_ms: { type: 'integer', description: 'Wait ms.' },
        offset: { type: 'integer', description: 'Byte offset.' },
        limit_bytes: { type: 'integer', description: 'Max bytes.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'agent_cancel',
    description: 'Cancel a running child.',
    inputSchema: {
      type: 'object',
      properties: {
        child_session_id: { type: 'string' },
      },
      required: ['child_session_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
]

const CONFIG_MCP_TOOLS: readonly CapabilityMcpToolDefinition[] = [
  {
    name: 'config_read',
    description: 'Read Metis roles, permissions, env, or skills.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['roles', 'role', 'permissions', 'env', 'skills', 'skill'],
        },
        role_id: { type: 'string' },
        skill_name: { type: 'string' },
      },
      required: ['target'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'config_propose',
    description: 'Propose Metis config or skill update for diff approval.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['role', 'permissions', 'env', 'skill'] },
        action: { type: 'string', enum: ['upsert', 'delete', 'set_enabled'] },
        role_id: { type: 'string' },
        skill_name: { type: 'string' },
        data: { type: 'object', additionalProperties: true },
        summary: { type: 'string' },
      },
      required: ['target', 'action'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
]

const SKILL_LOAD_MCP_TOOL: CapabilityMcpToolDefinition = {
  name: 'skill_load',
  description: 'Load a Metis skill or relative resource file.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      resource_path: { type: 'string' },
      offset: { type: 'integer' },
      limit_bytes: { type: 'integer' },
    },
    required: ['name'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, idempotentHint: true },
}

const SKILL_RUN_MCP_TOOL: CapabilityMcpToolDefinition = {
  name: 'skill_run',
  description: 'Run a bundled script from an allowed Metis skill.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      script: { type: 'string' },
      args: { type: 'array', items: { type: 'string' } },
      cwd: { type: 'string' },
      timeout_ms: { type: 'integer' },
    },
    required: ['name', 'script'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true },
}

const SKILLS_LOAD_ONLY_MCP_TOOLS: readonly CapabilityMcpToolDefinition[] = [SKILL_LOAD_MCP_TOOL]
const SKILLS_ALL_MCP_TOOLS: readonly CapabilityMcpToolDefinition[] = [
  SKILL_LOAD_MCP_TOOL,
  SKILL_RUN_MCP_TOOL,
]

const TRUNCATION_SUFFIX = '\n...[truncated]'

const VALID_WORK_MCP_ROLE_SET: ReadonlySet<string> = new Set<string>(WORK_MCP_ROLES)

export function parseWorkMcpRoleEnv(raw: string | undefined): WorkMcpRole {
  const trimmed = raw?.trim().toLowerCase()
  if (trimmed && VALID_WORK_MCP_ROLE_SET.has(trimmed)) {
    return trimmed as WorkMcpRole
  }
  // Fail closed to read-only `'explorer'` when missing or unrecognized.
  return 'explorer'
}

/** Return the compact MCP tool definitions for a built-in capability MCP server. */
export function getCapabilityMcpTools(
  server: CapabilityMcpServerKind,
  workRoleOrPolicy: WorkToolPolicyInput = 'orchestrator',
  skillsEnableRun = true,
): readonly CapabilityMcpToolDefinition[] {
  switch (server) {
    case 'metis-terminal':
      return TERMINAL_MCP_TOOLS
    case 'metis-search':
      return SEARCH_MCP_TOOLS
    case 'metis-agents':
      return AGENTS_MCP_TOOLS
    case 'metis-config':
      return CONFIG_MCP_TOOLS
    case 'metis-skills':
      return skillsEnableRun ? SKILLS_ALL_MCP_TOOLS : SKILLS_LOAD_ONLY_MCP_TOOLS
    case 'metis-work':
      return getWorkMcpToolDefinitions(
        workRoleOrPolicy,
      ) as unknown as readonly CapabilityMcpToolDefinition[]
  }
}

/** Measure exact UTF-8 JSON byte length of the exported tool schema. */
export function getCapabilityMcpToolsByteSize(
  server: CapabilityMcpServerKind,
  workRoleOrPolicy: WorkToolPolicyInput = 'orchestrator',
  skillsEnableRun = true,
): number {
  if (server === 'metis-work') {
    return measureWorkMcpToolsBytes(workRoleOrPolicy, { format: 'mcp_envelope' })
  }
  return Buffer.byteLength(
    JSON.stringify(getCapabilityMcpTools(server, workRoleOrPolicy, skillsEnableRun)),
    'utf8',
  )
}

function truncateUtf8Safe(text: string, maxBytes: number): string {
  const budget = Math.max(0, Math.floor(maxBytes))
  if (budget === 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= budget) {
    return text
  }

  const suffixBytes = Buffer.byteLength(TRUNCATION_SUFFIX, 'utf8')
  const includeSuffix = budget > suffixBytes
  const contentBudget = includeSuffix ? budget - suffixBytes : budget

  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= contentBudget) {
      low = mid
    } else {
      high = mid - 1
    }
  }

  // Avoid splitting a UTF-16 high surrogate from its low surrogate.
  if (low > 0) {
    const lastUnit = text.charCodeAt(low - 1)
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
      low -= 1
    }
  }

  const prefix = text.slice(0, low)
  return includeSuffix ? `${prefix}${TRUNCATION_SUFFIX}` : prefix
}

/**
 * Serialize a capability tool payload to UTF-8 text bounded strictly at `maxBytes`
 * (default 9,200 B so AGY never crosses the 10,240 B spill threshold).
 */
export function formatCapabilityToolOutput(
  payload: unknown,
  maxBytes: number = MAX_CAPABILITY_TOOL_OUTPUT_BYTES,
): string {
  let rawText: string
  if (payload === undefined || payload === null) {
    rawText = ''
  } else if (typeof payload === 'string') {
    rawText = payload
  } else {
    try {
      rawText = JSON.stringify(payload)
    } catch {
      rawText = String(payload)
    }
  }
  return truncateUtf8Safe(rawText, maxBytes)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidJsonRpcId(value: unknown): value is string | number | null {
  return typeof value === 'string' || typeof value === 'number' || value === null
}

function errorResponse(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  }
}

function resultResponse(id: string | number | null, result: unknown): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    result,
  }
}

export function parseCapabilityMcpShimArgs(
  argv: readonly string[],
): { readonly server: CapabilityMcpServerKind } {
  let rawServer: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!
    if (token === '--server') {
      rawServer = argv[i + 1]
      i += 1
    } else if (token.startsWith('--server=')) {
      rawServer = token.slice('--server='.length)
    } else {
      throw new Error(`Unknown CLI argument: ${token}`)
    }
  }

  if (
    rawServer !== 'metis-terminal' &&
    rawServer !== 'metis-search' &&
    rawServer !== 'metis-agents' &&
    rawServer !== 'metis-config' &&
    rawServer !== 'metis-work' &&
    rawServer !== 'metis-skills'
  ) {
    throw new Error(
      `Invalid or missing --server option '${String(rawServer ?? '')}': expected 'metis-terminal', 'metis-search', 'metis-agents', 'metis-config', 'metis-work', or 'metis-skills'`,
    )
  }
  return { server: rawServer }
}

function endpointSubpathForServer(server: CapabilityMcpServerKind): string {
  switch (server) {
    case 'metis-terminal':
      return 'terminal'
    case 'metis-search':
      return 'search'
    case 'metis-agents':
      return 'agents'
    case 'metis-config':
      return 'config'
    case 'metis-work':
      return 'work'
    case 'metis-skills':
      return 'skills'
  }
}

export function createCapabilityMcpShimDispatcher(
  options: CapabilityMcpShimDispatcherOptions,
): CapabilityMcpShimDispatcher {
  const server = options.server
  const workRoleOrPolicy: WorkToolPolicyInput =
    options.workPolicy ?? options.workRole ?? 'explorer'
  const skillsEnableRun = options.skillsEnableRun !== false
  const normalizedBaseUrl = options.baseUrl.replace(/\/+$/, '')
  const endpoint = `${normalizedBaseUrl}/${endpointSubpathForServer(server)}/call`
  const token = options.token
  const maxOutputBytes =
    typeof options.maxOutputBytes === 'number' &&
    Number.isFinite(options.maxOutputBytes) &&
    options.maxOutputBytes > 0
      ? Math.floor(options.maxOutputBytes)
      : MAX_CAPABILITY_TOOL_OUTPUT_BYTES
  const fetchImpl = options.fetchImpl ?? globalThis.fetch

  const handleToolCall = async (
    id: string | number | null,
    params: unknown,
  ): Promise<JsonRpcResponse> => {
    if (!isPlainRecord(params)) {
      return errorResponse(id, -32602, 'Invalid params: expected object')
    }
    const rawName = params.name
    if (typeof rawName !== 'string' || rawName.trim().length === 0) {
      return errorResponse(id, -32602, 'Invalid params: tool "name" must be a non-empty string')
    }
    const toolName = rawName.trim()
    const rawArgs = params.arguments === undefined ? {} : params.arguments
    if (!isPlainRecord(rawArgs)) {
      return errorResponse(id, -32602, 'Invalid params: "arguments" must be an object')
    }
    const rawMeta = params._meta
    if (rawMeta !== undefined && !isPlainRecord(rawMeta)) {
      return errorResponse(id, -32602, 'Invalid params: "_meta" must be an object when provided')
    }

    let response: Response
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          tool: toolName,
          arguments: rawArgs,
          ...(rawMeta !== undefined ? { meta: rawMeta } : {}),
        }),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return resultResponse(id, {
        content: [
          {
            type: 'text',
            text: formatCapabilityToolOutput(
              `Capability bridge request failed: ${message}`,
              maxOutputBytes,
            ),
          },
        ],
        isError: true,
      })
    }

    let rawBody = ''
    try {
      rawBody = await response.text()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return resultResponse(id, {
        content: [
          {
            type: 'text',
            text: formatCapabilityToolOutput(
              `Failed to read capability bridge response: ${message}`,
              maxOutputBytes,
            ),
          },
        ],
        isError: true,
      })
    }

    let parsedBody: unknown
    if (rawBody.trim().length > 0) {
      try {
        parsedBody = JSON.parse(rawBody)
      } catch {
        parsedBody = undefined
      }
    }

    if (!response.ok) {
      const errDetail = isPlainRecord(parsedBody)
        ? (typeof parsedBody.error === 'string' && parsedBody.error.trim().length > 0
            ? parsedBody.error
            : parsedBody.result ?? `HTTP ${response.status}`)
        : rawBody.trim() || `HTTP ${response.status}`
      return resultResponse(id, {
        content: [
          {
            type: 'text',
            text: formatCapabilityToolOutput(errDetail, maxOutputBytes),
          },
        ],
        isError: true,
      })
    }

    if (isPlainRecord(parsedBody)) {
      if (parsedBody.ok === false) {
        const errDetail =
          typeof parsedBody.error === 'string' && parsedBody.error.trim().length > 0
            ? parsedBody.error
            : parsedBody.result ?? 'Capability tool execution failed'
        return resultResponse(id, {
          content: [
            {
              type: 'text',
              text: formatCapabilityToolOutput(errDetail, maxOutputBytes),
            },
          ],
          isError: true,
        })
      }
      const payload = 'result' in parsedBody ? parsedBody.result : parsedBody
      const isError = Boolean(parsedBody.isError)
      return resultResponse(id, {
        content: [
          {
            type: 'text',
            text: formatCapabilityToolOutput(payload, maxOutputBytes),
          },
        ],
        isError,
      })
    }

    return resultResponse(id, {
      content: [
        {
          type: 'text',
          text: formatCapabilityToolOutput(rawBody, maxOutputBytes),
        },
      ],
      isError: false,
    })
  }

  const handleMessage = async (message: unknown): Promise<JsonRpcResponse | null> => {
    if (!isPlainRecord(message)) {
      return errorResponse(null, -32600, 'Invalid Request')
    }

    const hasId = 'id' in message && message.id !== undefined
    const id: string | number | null = hasId && isValidJsonRpcId(message.id) ? message.id : null
    if (hasId && !isValidJsonRpcId(message.id)) {
      return errorResponse(null, -32600, 'Invalid Request: invalid id')
    }

    const method = message.method
    if (typeof method !== 'string' || method.length === 0) {
      return errorResponse(id, -32600, 'Invalid Request: missing method')
    }

    // Notifications carry no `id` and never produce a JSON-RPC response.
    if (!hasId) {
      return null
    }

    switch (method) {
      case 'initialize': {
        const params = isPlainRecord(message.params) ? message.params : undefined
        const requestedVersion =
          params && typeof params.protocolVersion === 'string' && params.protocolVersion.trim().length > 0
            ? params.protocolVersion.trim()
            : CAPABILITY_MCP_PROTOCOL_VERSION
        return resultResponse(id, {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: server,
            version: '1.0.0',
          },
        })
      }

      case 'notifications/initialized':
        return null

      case 'ping':
        return resultResponse(id, {})

      case 'tools/list':
        return resultResponse(id, {
          tools: getCapabilityMcpTools(server, workRoleOrPolicy, skillsEnableRun),
        })

      case 'tools/call':
        return handleToolCall(id, message.params)

      case 'server/discover':
        return errorResponse(id, -32601, 'Method not found')

      default:
        return errorResponse(id, -32601, `Method not found: ${method}`)
    }
  }

  const handleRawLine = async (line: string): Promise<JsonRpcResponse | null> => {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return errorResponse(null, -32700, 'Parse error')
    }
    return handleMessage(parsed)
  }

  return {
    handleMessage,
    handleRawLine,
  }
}

export async function serveCapabilityMcpStdio(
  options: ServeCapabilityMcpStdioOptions,
): Promise<void> {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const maxLineBytes =
    typeof options.maxLineBytes === 'number' &&
    Number.isFinite(options.maxLineBytes) &&
    options.maxLineBytes >= 256
      ? Math.floor(options.maxLineBytes)
      : DEFAULT_MAX_SHIM_LINE_BYTES
  const maxConcurrent =
    typeof options.maxConcurrent === 'number' &&
    Number.isFinite(options.maxConcurrent) &&
    options.maxConcurrent >= 1
      ? Math.floor(options.maxConcurrent)
      : 32
  const resumeThreshold = Math.max(1, Math.floor(maxConcurrent / 2))

  return new Promise<void>((resolvePromise, rejectPromise) => {
    let accChunks: Buffer[] = []
    let accBytes = 0
    let discardingOversized = false
    let paused = false
    let ended = false
    let finished = false
    const inFlight = new Set<Promise<void>>()

    const pauseInput = (): void => {
      if (typeof input.pause === 'function') input.pause()
    }

    const resumeInput = (): void => {
      if (typeof input.resume === 'function') input.resume()
    }

    const cleanup = (): void => {
      input.off('data', onData)
      input.off('end', onEnd)
      input.off('close', onClose)
      input.off('error', onError)
      output.off('error', onError)
      options.signal?.removeEventListener('abort', onAbort)
      pauseInput()
    }

    const settle = (err?: Error): void => {
      if (finished) return
      finished = true
      cleanup()
      if (err) {
        rejectPromise(err)
      } else {
        resolvePromise()
      }
    }

    const maybeFinishAfterEnd = (): void => {
      if (ended && !finished && inFlight.size === 0) {
        settle()
      }
    }

    const writeResponse = (resp: JsonRpcResponse | null): void => {
      if (!resp || finished) return
      try {
        output.write(`${JSON.stringify(resp)}\n`)
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)))
      }
    }

    const dispatchLine = (line: string): void => {
      if (finished) return
      const task = options.dispatcher
        .handleRawLine(line)
        .then((resp) => {
          writeResponse(resp)
        })
        .catch((error) => {
          const message = error instanceof Error ? error.message : String(error)
          writeResponse(errorResponse(null, -32603, `Internal error: ${message}`))
        })
        .finally(() => {
          inFlight.delete(task)
          if (!finished && !ended && paused && inFlight.size < resumeThreshold) {
            paused = false
            resumeInput()
          }
          maybeFinishAfterEnd()
        })

      inFlight.add(task)
      if (!paused && inFlight.size >= maxConcurrent) {
        paused = true
        pauseInput()
      }
    }

    const flushLine = (): void => {
      if (accBytes === 0) return
      const buf = accChunks.length === 1 ? accChunks[0]! : Buffer.concat(accChunks, accBytes)
      accChunks = []
      accBytes = 0
      const line = buf.toString('utf8').replace(/\r$/, '')
      if (line.trim().length > 0) {
        dispatchLine(line)
      }
    }

    const onData = (rawChunk: Buffer | string): void => {
      if (finished || ended) return
      const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : rawChunk
      let offset = 0

      while (offset < chunk.byteLength && !finished) {
        const nlIdx = chunk.indexOf(0x0a, offset)

        if (discardingOversized) {
          if (nlIdx === -1) return
          discardingOversized = false
          offset = nlIdx + 1
          continue
        }

        if (nlIdx !== -1) {
          const sliceLen = nlIdx - offset
          if (accBytes + sliceLen > maxLineBytes) {
            accChunks = []
            accBytes = 0
            writeResponse(errorResponse(null, -32600, `Request exceeds maxLineBytes (${maxLineBytes})`))
          } else {
            if (sliceLen > 0) {
              accChunks.push(chunk.subarray(offset, nlIdx))
              accBytes += sliceLen
            }
            flushLine()
          }
          offset = nlIdx + 1
          continue
        }

        const remLen = chunk.byteLength - offset
        if (accBytes + remLen > maxLineBytes) {
          accChunks = []
          accBytes = 0
          discardingOversized = true
          writeResponse(errorResponse(null, -32600, `Request exceeds maxLineBytes (${maxLineBytes})`))
          return
        }
        accChunks.push(chunk.subarray(offset))
        accBytes += remLen
        return
      }
    }

    const onEnd = (): void => {
      if (ended || finished) return
      ended = true
      if (!discardingOversized && accBytes > 0) {
        flushLine()
      }
      maybeFinishAfterEnd()
    }

    const onClose = (): void => {
      onEnd()
    }

    const onError = (err: Error): void => {
      settle(err)
    }

    const onAbort = (): void => {
      ended = true
      pauseInput()
      maybeFinishAfterEnd()
    }

    if (options.signal?.aborted) {
      settle()
      return
    }

    options.signal?.addEventListener('abort', onAbort, { once: true })
    input.on('data', onData)
    input.on('end', onEnd)
    input.on('close', onClose)
    input.on('error', onError)
    output.on('error', onError)
  })
}

export async function runCapabilityMcpShimCli(
  argv: readonly string[] = process.argv.slice(2),
  deps: CapabilityMcpShimCliDeps = {},
): Promise<number> {
  const stderr = deps.stderr ?? ((line: string) => console.error(line))
  const env = deps.env ?? process.env

  let parsedArgs: { readonly server: CapabilityMcpServerKind }
  try {
    parsedArgs = parseCapabilityMcpShimArgs(argv)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    stderr(`[metis-capability-mcp-shim] ${message}`)
    return 1
  }

  const baseUrl = env.METIS_CAPABILITY_URL?.trim()
  const token = env.METIS_CAPABILITY_TOKEN?.trim()
  if (!baseUrl) {
    stderr('[metis-capability-mcp-shim] Missing METIS_CAPABILITY_URL environment variable')
    return 1
  }
  if (!token) {
    stderr('[metis-capability-mcp-shim] Missing METIS_CAPABILITY_TOKEN environment variable')
    return 1
  }

  const abortController = new AbortController()
  const onExternalAbort = (): void => {
    abortController.abort()
  }
  const onProcessSignal = (): void => {
    abortController.abort()
  }

  if (deps.signal) {
    if (deps.signal.aborted) {
      abortController.abort()
    } else {
      deps.signal.addEventListener('abort', onExternalAbort, { once: true })
    }
  }

  const registerSignals = deps.registerProcessSignals !== false
  if (registerSignals) {
    process.on('SIGINT', onProcessSignal)
    process.on('SIGTERM', onProcessSignal)
  }

  try {
    const workRole = parseWorkMcpRoleEnv(env.METIS_WORK_MCP_ROLE)
    const workPolicy = parseWorkToolPolicyEnv(env.METIS_WORK_TOOL_POLICY)
    const skillsEnableRun = env.METIS_SKILLS_ENABLE_RUN === '1'
    const dispatcher = createCapabilityMcpShimDispatcher({
      server: parsedArgs.server,
      baseUrl,
      token,
      ...(parsedArgs.server === 'metis-work'
        ? { workRole, ...(workPolicy ? { workPolicy } : {}) }
        : {}),
      ...(parsedArgs.server === 'metis-skills' ? { skillsEnableRun } : {}),
      fetchImpl: deps.fetchImpl,
    })
    await serveCapabilityMcpStdio({
      dispatcher,
      input: deps.input ?? process.stdin,
      output: deps.output ?? process.stdout,
      signal: abortController.signal,
    })
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    stderr(`[metis-capability-mcp-shim] ${message}`)
    return 1
  } finally {
    deps.signal?.removeEventListener('abort', onExternalAbort)
    if (registerSignals) {
      process.off('SIGINT', onProcessSignal)
      process.off('SIGTERM', onProcessSignal)
    }
  }
}

function isMainModule(): boolean {
  const entryArg = process.argv[1]
  if (!entryArg) return false
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url))
    const argvPath = realpathSync(resolve(entryArg))
    return selfPath === argvPath
  } catch {
    return pathToFileURL(resolve(entryArg)).href === import.meta.url
  }
}

if (isMainModule()) {
  void runCapabilityMcpShimCli().then((code) => {
    if (code !== 0) {
      process.exitCode = code
    }
  })
}
