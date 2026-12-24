import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import {
  DEFAULT_HOST_RUNTIME_CAPABILITIES,
  type HostCreateSessionRequest,
  type HostSessionArtifactReadResponse,
  type HostSessionArtifactsResponse,
  type HostSessionEventsResponse,
  type HostSessionState,
  type HostSessionSummary,
  type MetisSessionArtifact,
  type MetisSessionArtifactContent,
  type MetisSessionEvent,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  MAX_DELEGATION_JSON_BYTES,
  MetisDelegationService,
  type DelegationHostRuntimeLike,
  type DelegationSessionMeta,
  type DelegationSessionMetaStoreLike,
} from '../src/metis-delegation-service.ts'
import { MetisFileArtifactStore } from '../src/metis-file-artifact-store.ts'
import { MetisRoleRegistry } from '../src/roles.ts'

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

interface MockChildRuntimeState {
  readonly request: HostCreateSessionRequest
  summary: HostSessionSummary
  events: MetisSessionEvent[]
  lastSeq: number
  artifacts: MetisSessionArtifact[]
  artifactContents: Map<string, MetisSessionArtifactContent>
  prompts: string[]
  cancelled: boolean
  deleted: boolean
}

class MockHostRuntime implements DelegationHostRuntimeLike {
  readonly createdRequests: HostCreateSessionRequest[] = []
  readonly sessions = new Map<string, MockChildRuntimeState>()
  readonly deletedSessionIds: string[] = []
  readonly artifactUpdates: Array<{
    readonly sessionId: string
    readonly artifacts: readonly MetisSessionArtifact[]
  }> = []
  private nextId = 1
  onCreateSession?: (request: HostCreateSessionRequest) => void | Promise<void>
  onPrompt?: (sessionId: string, text: string, state: MockChildRuntimeState) => void | Promise<void>
  onGetSummary?: (sessionId: string) => Promise<HostSessionSummary | null> | undefined
  onGetEvents?: (input: {
    readonly sessionId: string
    readonly sinceSeq?: number
    readonly waitMs?: number
  }) => Promise<HostSessionEventsResponse> | undefined

  async createSession(
    request: HostCreateSessionRequest,
  ): Promise<{ readonly session: HostSessionSummary }> {
    await this.onCreateSession?.(request)
    this.createdRequests.push(request)
    const sessionId = request.sessionId ?? `child-${this.nextId++}`
    const engineId = request.provider ?? 'dsh'
    const protocol = engineId.startsWith('acp:') ? 'acp' : 'dsh'
    const summary: HostSessionSummary = {
      sessionId,
      engineId,
      provider: engineId,
      protocol,
      cwd: request.cwd ?? '/tmp',
      title: request.title,
      state: 'running',
      archived: false,
      roleId: request.roleId,
      onAsk: request.onAsk,
      model: request.model,
      origin: request.origin,
      parentSessionId: request.parentSessionId,
      subagentMode: request.subagentMode,
      subagentLabel: request.subagentLabel,
      subagentName: request.subagentName,
      delegationDepth: request.delegationDepth,
      lastSeq: 0,
      capabilities: DEFAULT_HOST_RUNTIME_CAPABILITIES,
    }
    this.sessions.set(sessionId, {
      request,
      summary,
      events: [],
      lastSeq: 0,
      artifacts: [],
      artifactContents: new Map(),
      prompts: [],
      cancelled: false,
      deleted: false,
    })
    return { session: summary }
  }

  pushAssistantReply(
    sessionId: string,
    text: string,
    options?: { readonly completeTurn?: boolean; readonly state?: HostSessionState; readonly error?: string },
  ): void {
    const state = this.sessions.get(sessionId)
    if (!state) throw new Error(`Unknown mock session ${sessionId}`)
    const protocol = state.summary.protocol
    state.lastSeq += 1
    state.events.push({
      kind: 'assistant_message',
      seq: state.lastSeq,
      sessionId,
      protocol,
      timestampMs: Date.now(),
      text,
    })
    if (options?.completeTurn !== false) {
      state.lastSeq += 1
      state.events.push({
        kind: 'turn_complete',
        seq: state.lastSeq,
        sessionId,
        protocol,
        timestampMs: Date.now(),
        stopReason: options?.error ? 'error' : 'end_turn',
        ...(options?.error ? { error: options.error } : {}),
      })
      state.summary = {
        ...state.summary,
        state: options?.state ?? (options?.error ? 'error' : 'idle'),
        lastSeq: state.lastSeq,
      }
    } else {
      state.summary = {
        ...state.summary,
        state: options?.state ?? 'running',
        lastSeq: state.lastSeq,
      }
    }
  }

  attachArtifact(
    sessionId: string,
    artifact: MetisSessionArtifact,
    content: MetisSessionArtifactContent,
  ): void {
    const state = this.sessions.get(sessionId)
    if (!state) throw new Error(`Unknown mock session ${sessionId}`)
    state.artifacts.push(artifact)
    state.artifactContents.set(artifact.id, content)
    state.artifactContents.set(artifact.relativePath, content)
  }

  async sendPrompt(sessionId: string, text: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) throw new Error(`Unknown mock session ${sessionId}`)
    state.prompts.push(text)
    state.summary = { ...state.summary, state: 'running' }
    await this.onPrompt?.(sessionId, text, state)
  }

  async cancelSession(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId)
    if (!state) return
    state.cancelled = true
    state.summary = { ...state.summary, state: 'idle' }
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.deletedSessionIds.push(sessionId)
    const state = this.sessions.get(sessionId)
    if (state) {
      state.deleted = true
    }
    this.sessions.delete(sessionId)
  }

  async getSessionSummary(sessionId: string): Promise<HostSessionSummary | null> {
    const override = this.onGetSummary?.(sessionId)
    if (override) return override
    return this.sessions.get(sessionId)?.summary ?? null
  }

  async getSessionEvents(input: {
    readonly sessionId: string
    readonly sinceSeq?: number
    readonly waitMs?: number
  }): Promise<HostSessionEventsResponse> {
    const override = this.onGetEvents?.(input)
    if (override) return override
    const state = this.sessions.get(input.sessionId)
    if (!state) {
      return {
        sessionId: input.sessionId,
        protocol: 'dsh',
        events: [],
        lastSeq: 0,
        hasMore: false,
        state: 'error',
      }
    }
    const since = input.sinceSeq ?? 0
    return {
      sessionId: input.sessionId,
      protocol: state.summary.protocol,
      events: state.events.filter((ev) => ev.seq > since),
      lastSeq: state.lastSeq,
      hasMore: false,
      state: state.summary.state,
    }
  }

  async listSessionArtifacts(sessionId: string): Promise<HostSessionArtifactsResponse> {
    const state = this.sessions.get(sessionId)
    return {
      sessionId,
      artifacts: state ? [...state.artifacts] : [],
    }
  }

  async readSessionArtifact(
    sessionId: string,
    target: { readonly artifactId?: string; readonly relativePath?: string },
  ): Promise<HostSessionArtifactReadResponse | null> {
    const state = this.sessions.get(sessionId)
    if (!state) return null
    const content =
      (target.artifactId ? state.artifactContents.get(target.artifactId) : undefined) ??
      (target.relativePath ? state.artifactContents.get(target.relativePath) : undefined) ??
      null
    return { content }
  }

  emitArtifactUpdate(sessionId: string, artifacts: readonly MetisSessionArtifact[]): void {
    this.artifactUpdates.push({ sessionId, artifacts: [...artifacts] })
  }
}

class InMemorySessionMetaStore implements DelegationSessionMetaStoreLike {
  private readonly entries = new Map<string, DelegationSessionMeta>()

  set(meta: DelegationSessionMeta): void {
    this.entries.set(meta.sessionId, meta)
  }

  getSessionMeta(sessionId: string): DelegationSessionMeta | undefined {
    return this.entries.get(sessionId)
  }

  listChildSessions(parentSessionId: string): readonly DelegationSessionMeta[] {
    return [...this.entries.values()].filter((m) => m.parentSessionId === parentSessionId)
  }

  recordDelegatedChildMeta(meta: DelegationSessionMeta): void {
    this.entries.set(meta.sessionId, meta)
  }
}

function registerUserImageGenRole(roleRegistry: MetisRoleRegistry): void {
  roleRegistry.saveRole({
    spec: {
      schemaVersion: 1,
      id: 'image-gen',
      name: '生图专员',
      description: '专责图像生成的单轮执行角色，调用具备生图能力的外部引擎产出图片产物并回传父会话。',
      capabilities: ['fs.read', 'media.generate_image'],
      permissions: {
        sandbox: 'read-only',
        onAsk: 'deny',
        defaults: { 'fs.read': 'allow', 'media.generate_image': 'allow' },
      },
      delegation: { allow: [], maxDepth: 0, interaction: 'one_shot' },
      runtime: { engineAffinity: 'acp:agy', excludeEngineDefaults: true },
      prompt: 'Generate images directly in one shot and report output paths.',
    },
  })
}

function setupDelegationEnv(
  root: string,
  options?: (() => number) | {
    readonly now?: () => number
    readonly homeDir?: string
    readonly maxTrackedChildren?: number
  },
) {
  const opts = typeof options === 'function' ? { now: options } : (options ?? {})
  const metisHome = join(root, 'metis-home')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })

  const roleRegistry = new MetisRoleRegistry({
    rolesDir: join(metisHome, 'roles'),
    hostConfigDir: join(metisHome, 'host'),
  })
  const fileArtifactStore = new MetisFileArtifactStore({
    metisHome,
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
  })
  const hostRuntime = new MockHostRuntime()
  const sessionMetaStore = new InMemorySessionMetaStore()
  const service = new MetisDelegationService({
    hostRuntime,
    roleRegistry,
    sessionMetaStore,
    fileArtifactStore,
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(opts.maxTrackedChildren ? { maxTrackedChildren: opts.maxTrackedChildren } : {}),
    pollWaitMs: 20,
  })

  return { metisHome, workspace, roleRegistry, fileArtifactStore, hostRuntime, sessionMetaStore, service }
}

describe('MetisDelegationService', () => {
  it('supports cross-engine sync wait=true spawn (DSH -> acp:agy image-gen), mirrors JPEG artifact, copies to output_path, and emits update', async () => {
    const root = makeTempDir('metis-deleg-sync-')
    try {
      const { workspace, roleRegistry, fileArtifactStore, hostRuntime, sessionMetaStore, service } =
        setupDelegationEnv(root)
      registerUserImageGenRole(roleRegistry)

      roleRegistry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'auto-writer',
          name: 'Auto Writer',
          description: 'Workspace writer role with explicit fs.write allow',
          capabilities: ['fs.read', 'fs.write', 'agents.delegate', 'agents.message'],
          permissions: {
            sandbox: 'workspace-write',
            defaults: { 'fs.read': 'allow', 'fs.write': 'allow' },
          },
          delegation: {
            allow: ['*'],
            maxDepth: 1,
            allowedSubagents: ['explorer', 'image-gen'],
          },
          prompt: 'Build and write assets into workspace.',
        },
      })

      sessionMetaStore.set({
        sessionId: 'parent-dsh',
        roleId: 'auto-writer',
        cwd: workspace,
        engine: 'dsh',
        delegationDepth: 0,
      })

      const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xaa, 0xbb, 0xcc, 0xdd])
      hostRuntime.onPrompt = (childId) => {
        const childArt: MetisSessionArtifact = {
          id: 'agy-brain:generated_logo.jpg',
          sessionId: childId,
          name: 'generated_logo.jpg',
          title: 'Metis Logo',
          kind: 'image',
          relativePath: 'generated_logo.jpg',
          mimeType: 'image/jpeg',
          bytes: jpegBytes.byteLength,
          updatedAtMs: 1234,
          revision: 'rev-img-1',
          source: 'agy-brain',
        }
        hostRuntime.attachArtifact(childId, childArt, {
          artifact: childArt,
          encoding: 'base64',
          content: jpegBytes.toString('base64'),
        })
        hostRuntime.pushAssistantReply(childId, 'Generated the Metis geometric logo.')
      }

      const res = await service.callTool(
        { sessionId: 'parent-dsh', cwd: workspace },
        'agent_spawn',
        {
          role: 'image-gen',
          prompt: 'Generate a minimalist geometric logo for Metis',
          title: 'Logo Generation',
          wait: true,
          output_path: 'assets/logo.jpg',
        },
      )

      assert.equal(res.isError, undefined)
      const payload = res.result as {
        child_session_id: string
        role: string
        engine: string
        status: string
        reply: string
        artifacts: Array<{ id: string; kind: string; originChildSessionId: string; originRoleId: string }>
        copied_to_path: string
        truncated: boolean
      }

      assert.equal(payload.role, 'image-gen')
      assert.equal(payload.engine, 'acp:agy')
      assert.equal(payload.status, 'completed')
      assert.equal(payload.reply, 'Generated the Metis geometric logo.')
      assert.equal(payload.truncated, false)
      assert.equal(payload.artifacts.length, 1)
      assert.equal(payload.artifacts[0]?.kind, 'image')
      assert.equal(payload.artifacts[0]?.originChildSessionId, payload.child_session_id)
      assert.equal(payload.artifacts[0]?.originRoleId, 'image-gen')
      assert.equal(payload.copied_to_path, resolve(workspace, 'assets', 'logo.jpg'))
      assert.deepEqual(readFileSync(payload.copied_to_path), jpegBytes)

      // Verify createSession contract passed to hostRuntime
      const createReq = hostRuntime.createdRequests[0]!
      assert.equal(createReq.provider, 'acp:agy')
      assert.equal(createReq.roleId, 'image-gen')
      assert.equal(createReq.onAsk, 'deny')
      assert.equal(createReq.origin, 'subagent')
      assert.equal(createReq.parentSessionId, 'parent-dsh')
      assert.equal(createReq.subagentMode, 'one-shot')
      assert.equal(createReq.delegationDepth, 1)
      assert.equal(createReq.isDelegatedTurn, true)
      assert.ok(createReq.systemPromptAppend?.includes('single-shot'))

      // Parent artifact store received the mirrored artifact & emitArtifactUpdate fired
      const parentArtifacts = await fileArtifactStore.listArtifacts('parent-dsh')
      assert.equal(parentArtifacts.length, 1)
      assert.equal(parentArtifacts[0]?.originChildSessionId, payload.child_session_id)
      assert.equal(hostRuntime.artifactUpdates.length, 1)
      assert.equal(hostRuntime.artifactUpdates[0]?.sessionId, 'parent-dsh')
    } finally {
      safeRemoveTree(root)
    }
  })

  it('supports async wait=false spawn and mirrors artifacts lazily on agent_status', async () => {
    const root = makeTempDir('metis-deleg-async-')
    try {
      const { workspace, hostRuntime, sessionMetaStore, service } = setupDelegationEnv(root)
      sessionMetaStore.set({
        sessionId: 'parent-async',
        roleId: 'default',
        cwd: workspace,
        engine: 'dsh',
        delegationDepth: 0,
      })

      const spawnRes = await service.callTool(
        { sessionId: 'parent-async', cwd: workspace },
        'agent_spawn',
        {
          role: 'explorer',
          prompt: 'Inspect architecture',
          wait: false,
        },
      )
      assert.equal(spawnRes.isError, undefined)
      const spawned = spawnRes.result as { child_session_id: string; status: string; mode: string }
      assert.equal(spawned.status, 'running')
      assert.equal(spawned.mode, 'one_shot')

      // Child finishes later and writes a markdown artifact
      const noteArt: MetisSessionArtifact = {
        id: 'agy-brain:findings.md',
        sessionId: spawned.child_session_id,
        name: 'findings.md',
        kind: 'markdown',
        relativePath: 'findings.md',
        mimeType: 'text/markdown',
        bytes: 16,
        updatedAtMs: 5000,
        revision: 'r-find',
        source: 'agy-brain',
      }
      hostRuntime.attachArtifact(spawned.child_session_id, noteArt, {
        artifact: noteArt,
        encoding: 'utf8',
        content: '# Architecture\n',
      })
      hostRuntime.pushAssistantReply(spawned.child_session_id, 'Found 3 modules.')

      const statusRes = await service.callTool(
        { sessionId: 'parent-async', cwd: workspace },
        'agent_status',
        { child_session_id: spawned.child_session_id },
      )
      assert.equal(statusRes.isError, undefined)
      const status = statusRes.result as {
        status: string
        reply: string
        artifacts: Array<{ id: string }>
      }
      assert.equal(status.status, 'completed')
      assert.equal(status.reply, 'Found 3 modules.')
      assert.equal(status.artifacts.length, 1)
      assert.equal(hostRuntime.artifactUpdates.length, 1)

      // Calling agent_status again is idempotent (no duplicate emitArtifactUpdate)
      await service.callTool(
        { sessionId: 'parent-async', cwd: workspace },
        'agent_status',
        { child_session_id: spawned.child_session_id },
      )
      assert.equal(hostRuntime.artifactUpdates.length, 1)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('enforces delegation.allow, maxDepth (depth 2 ok, depth 3 rejected), cycle guard, and maxActiveChildren', async () => {
    const root = makeTempDir('metis-deleg-guards-')
    try {
      const { workspace, roleRegistry, hostRuntime, sessionMetaStore, service } =
        setupDelegationEnv(root)
      registerUserImageGenRole(roleRegistry)

      // Save orchestrator role with maxDepth: 2, maxChildren: 2, allow: ['orchestrator', 'explorer']
      roleRegistry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'orchestrator',
          name: 'Orchestrator',
          description: 'Multi-hop delegator',
          capabilities: ['fs.read', 'agents.delegate', 'agents.message'],
          permissions: { sandbox: 'workspace-write', onAsk: 'deny' },
          delegation: {
            allow: ['orchestrator', 'explorer'],
            maxDepth: 2,
            maxChildren: 2,
            interaction: 'continuable',
          },
          prompt: 'Coordinate work.',
        },
      })

      sessionMetaStore.set({
        sessionId: 'root-0',
        roleId: 'orchestrator',
        cwd: workspace,
        engine: 'dsh',
        delegationDepth: 0,
      })

      // 1. delegation.allow rejects unlisted role 'image-gen'
      const deniedRole = await service.callTool(
        { sessionId: 'root-0', cwd: workspace },
        'agent_spawn',
        { role: 'image-gen', prompt: 'draw something' },
      )
      assert.equal(deniedRole.isError, true)
      assert.match(JSON.stringify(deniedRole.result), /not permitted/i)

      // 2. Depth 0 -> Depth 1 allowed
      const d1 = await service.callTool(
        { sessionId: 'root-0', cwd: workspace },
        'agent_spawn',
        { role: 'orchestrator', prompt: 'level 1' },
      )
      assert.equal(d1.isError, undefined)
      const child1Id = (d1.result as { child_session_id: string }).child_session_id
      assert.equal(sessionMetaStore.getSessionMeta(child1Id)?.delegationDepth, 1)

      // 3. Depth 1 -> Depth 2 allowed
      const d2 = await service.callTool(
        { sessionId: child1Id, cwd: workspace },
        'agent_spawn',
        { role: 'orchestrator', prompt: 'level 2' },
      )
      assert.equal(d2.isError, undefined)
      const child2Id = (d2.result as { child_session_id: string }).child_session_id
      assert.equal(sessionMetaStore.getSessionMeta(child2Id)?.delegationDepth, 2)

      // 4. Depth 2 -> Depth 3 REJECTED!
      const d3 = await service.callTool(
        { sessionId: child2Id, cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'level 3 must fail' },
      )
      assert.equal(d3.isError, true)
      assert.match(JSON.stringify(d3.result), /depth limit/i)

      // 5. maxActiveChildren (2): root-0 already has 1 active child (child1Id). Spawn 2nd -> ok; 3rd -> rejected!
      const secondActive = await service.callTool(
        { sessionId: 'root-0', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'second active child' },
      )
      assert.equal(secondActive.isError, undefined)
      const secondChildId = (secondActive.result as { child_session_id: string }).child_session_id

      const thirdActive = await service.callTool(
        { sessionId: 'root-0', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'third active child must fail' },
      )
      assert.equal(thirdActive.isError, true)
      assert.match(JSON.stringify(thirdActive.result), /children limit/i)

      // Once secondChildId completes (becomes idle), spawning again succeeds!
      hostRuntime.pushAssistantReply(secondChildId, 'done')
      const afterComplete = await service.callTool(
        { sessionId: 'root-0', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'now allowed' },
      )
      assert.equal(afterComplete.isError, undefined)

      // 6. Ancestor cycle guard fails closed
      sessionMetaStore.set({
        sessionId: 'cyc-a',
        roleId: 'orchestrator',
        parentSessionId: 'cyc-b',
        cwd: workspace,
      })
      sessionMetaStore.set({
        sessionId: 'cyc-b',
        roleId: 'orchestrator',
        parentSessionId: 'cyc-a',
        cwd: workspace,
      })
      const cycRes = await service.callTool(
        { sessionId: 'cyc-a', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'cycle check' },
      )
      assert.equal(cycRes.isError, true)
      assert.match(JSON.stringify(cycRes.result), /cycle/i)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('rejects agent_send on one_shot child, allows on continuable child, and enforces cross-session ownership', async () => {
    const root = makeTempDir('metis-deleg-ownership-')
    try {
      const { workspace, hostRuntime, sessionMetaStore, service } = setupDelegationEnv(root)
      sessionMetaStore.set({
        sessionId: 'sess-A',
        roleId: 'default',
        cwd: workspace,
        engine: 'dsh',
        delegationDepth: 0,
      })
      sessionMetaStore.set({
        sessionId: 'sess-B',
        roleId: 'default',
        cwd: workspace,
        engine: 'dsh',
        delegationDepth: 0,
      })

      hostRuntime.onPrompt = (childId, text) => {
        hostRuntime.pushAssistantReply(childId, `Reply to: ${text}`)
      }

      // One-shot child rejects agent_send
      const oneShot = await service.callTool(
        { sessionId: 'sess-A', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'first', mode: 'one_shot', wait: true },
      )
      assert.equal(oneShot.isError, undefined)
      const oneShotId = (oneShot.result as { child_session_id: string }).child_session_id

      const sendToOneShot = await service.callTool(
        { sessionId: 'sess-A', cwd: workspace },
        'agent_send',
        { child_session_id: oneShotId, prompt: 'follow up' },
      )
      assert.equal(sendToOneShot.isError, true)
      assert.match(JSON.stringify(sendToOneShot.result), /one-shot/i)

      // Continuable child accepts agent_send with wait=true
      const cont = await service.callTool(
        { sessionId: 'sess-A', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'turn 1', mode: 'continuable', wait: true },
      )
      assert.equal(cont.isError, undefined)
      const contId = (cont.result as { child_session_id: string }).child_session_id
      assert.equal((cont.result as { reply: string }).reply, 'Reply to: turn 1')

      const followUp = await service.callTool(
        { sessionId: 'sess-A', cwd: workspace },
        'agent_send',
        { child_session_id: contId, prompt: 'turn 2', wait: true },
      )
      assert.equal(followUp.isError, undefined)
      assert.equal((followUp.result as { reply: string }).reply, 'Reply to: turn 2')

      // Cross-session ownership checks: sess-B CANNOT read, send, or cancel sess-A's child!
      const bStatus = await service.callTool(
        { sessionId: 'sess-B', cwd: workspace },
        'agent_status',
        { child_session_id: contId },
      )
      assert.equal(bStatus.isError, true)

      const bSend = await service.callTool(
        { sessionId: 'sess-B', cwd: workspace },
        'agent_send',
        { child_session_id: contId, prompt: 'hijack' },
      )
      assert.equal(bSend.isError, true)

      const bCancel = await service.callTool(
        { sessionId: 'sess-B', cwd: workspace },
        'agent_cancel',
        { child_session_id: contId },
      )
      assert.equal(bCancel.isError, true)

      // sess-B's list view sees 0 children; sess-A sees both children.
      const bList = await service.callTool(
        { sessionId: 'sess-B', cwd: workspace },
        'agent_status',
        {},
      )
      assert.equal((bList.result as { total: number }).total, 0)

      const aList = await service.callTool(
        { sessionId: 'sess-A', cwd: workspace },
        'agent_status',
        {},
      )
      assert.equal((aList.result as { total: number }).total, 2)

      // sess-A CAN cancel its own child
      const aCancel = await service.callTool(
        { sessionId: 'sess-A', cwd: workspace },
        'agent_cancel',
        { child_session_id: contId },
      )
      assert.equal(aCancel.isError, undefined)
      assert.equal((aCancel.result as { status: string }).status, 'cancelled')
      assert.equal(hostRuntime.sessions.get(contId)?.cancelled, true)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('rejects output_path traversal/secret and cwd escape upfront before creating child session', async () => {
    const root = makeTempDir('metis-deleg-sec-')
    try {
      const outside = join(root, 'outside')
      mkdirSync(outside, { recursive: true })
      const { workspace, roleRegistry, hostRuntime, sessionMetaStore, service } =
        setupDelegationEnv(root)
      registerUserImageGenRole(roleRegistry)
      roleRegistry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'writer-sec',
          name: 'Writer Sec',
          description: 'Workspace writer role for traversal/secret path tests',
          capabilities: ['fs.read', 'fs.write', 'agents.delegate'],
          permissions: {
            sandbox: 'workspace-write',
            defaults: { 'fs.read': 'allow', 'fs.write': 'allow' },
          },
          delegation: { allow: ['image-gen', 'explorer'], maxDepth: 1 },
          prompt: 'Write assets safely.',
        },
      })
      sessionMetaStore.set({
        sessionId: 'parent-sec',
        roleId: 'writer-sec',
        cwd: workspace,
        engine: 'dsh',
        delegationDepth: 0,
      })

      try {
        symlinkSync(outside, join(workspace, 'escape-link'))
      } catch {
        // Ignore if symlinks unavailable.
      }

      const badOutputs = [
        '../outside/evil.png',
        '.env',
        '.ssh/id_rsa',
        'keys/app.pem',
        ...(existsSync(join(workspace, 'escape-link')) ? ['escape-link/evil.png'] : []),
      ]

      for (const badOut of badOutputs) {
        const res = await service.callTool(
          { sessionId: 'parent-sec', cwd: workspace },
          'agent_spawn',
          {
            role: 'image-gen',
            prompt: 'generate image',
            output_path: badOut,
          },
        )
        assert.equal(res.isError, true, `expected rejection for output_path=${badOut}`)
      }

      // cwd outside workspace also rejected for workspace-write sandbox
      const badCwdRes = await service.callTool(
        { sessionId: 'parent-sec', cwd: workspace },
        'agent_spawn',
        {
          role: 'explorer',
          prompt: 'read outside',
          cwd: outside,
        },
      )
      assert.equal(badCwdRes.isError, true)

      // Zero child sessions were spawned for any invalid request!
      assert.equal(hostRuntime.createdRequests.length, 0)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('cancels child session cleanly on AbortSignal and timeout_ms during wait=true', async () => {
    const root = makeTempDir('metis-deleg-abort-timeout-')
    try {
      let fakeNow = 10_000
      const { workspace, hostRuntime, sessionMetaStore, service } = setupDelegationEnv(
        root,
        () => fakeNow,
      )
      sessionMetaStore.set({
        sessionId: 'parent-wait',
        roleId: 'default',
        cwd: workspace,
        engine: 'dsh',
        delegationDepth: 0,
      })

      // 1. AbortSignal cancels waiting child immediately
      const ac = new AbortController()
      hostRuntime.onGetEvents = () =>
        new Promise<HostSessionEventsResponse>(() => {
          // Intentionally never resolves to simulate long-running child turn.
        })

      setTimeout(() => ac.abort(), 25)
      const abortRes = await service.callTool(
        { sessionId: 'parent-wait', cwd: workspace, signal: ac.signal },
        'agent_spawn',
        {
          role: 'explorer',
          prompt: 'long task',
          wait: true,
          timeout_ms: 5_000,
        },
      )
      assert.equal(abortRes.isError, true)
      const abortPayload = abortRes.result as { child_session_id: string; status: string }
      assert.equal(abortPayload.status, 'cancelled')
      assert.equal(hostRuntime.sessions.get(abortPayload.child_session_id)?.cancelled, true)

      // 2. timeout_ms cancels child cleanly when injected clock advances past deadline
      hostRuntime.onGetEvents = async (input) => {
        fakeNow += 600
        return {
          sessionId: input.sessionId,
          protocol: 'dsh',
          events: [],
          lastSeq: 0,
          hasMore: false,
          state: 'running',
        }
      }

      const timeoutRes = await service.callTool(
        { sessionId: 'parent-wait', cwd: workspace },
        'agent_spawn',
        {
          role: 'explorer',
          prompt: 'slow task',
          wait: true,
          timeout_ms: 500,
        },
      )
      assert.equal(timeoutRes.isError, true)
      const timeoutPayload = timeoutRes.result as { child_session_id: string; status: string }
      assert.equal(timeoutPayload.status, 'timed_out')
      assert.equal(hostRuntime.sessions.get(timeoutPayload.child_session_id)?.cancelled, true)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('strictly caps wait=true reply and agent_status listing to <= 8.5 KiB JSON', async () => {
    const root = makeTempDir('metis-deleg-budget-')
    try {
      const { workspace, hostRuntime, sessionMetaStore, service } = setupDelegationEnv(root)
      sessionMetaStore.set({
        sessionId: 'parent-cap',
        roleId: 'default',
        cwd: workspace,
        engine: 'dsh',
        delegationDepth: 0,
      })

      hostRuntime.onPrompt = (childId) => {
        hostRuntime.pushAssistantReply(childId, 'X'.repeat(30_000))
      }

      const res = await service.callTool(
        { sessionId: 'parent-cap', cwd: workspace },
        'agent_spawn',
        {
          role: 'explorer',
          prompt: 'produce giant output',
          wait: true,
        },
      )
      assert.equal(res.isError, undefined)
      const serializedBytes = Buffer.byteLength(JSON.stringify(res.result), 'utf8')
      assert.ok(
        serializedBytes <= MAX_DELEGATION_JSON_BYTES,
        `agent_spawn wait result exceeded 8.5 KiB: ${serializedBytes} > ${MAX_DELEGATION_JSON_BYTES}`,
      )
      const payload = res.result as { truncated: boolean; reply: string }
      assert.equal(payload.truncated, true)
      assert.ok(payload.reply.includes('[truncated]'))
    } finally {
      safeRemoveTree(root)
    }
  })

  it('C1: enforces fs.write permission and $METIS_HOME exclusion on output_path across planner, default, unrestricted, and explicit-allow roles', async () => {
    const root = makeTempDir('metis-deleg-c1-')
    try {
      const fakeHome = join(root, 'fake-home')
      mkdirSync(join(fakeHome, '.metis', 'host'), { recursive: true })
      const { metisHome, workspace, roleRegistry, hostRuntime, sessionMetaStore, service } =
        setupDelegationEnv(root, { homeDir: fakeHome })
      registerUserImageGenRole(roleRegistry)

      roleRegistry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'unrestricted-writer',
          name: 'Unrestricted Writer',
          description: 'Unrestricted sandbox with fs.write allow',
          capabilities: ['fs.read', 'fs.write', 'agents.delegate'],
          permissions: {
            sandbox: 'unrestricted',
            defaults: { 'fs.read': 'allow', 'fs.write': 'allow' },
          },
          delegation: { allow: ['image-gen', 'explorer'], maxDepth: 1 },
          prompt: 'Unrestricted writer.',
        },
      })

      roleRegistry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'workspace-writer',
          name: 'Workspace Writer',
          description: 'Workspace-write with explicit fs.write allow',
          capabilities: ['fs.read', 'fs.write', 'agents.delegate'],
          permissions: {
            sandbox: 'workspace-write',
            defaults: { 'fs.read': 'allow', 'fs.write': 'allow' },
          },
          delegation: { allow: ['image-gen'], maxDepth: 1 },
          prompt: 'Workspace writer.',
        },
      })

      sessionMetaStore.set({ sessionId: 'sess-planner', roleId: 'planner', cwd: workspace, delegationDepth: 0 })
      sessionMetaStore.set({ sessionId: 'sess-default', roleId: 'default', cwd: workspace, delegationDepth: 0 })
      sessionMetaStore.set({
        sessionId: 'sess-unrestricted',
        roleId: 'unrestricted-writer',
        cwd: workspace,
        delegationDepth: 0,
      })
      sessionMetaStore.set({
        sessionId: 'sess-writer',
        roleId: 'workspace-writer',
        cwd: workspace,
        delegationDepth: 0,
      })

      // 1. planner (sandbox: read-only, denies src/**) rejected on src/app.ts
      const plannerDenied = await service.callTool(
        { sessionId: 'sess-planner', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'collect diagram', output_path: 'src/app.ts' },
      )
      assert.equal(plannerDenied.isError, true)

      // 2. default (fs.write: ask) rejected on src/app.ts
      const defaultDenied = await service.callTool(
        { sessionId: 'sess-default', cwd: workspace },
        'agent_spawn',
        { role: 'image-gen', prompt: 'draw', output_path: 'src/app.ts' },
      )
      assert.equal(defaultDenied.isError, true)

      // 3. unrestricted role rejected on ~/.metis/host/permissions.json and $METIS_HOME/host/permissions.json
      const homeMetisDenied = await service.callTool(
        { sessionId: 'sess-unrestricted', cwd: workspace },
        'agent_spawn',
        { role: 'image-gen', prompt: 'draw', output_path: '~/.metis/host/permissions.json' },
      )
      assert.equal(homeMetisDenied.isError, true)

      const envMetisDenied = await service.callTool(
        { sessionId: 'sess-unrestricted', cwd: workspace },
        'agent_spawn',
        {
          role: 'image-gen',
          prompt: 'draw',
          output_path: join(metisHome, 'host', 'permissions.json'),
        },
      )
      assert.equal(envMetisDenied.isError, true)

      // Zero child sessions created for any rejected attempt!
      assert.equal(hostRuntime.createdRequests.length, 0)

      // 4. Role with explicit fs.write: allow succeeds on in-workspace output_path
      const writerOk = await service.callTool(
        { sessionId: 'sess-writer', cwd: workspace },
        'agent_spawn',
        { role: 'image-gen', prompt: 'draw hero', output_path: 'assets/hero.png' },
      )
      assert.equal(writerOk.isError, undefined)
      assert.equal(hostRuntime.createdRequests.length, 1)

      // 5. planner with explicit .metis/plans/** & docs/** allow rules succeeds on docs/diagram.png and .metis/plans/spec.md
      const plannerDocsOk = await service.callTool(
        { sessionId: 'sess-planner', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'draft diagram', output_path: 'docs/diagram.png' },
      )
      assert.equal(plannerDocsOk.isError, undefined)
      assert.equal(hostRuntime.createdRequests.length, 2)

      const plannerPlansOk = await service.callTool(
        { sessionId: 'sess-planner', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'draft plan', output_path: '.metis/plans/spec.md' },
      )
      assert.equal(plannerPlansOk.isError, undefined)
      assert.equal(hostRuntime.createdRequests.length, 3)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('C2: enforces delegation boundaries across planner, default (all built-ins + user image-gen), and one_shot reviewer', async () => {
    const root = makeTempDir('metis-deleg-c2-')
    try {
      const { workspace, roleRegistry, hostRuntime, sessionMetaStore, service } =
        setupDelegationEnv(root)
      registerUserImageGenRole(roleRegistry)

      hostRuntime.onPrompt = (childId, text) => {
        hostRuntime.pushAssistantReply(childId, `Done: ${text}`)
      }

      // 1. Built-in planner has allow & allowedSubagents: ['explorer', 'reviewer']
      sessionMetaStore.set({
        sessionId: 'planner-root',
        roleId: 'planner',
        cwd: workspace,
        delegationDepth: 0,
      })

      for (const blocked of ['default', 'worker', 'router', 'image-gen'] as const) {
        const res = await service.callTool(
          { sessionId: 'planner-root', cwd: workspace },
          'agent_spawn',
          { role: blocked, prompt: `escalate to ${blocked}` },
        )
        assert.equal(res.isError, true, `expected planner to block delegation to ${blocked}`)
        assert.match(JSON.stringify(res.result), /not permitted/i)
      }
      assert.equal(hostRuntime.createdRequests.length, 0)

      const allowedExplorer = await service.callTool(
        { sessionId: 'planner-root', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'inspect docs', wait: true },
      )
      assert.equal(allowedExplorer.isError, undefined)

      // 2. reviewer is strictly one_shot read-only: even when mode='continuable' is requested,
      //    it clamps to one_shot and rejects agent_send!
      const reviewerSpawn = await service.callTool(
        { sessionId: 'planner-root', cwd: workspace },
        'agent_spawn',
        { role: 'reviewer', prompt: 'audit plan', mode: 'continuable', wait: true },
      )
      assert.equal(reviewerSpawn.isError, undefined)
      const reviewerPayload = reviewerSpawn.result as {
        child_session_id: string
        mode: string
        role: string
      }
      assert.equal(reviewerPayload.role, 'reviewer')
      assert.equal(reviewerPayload.mode, 'one_shot')
      const reviewerCreateReq = hostRuntime.createdRequests.at(-1)!
      assert.equal(reviewerCreateReq.subagentMode, 'one-shot')
      assert.equal(reviewerCreateReq.onAsk, 'deny')

      const sendToReviewer = await service.callTool(
        { sessionId: 'planner-root', cwd: workspace },
        'agent_send',
        { child_session_id: reviewerPayload.child_session_id, prompt: 'follow up' },
      )
      assert.equal(sendToReviewer.isError, true)
      assert.match(JSON.stringify(sendToReviewer.result), /one-shot/i)

      // 3. Built-in orchestrator (legacy alias 'default', allow: ['*']) can delegate to user image-gen
      //    AND all delegatable built-in roles, while chief (delegatable: false) is strictly blocked!
      sessionMetaStore.set({
        sessionId: 'default-root',
        roleId: 'default',
        cwd: workspace,
        engine: 'dsh',
        delegationDepth: 0,
      })
      for (const targetRole of ['image-gen', 'worker', 'reviewer', 'explorer', 'planner'] as const) {
        const res = await service.callTool(
          { sessionId: 'default-root', cwd: workspace },
          'agent_spawn',
          { role: targetRole, prompt: `run ${targetRole}`, wait: true },
        )
        assert.equal(res.isError, undefined, `expected orchestrator to delegate to ${targetRole}: ${JSON.stringify(res.result)}`)
      }
      for (const nonDelegatable of ['chief', 'router'] as const) {
        const blockedChief = await service.callTool(
          { sessionId: 'default-root', cwd: workspace },
          'agent_spawn',
          { role: nonDelegatable, prompt: `escalate to ${nonDelegatable}` },
        )
        assert.equal(blockedChief.isError, true, `expected ${nonDelegatable} to be non-delegatable`)
        assert.match(JSON.stringify(blockedChief.result), /non-delegatable/i)
      }
    } finally {
      safeRemoveTree(root)
    }
  })

  it('C4: enforces synchronous maxChildren reservation across concurrent spawns and cleans up orphaned child on sendPrompt failure', async () => {
    const root = makeTempDir('metis-deleg-c4-')
    try {
      const { workspace, roleRegistry, hostRuntime, sessionMetaStore, service } =
        setupDelegationEnv(root)

      roleRegistry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'single-child-parent',
          name: 'Single Child Parent',
          description: 'Allows at most 1 active child',
          capabilities: ['fs.read', 'agents.delegate'],
          permissions: { sandbox: 'workspace-write' },
          delegation: { allow: ['explorer'], maxDepth: 1, maxChildren: 1 },
          prompt: 'Delegate one child at a time.',
        },
      })

      sessionMetaStore.set({
        sessionId: 'parent-race',
        roleId: 'single-child-parent',
        cwd: workspace,
        delegationDepth: 0,
      })

      // Add slight async delay in createSession so Promise.all races without synchronous reservation.
      hostRuntime.onCreateSession = async () => {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 15))
      }

      const [r1, r2, r3] = await Promise.all([
        service.callTool({ sessionId: 'parent-race', cwd: workspace }, 'agent_spawn', {
          role: 'explorer',
          prompt: 'task 1',
        }),
        service.callTool({ sessionId: 'parent-race', cwd: workspace }, 'agent_spawn', {
          role: 'explorer',
          prompt: 'task 2',
        }),
        service.callTool({ sessionId: 'parent-race', cwd: workspace }, 'agent_spawn', {
          role: 'explorer',
          prompt: 'task 3',
        }),
      ])

      const results = [r1, r2, r3]
      const successes = results.filter((r) => !r.isError)
      const failures = results.filter((r) => r.isError === true)
      assert.equal(successes.length, 1, 'strictly 1 concurrent spawn should succeed')
      assert.equal(failures.length, 2, 'other 2 concurrent spawns must be rejected')
      assert.equal(hostRuntime.createdRequests.length, 1)

      // Test orphan cleanup when sendPrompt throws after createSession
      const activeId = (successes[0]!.result as { child_session_id: string }).child_session_id
      hostRuntime.pushAssistantReply(activeId, 'finished')

      hostRuntime.onCreateSession = undefined
      hostRuntime.onPrompt = () => {
        throw new Error('simulated sendPrompt transport failure')
      }

      const failedPromptRes = await service.callTool(
        { sessionId: 'parent-race', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'will fail on sendPrompt' },
      )
      assert.equal(failedPromptRes.isError, true)
      assert.match(JSON.stringify(failedPromptRes.result), /sendPrompt transport failure/)
      assert.equal(hostRuntime.deletedSessionIds.length, 1)
      const orphanId = hostRuntime.deletedSessionIds[0]!
      assert.equal(hostRuntime.sessions.has(orphanId), false)

      // Slot was released cleanly: next spawn succeeds once sendPrompt recovers!
      hostRuntime.onPrompt = undefined
      const recoveryRes = await service.callTool(
        { sessionId: 'parent-race', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'recovered task' },
      )
      assert.equal(recoveryRes.isError, undefined)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('M3: does not exit early on initial user_message while state is idle, waits for running -> assistant_message -> turn_complete', async () => {
    const root = makeTempDir('metis-deleg-m3-')
    try {
      const { workspace, hostRuntime, sessionMetaStore, service } = setupDelegationEnv(root)
      sessionMetaStore.set({
        sessionId: 'parent-dsh-m3',
        roleId: 'default',
        cwd: workspace,
        engine: 'dsh',
        delegationDepth: 0,
      })

      let pollCount = 0
      hostRuntime.onGetEvents = async (input) => {
        pollCount += 1
        if (pollCount === 1) {
          // DSH emits user_message while session state is still idle before agent loop transitions to running.
          return {
            sessionId: input.sessionId,
            protocol: 'dsh',
            events: [
              {
                kind: 'user_message',
                seq: 1,
                sessionId: input.sessionId,
                protocol: 'dsh',
                timestampMs: 1000,
                text: 'inspect repo',
              },
            ],
            lastSeq: 1,
            hasMore: false,
            state: 'idle',
          }
        }
        if (pollCount === 2) {
          return {
            sessionId: input.sessionId,
            protocol: 'dsh',
            events: [
              {
                kind: 'state_change',
                seq: 2,
                sessionId: input.sessionId,
                protocol: 'dsh',
                timestampMs: 1010,
                state: 'running',
              },
            ],
            lastSeq: 2,
            hasMore: false,
            state: 'running',
          }
        }
        return {
          sessionId: input.sessionId,
          protocol: 'dsh',
          events: [
            {
              kind: 'assistant_message',
              seq: 3,
              sessionId: input.sessionId,
              protocol: 'dsh',
              timestampMs: 1020,
              text: 'Final verified analysis from DSH child.',
            },
            {
              kind: 'turn_complete',
              seq: 4,
              sessionId: input.sessionId,
              protocol: 'dsh',
              timestampMs: 1030,
              stopReason: 'end_turn',
            },
          ],
          lastSeq: 4,
          hasMore: false,
          state: 'idle',
        }
      }

      const res = await service.callTool(
        { sessionId: 'parent-dsh-m3', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'inspect repo', wait: true, timeout_ms: 2_000 },
      )
      assert.equal(res.isError, undefined)
      const payload = res.result as { status: string; reply: string }
      assert.equal(payload.status, 'completed')
      assert.equal(payload.reply, 'Final verified analysis from DSH child.')
      assert.equal(pollCount, 3)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('M5: enforces ancestor maxDepth ceiling and fails closed when sessionMetaStore lacks entry for a subagent', async () => {
    const root = makeTempDir('metis-deleg-m5-')
    try {
      const { workspace, roleRegistry, hostRuntime, sessionMetaStore, service } =
        setupDelegationEnv(root)

      roleRegistry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'root-max1',
          name: 'Root Max 1',
          description: 'Root role capped at maxDepth 1',
          capabilities: ['fs.read', 'agents.delegate'],
          permissions: { sandbox: 'workspace-write' },
          delegation: { allow: ['deep-child'], maxDepth: 1 },
          prompt: 'Root.',
        },
      })

      roleRegistry.saveRole({
        spec: {
          schemaVersion: 1,
          id: 'deep-child',
          name: 'Deep Child',
          description: 'Child role claiming maxDepth 3',
          capabilities: ['fs.read', 'agents.delegate'],
          permissions: { sandbox: 'workspace-write' },
          delegation: { allow: ['explorer'], maxDepth: 3 },
          prompt: 'Child.',
        },
      })

      sessionMetaStore.set({
        sessionId: 'root-sess',
        roleId: 'root-max1',
        cwd: workspace,
        delegationDepth: 0,
      })

      // 1. Root (maxDepth: 1) spawns deep-child (maxDepth: 3) -> depth 1 succeeds
      const depth1Res = await service.callTool(
        { sessionId: 'root-sess', cwd: workspace },
        'agent_spawn',
        { role: 'deep-child', prompt: 'run depth 1' },
      )
      assert.equal(depth1Res.isError, undefined)
      const child1Id = (depth1Res.result as { child_session_id: string }).child_session_id

      // 2. deep-child tries to spawn depth 2 -> BLOCKED by ancestor root-max1 ceiling (maxDepth 1)!
      const depth2Res = await service.callTool(
        { sessionId: child1Id, cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'attempt depth 2 bypass' },
      )
      assert.equal(depth2Res.isError, true)
      assert.match(JSON.stringify(depth2Res.result), /depth limit/i)

      // 3. Missing sessionMetaStore entry for a subagent summary lacking verifiable roleId/delegationDepth FAILS CLOSED
      hostRuntime.onGetSummary = async (sessionId) => {
        if (sessionId === 'untracked-subagent-bad') {
          return {
            sessionId,
            engineId: 'dsh',
            provider: 'dsh',
            protocol: 'dsh',
            cwd: workspace,
            state: 'running',
            archived: false,
            origin: 'subagent',
            // roleId & delegationDepth intentionally missing
            capabilities: DEFAULT_HOST_RUNTIME_CAPABILITIES,
          }
        }
        if (sessionId === 'untracked-subagent-recovered') {
          return {
            sessionId,
            engineId: 'dsh',
            provider: 'dsh',
            protocol: 'dsh',
            cwd: workspace,
            state: 'running',
            archived: false,
            origin: 'subagent',
            parentSessionId: 'root-sess',
            roleId: 'deep-child',
            delegationDepth: 1,
            capabilities: DEFAULT_HOST_RUNTIME_CAPABILITIES,
          }
        }
        return hostRuntime.sessions.get(sessionId)?.summary ?? null
      }

      const failClosedRes = await service.callTool(
        { sessionId: 'untracked-subagent-bad', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'should fail closed' },
      )
      assert.equal(failClosedRes.isError, true)
      assert.match(JSON.stringify(failClosedRes.result), /subagent metadata/i)

      // 4. Recovered subagent with valid summary STILL inherits ancestor maxDepth: 1 ceiling
      const recoveredBlocked = await service.callTool(
        { sessionId: 'untracked-subagent-recovered', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'blocked by recovered ancestor ceiling' },
      )
      assert.equal(recoveredBlocked.isError, true)
      assert.match(JSON.stringify(recoveredBlocked.result), /depth limit/i)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('m2: forgetSession removes tracked child records and bounded trackedChildren evicts oldest completed entries', async () => {
    const root = makeTempDir('metis-deleg-m2-')
    try {
      const workspace = join(root, 'workspace')
      const metisHome = join(root, 'metis-home')
      mkdirSync(workspace, { recursive: true })

      const roleRegistry = new MetisRoleRegistry({
        rolesDir: join(metisHome, 'roles'),
        hostConfigDir: join(metisHome, 'host'),
      })
      const fileArtifactStore = new MetisFileArtifactStore({ metisHome })
      const hostRuntime = new MockHostRuntime()
      hostRuntime.onPrompt = (childId) => {
        hostRuntime.pushAssistantReply(childId, `done ${childId}`)
      }

      // Store that does NOT persist delegated child metas so trackedChildren is the sole owner of child records.
      const parentOnlyMetaStore: DelegationSessionMetaStoreLike = {
        getSessionMeta: (id) =>
          id === 'parent-m2'
            ? { sessionId: 'parent-m2', roleId: 'default', cwd: workspace, delegationDepth: 0 }
            : undefined,
        listChildSessions: () => [],
      }

      const service = new MetisDelegationService({
        hostRuntime,
        roleRegistry,
        sessionMetaStore: parentOnlyMetaStore,
        fileArtifactStore,
        maxTrackedChildren: 2,
        pollWaitMs: 20,
      })

      const c1 = await service.callTool(
        { sessionId: 'parent-m2', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'one', wait: true },
      )
      const c2 = await service.callTool(
        { sessionId: 'parent-m2', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'two', wait: true },
      )
      const c3 = await service.callTool(
        { sessionId: 'parent-m2', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'three', wait: true },
      )
      const id1 = (c1.result as { child_session_id: string }).child_session_id
      const id2 = (c2.result as { child_session_id: string }).child_session_id
      const id3 = (c3.result as { child_session_id: string }).child_session_id

      // Capacity is 2, so oldest completed entry (id1) was evicted FIFO while id2 & id3 remain.
      const listBeforeForget = await service.callTool(
        { sessionId: 'parent-m2', cwd: workspace },
        'agent_status',
        {},
      )
      const remainingIds = (
        listBeforeForget.result as { children: Array<{ child_session_id: string }> }
      ).children.map((c) => c.child_session_id)
      assert.deepEqual(remainingIds, [id2, id3])
      assert.equal(remainingIds.includes(id1), false)

      // forgetSession(parentId) removes all tracked children owned by parent-m2.
      service.forgetSession('parent-m2')
      const listAfterForget = await service.callTool(
        { sessionId: 'parent-m2', cwd: workspace },
        'agent_status',
        {},
      )
      assert.equal((listAfterForget.result as { total: number }).total, 0)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('ADR 0013: forwards target role runtime.preferredModel and runtime.effort as reasoningEffort on agent_spawn', async () => {
    const root = makeTempDir('metis-deleg-effort-')
    try {
      const { workspace, roleRegistry, hostRuntime, sessionMetaStore, service } =
        setupDelegationEnv(root)
      roleRegistry.saveRole({
        patch: {
          schemaVersion: 1,
          id: 'explorer',
          extendsBuiltin: true,
          runtime: {
            preferredModel: 'gemini-3-flash',
            effort: 'low',
          },
        },
      })
      sessionMetaStore.set({
        sessionId: 'orch-root',
        roleId: 'orchestrator',
        cwd: workspace,
        engine: 'acp:agy',
        delegationDepth: 0,
      })
      hostRuntime.onPrompt = (childId) => {
        hostRuntime.pushAssistantReply(childId, 'Inspected cleanly.')
      }

      const res = await service.callTool(
        { sessionId: 'orch-root', cwd: workspace },
        'agent_spawn',
        { role: 'explorer', prompt: 'Inspect src/', wait: true },
      )
      assert.equal(res.isError, undefined)
      const createdReq = hostRuntime.createdRequests.at(-1)!
      assert.equal(createdReq.roleId, 'explorer')
      assert.equal(createdReq.model, 'gemini-3-flash')
      assert.equal(createdReq.reasoningEffort, 'low')
    } finally {
      safeRemoveTree(root)
    }
  })
})
