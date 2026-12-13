import type { MetisNodeHandle } from '@metis/dsh-adapter'
import type { IpcResult } from './ipc-contract.js'
import {
  buildPromptContent, compactObj, fetchWorkspaceDiff, finiteNum,
  invalid, isRecord, ok, parseIntOpt, strTrim, toNodeRpcError,
} from './node-rpc-helpers.js'
import { readFirstStreamFrame, type NodeStreamManager } from './node-rpc-streams.js'
import type { NodeWaterfallRegistry } from './node-rpc-waterfall.js'

export { toNodeRpcError } from './node-rpc-helpers.js'

export interface DispatchNodeRpcContext {
  readonly handle: MetisNodeHandle
  readonly streams: NodeStreamManager
  readonly waterfalls: NodeWaterfallRegistry
  readonly nextId: () => string
}

async function dispatchConfigAndWorkspace(
  handle: MetisNodeHandle,
  method: string,
  p: Record<string, unknown>,
  sessionId: string | undefined,
): Promise<IpcResult<unknown> | undefined> {
  switch (method) {
    case 'models:list':
      return ok(await handle.invoke('session', 'modelCatalog', []))
    case 'models:listConfigurable':
      return ok(await handle.invoke('llm', 'listConfigurableProviders', []))
    case 'models:discover': {
      const settingsNs = strTrim(p, 'settingsNs')
      if (!settingsNs) return invalid('missing_settings_ns')
      const req = compactObj({
        provider: strTrim(p, 'provider'), baseURL: strTrim(p, 'baseURL'),
        api: strTrim(p, 'api'), apiKey: typeof p.apiKey === 'string' ? p.apiKey : undefined,
      })
      return ok(await handle.invoke('llm', 'discoverModels', [settingsNs, req]))
    }
    case 'models:select': {
      const provider = strTrim(p, 'provider')
      const model = strTrim(p, 'model')
      if (!sessionId || !provider || !model) return invalid('missing_model_select_fields')
      const req = compactObj({ sessionId, provider, model, reasoningEffort: strTrim(p, 'reasoningEffort') })
      return ok(await handle.invoke('session', 'selectModel', [req]))
    }
    case 'credentials:describe': {
      const refs = Array.isArray(p.refs) ? p.refs.filter((r): r is string => typeof r === 'string' && r.trim().length > 0) : []
      return ok(await handle.invoke('credentials', 'describe', [refs]))
    }
    case 'credentials:set': {
      const ref = strTrim(p, 'ref')
      return !ref || typeof p.value !== 'string' || p.value.length === 0
        ? invalid('missing_credential_fields')
        : ok(await handle.invoke('credentials', 'set', [ref, p.value]))
    }
    case 'credentials:unset': {
      const ref = strTrim(p, 'ref')
      return !ref ? invalid('missing_credential_ref') : ok(await handle.invoke('credentials', 'unset', [ref]))
    }
    case 'settings:describe':
      return ok(await handle.invoke('settings', 'describe', []))
    case 'settings:update': {
      const ns = strTrim(p, 'namespace') ?? 'default'
      const patch = isRecord(p.patch) ? p.patch : {}
      const rev = finiteNum(p, 'expectedRevision')
      return ok(await handle.invoke('settings', 'update', [ns, patch, rev]))
    }
    case 'settings:mutate': {
      const ns = strTrim(p, 'namespace')
      const ops = Array.isArray(p.ops) ? p.ops : undefined
      if (!ns || !ops) return invalid('missing_settings_mutate_fields')
      const rev = finiteNum(p, 'expectedRevision')
      return ok(await handle.invoke('settings', 'mutate', [ns, ops, rev]))
    }
    case 'permissions:catalog':
      return ok(await handle.invoke('permissionPresets', 'catalog', []))
    case 'mcp:status': {
      const name = strTrim(p, 'name')
      if (name) return ok(await handle.invoke('mcpManager', 'probe', [name]))
      return ok((await readFirstStreamFrame(handle.openStream('mcpManager', 'watch', []))) ?? [])
    }
    case 'workspace:diff': {
      const seq = parseIntOpt(p.seq)
      const mode = p.mode === 'turn'
        ? 'turn'
        : p.mode === 'working-tree'
          ? 'working-tree'
          : seq !== undefined ? 'turn' : 'working-tree'
      return ok(await fetchWorkspaceDiff(handle, {
        sessionId,
        seq,
        pathFilter: strTrim(p, 'path'),
        oldPathFilter: strTrim(p, 'oldPath'),
        mode,
        summaryOnly: Boolean(p.summaryOnly),
        fileIndex: parseIntOpt(p.fileIndex),
      }))
    }
    case 'workspace:files': {
      const dir = strTrim(p, 'dir') ?? '.'
      return ok(await handle.invoke('workspaceFiles', 'list', [sessionId ?? '', dir]))
    }
    case 'workspace:readFile': {
      const filePath = strTrim(p, 'path')
      if (!filePath) return invalid('missing_path')
      const rawOffset = finiteNum(p, 'offset')
      const range = { offset: rawOffset !== undefined && rawOffset >= 1 ? rawOffset : 1, limit: finiteNum(p, 'limit') ?? 2000 }
      return ok(await handle.invoke('workspaceFiles', 'read', [sessionId ?? '', filePath, range]))
    }
    default:
      return undefined
  }
}

export async function dispatchNodeRpc(
  ctx: DispatchNodeRpcContext,
  method: string,
  params: unknown,
): Promise<IpcResult<unknown>> {
  const { handle, streams, waterfalls, nextId } = ctx
  const p = isRecord(params) ? params : {}
  const sessionId = strTrim(p, 'sessionId')

  try {
    const secondary = await dispatchConfigAndWorkspace(handle, method, p, sessionId)
    if (secondary !== undefined) return secondary

    switch (method) {
      case 'workspaces:list': {
        const frame = await readFirstStreamFrame(handle.openStream('workspace', 'follow', []))
        const base = isRecord(frame) && frame.type === 'baseline' && isRecord(frame.value)
          ? frame.value
          : isRecord(frame) ? frame : {}
        return ok({
          items: Array.isArray(base.items) ? base.items : [],
          archivedSessionIds: Array.isArray(base.archivedSessionIds) ? base.archivedSessionIds : [],
          pinnedSessionIds: Array.isArray(base.pinnedSessionIds) ? base.pinnedSessionIds : [],
        })
      }
      case 'workspaces:create': {
        const path = strTrim(p, 'path') ?? strTrim(p, 'cwd')
        return !path ? invalid('missing_path') : ok(await handle.invoke('workspace', 'create', [{ path }]))
      }
      case 'workspaces:pickDir':
        return ok(await handle.invoke('directoryPicker', 'pick', []))
      case 'workspaces:browseDir':
        return ok(await handle.invoke('directoryPicker', 'list', [strTrim(p, 'path')]))
      case 'sessions:list': {
        const cursor = strTrim(p, 'cursor')
        return ok(await handle.invoke('session', 'list', [cursor ? { cursor } : {}]))
      }
      case 'sessions:create': {
        const workspaceId = strTrim(p, 'workspaceId')
        const cwd = workspaceId ? undefined : strTrim(p, 'cwd')
        const req = compactObj({ workspaceId, cwd, sessionId, agentPreset: strTrim(p, 'agentPreset') })
        return ok(await handle.invoke('session', 'create', [req]))
      }
      case 'sessions:rename': {
        const title = strTrim(p, 'title')
        return !sessionId || !title ? invalid('missing_session_or_title') : ok(await handle.invoke('session', 'rename', [{ sessionId, title }]))
      }
      case 'sessions:archive': {
        if (!sessionId) return invalid('missing_session_id')
        const stopActivity = typeof p.stopActivity === 'boolean' ? p.stopActivity : typeof p.force === 'boolean' ? p.force : undefined
        return ok(await handle.invoke('workspace', 'archiveSession', [compactObj({ sessionId, stopActivity })]))
      }
      case 'sessions:restore':
        return !sessionId ? invalid('missing_session_id') : ok(await handle.invoke('workspace', 'unarchiveSession', [{ sessionId }]))
      case 'sessions:pin':
        return !sessionId || typeof p.pinned !== 'boolean'
          ? invalid('missing_session_or_pinned')
          : ok(await handle.invoke('workspace', p.pinned ? 'pinSession' : 'unpinSession', [{ sessionId }]))
      case 'sessions:reorder': {
        const workspaceId = strTrim(p, 'workspaceId')
        if (!workspaceId || !sessionId) return invalid('missing_reorder_fields')
        return ok(await handle.invoke('workspace', 'insertSessionBefore', [compactObj({ workspaceId, sessionId, beforeSessionId: strTrim(p, 'beforeSessionId') })]))
      }
      case 'sessions:fork': {
        if (!sessionId) return invalid('missing_session_id')
        const atSeq = parseIntOpt(p.atSeq) ?? parseIntOpt(p.messageId)
        return ok(await handle.invoke('session', 'fork', [compactObj({ sessionId, atSeq, allowMigration: typeof p.allowMigration === 'boolean' ? p.allowMigration : undefined })]))
      }
      case 'sessions:stop':
      case 'chat:abort':
        return !sessionId ? invalid('missing_session_id') : ok(await handle.invoke('session', 'cancel', [{ sessionId }]))
      case 'sessions:follow':
        return !sessionId ? invalid('missing_session_id') : streams.followSession(handle, sessionId)
      case 'sessions:unfollow':
        return streams.unfollowSession(sessionId)
      case 'chat:history': {
        if (!sessionId) return invalid('missing_session_id')
        const req = compactObj({
          address: { kind: 'session', sessionId },
          beforeSeq: parseIntOpt(p.beforeSeq) ?? parseIntOpt(p.cursor),
          throughSeq: parseIntOpt(p.throughSeq),
          maxMessages: finiteNum(p, 'limit'),
        })
        return ok(await handle.invoke('session', 'events', [req]))
      }
      case 'chat:send':
      case 'chat:queue':
      case 'chat:steer': {
        const text = typeof p.text === 'string' ? p.text : typeof p.content === 'string' ? p.content : undefined
        if (!sessionId || text === undefined) return invalid('missing_session_or_text')
        const req = {
          requestId: strTrim(p, 'requestId') ?? nextId(),
          sessionId,
          mode: method === 'chat:steer' ? 'steer' : 'queue',
          content: buildPromptContent(text, p.attachments),
        }
        return ok(await handle.invoke('session', 'prompt', [req]))
      }
      case 'chat:exportMarkdown':
        return !sessionId ? invalid('missing_session_id') : ok(await handle.fetchText(`/api/session.markdown?sessionId=${encodeURIComponent(sessionId)}`))
      case 'attention:respondApproval': {
        const approvalId = strTrim(p, 'approvalId') ?? strTrim(p, 'callId')
        const decision = strTrim(p, 'decision')
        return !approvalId || !decision ? invalid('missing_approval_fields') : waterfalls.respondApproval(approvalId, decision)
      }
      case 'attention:respondQuestion': {
        const questionId = strTrim(p, 'questionId') ?? strTrim(p, 'callId')
        return !sessionId || !questionId ? invalid('missing_question_fields') : await waterfalls.respondQuestion(handle, sessionId, questionId, p.answer)
      }
      case 'terminal:open': {
        const id = strTrim(p, 'terminalId') ?? strTrim(p, 'id') ?? nextId()
        return await streams.openTerminal(handle, sessionId ?? '', id, finiteNum(p, 'cols') ?? 80, finiteNum(p, 'rows') ?? 24, strTrim(p, 'shellPath'), strTrim(p, 'title'))
      }
      case 'terminal:list':
        return ok(await handle.invoke('terminal', 'list', [sessionId ?? '']))
      case 'terminal:attach': {
        const terminalId = strTrim(p, 'terminalId')
        return !terminalId ? invalid('missing_terminal_id') : streams.attachTerminal(handle, sessionId ?? '', terminalId, finiteNum(p, 'cols'), finiteNum(p, 'rows'))
      }
      case 'terminal:retain': {
        const terminalId = strTrim(p, 'terminalId')
        return !terminalId || typeof p.retained !== 'boolean'
          ? invalid('missing_terminal_retain_fields')
          : streams.retainTerminal(handle, sessionId ?? '', terminalId, p.retained)
      }
      case 'terminal:shells':
        return ok(await handle.invoke('terminal', 'shells', [sessionId ?? '']))
      case 'terminal:rename': {
        const terminalId = strTrim(p, 'terminalId')
        const title = strTrim(p, 'title')
        return !terminalId || !title ? invalid('missing_terminal_rename_fields') : ok(await handle.invoke('terminal', 'rename', [sessionId ?? '', terminalId, title]))
      }
      case 'terminal:write': {
        const terminalId = strTrim(p, 'terminalId')
        return !terminalId || typeof p.data !== 'string' ? invalid('missing_terminal_write_fields') : streams.writeTerminal(terminalId, p.data)
      }
      case 'terminal:resize': {
        const terminalId = strTrim(p, 'terminalId')
        const cols = finiteNum(p, 'cols')
        const rows = finiteNum(p, 'rows')
        return !terminalId || cols === undefined || rows === undefined ? invalid('missing_terminal_resize_fields') : streams.resizeTerminal(terminalId, cols, rows)
      }
      case 'terminal:close': {
        const terminalId = strTrim(p, 'terminalId')
        return !terminalId ? invalid('missing_terminal_id') : await streams.closeTerminal(handle, sessionId, terminalId)
      }
      default:
        return { ok: false, error: `unsupported_method:${method}`, code: 'UNSUPPORTED_METHOD' }
    }
  } catch (error) {
    return toNodeRpcError(error)
  }
}
