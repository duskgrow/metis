import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  METIS_WORK_ROUTES,
  type HostCreateSessionRequest,
  type HostCreateSessionResponse,
  type HostSessionPromptRequest,
  type HostSessionPromptResponse,
  type SidecarAskResponse,
  type SidecarThreadDetailResponse,
  type WorkDispatchResponse,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import type {
  FastAskRequest,
  FastAskResult,
  FastDecisionPort,
} from '../src/fast-decision-service.ts'
import {
  MetisWorkService,
  createWorkFetchHandler,
  type MetisWorkHostRuntimeLike,
} from '../src/work-http.ts'

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function makeDispatchHostRuntime(prompts: HostSessionPromptRequest[]): MetisWorkHostRuntimeLike {
  let seq = 0
  return {
    async createSession(
      req: HostCreateSessionRequest,
    ): Promise<HostCreateSessionResponse> {
      seq += 1
      return { ok: true, sessionId: `sess-image-${seq}-${req.roleId ?? 'role'}` }
    },
    async sendPrompt(
      req: HostSessionPromptRequest,
    ): Promise<HostSessionPromptResponse> {
      prompts.push(req)
      return { ok: true, accepted: true, sessionId: req.sessionId }
    },
    async listSessions() {
      return { ok: true, sessions: [] }
    },
  }
}

describe('Work image attachments for dispatch and Sidecar Ask', () => {
  it('forwards valid image attachments to the dispatched session prompt and rejects invalid payloads before side effects', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-image-dispatch-'))
    const metisHome = join(tempDir, 'metis-home')
    const repoDir = join(tempDir, 'repo')
    mkdirSync(repoDir, { recursive: true })
    const prompts: HostSessionPromptRequest[] = []
    const workService = new MetisWorkService({
      metisHome,
      hostRuntime: makeDispatchHostRuntime(prompts),
      listRegisteredWorkspaces: () => [repoDir],
    })
    const handler = createWorkFetchHandler(workService)

    try {
      const okRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.dispatch}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: '按截图修复布局偏移',
            prompt: '请查看截图并修复布局偏移',
            cwd: repoDir,
            attachments: [
              {
                type: 'image',
                mediaType: 'image/png',
                data: PNG_1X1_BASE64,
                name: 'shot.png',
              },
            ],
          }),
        }),
      )
      assert.equal(okRes.status, 201)
      const okBody = (await okRes.json()) as WorkDispatchResponse
      assert.equal(okBody.ok, true)
      assert.equal(prompts.length, 1)
      assert.equal(prompts[0]!.sessionId, okBody.sessionId)
      assert.equal(prompts[0]!.text, '请查看截图并修复布局偏移')
      assert.deepEqual(prompts[0]!.attachments, [
        {
          type: 'image',
          mediaType: 'image/png',
          data: PNG_1X1_BASE64,
          name: 'shot.png',
        },
      ])

      // Bodies above the 2 MiB default Work cap must be accepted on multimodal routes.
      const largeBase64 = Buffer.alloc(1_600_000, 1).toString('base64')
      const largeRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.dispatch}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: '大图派发',
            prompt: '请查看大图',
            cwd: repoDir,
            attachments: [
              {
                type: 'image',
                mediaType: 'image/png',
                data: largeBase64,
                name: 'large.png',
              },
            ],
          }),
        }),
      )
      assert.equal(largeRes.status, 201)
      assert.equal(prompts.length, 2)
      assert.equal(prompts[1]!.attachments?.[0]?.data.length, largeBase64.length)

      const beforePrompts = prompts.length
      for (const badAttachments of [
        'not-an-array',
        [{ type: 'image', mediaType: 'image/svg+xml', data: PNG_1X1_BASE64 }],
        [{ type: 'file', mediaType: 'text/plain', data: 'aGVsbG8=' }],
        Array.from({ length: 5 }, () => ({
          type: 'image',
          mediaType: 'image/png',
          data: PNG_1X1_BASE64,
        })),
      ]) {
        const badRes = await handler(
          new Request(`http://127.0.0.1${METIS_WORK_ROUTES.dispatch}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              title: '非法附件派发',
              prompt: 'should fail',
              cwd: repoDir,
              attachments: badAttachments,
            }),
          }),
        )
        assert.equal(badRes.status, 400)
        const badBody = (await badRes.json()) as { ok: boolean; code: string }
        assert.equal(badBody.ok, false)
        assert.equal(badBody.code, 'ERR_INVALID_INPUT')
      }
      assert.equal(prompts.length, beforePrompts)
    } finally {
      await workService.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('passes validated Sidecar Ask image attachments to a custom sidecarAskRunner', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-image-runner-'))
    const metisHome = join(tempDir, 'metis-home')
    let capturedAttachments: unknown
    const workService = new MetisWorkService({
      metisHome,
      sidecarAskRunner: async (ctx) => {
        capturedAttachments = ctx.attachments
        return { contentMd: 'runner answer', modelLabel: 'mock-runner' }
      },
    })
    const handler = createWorkFetchHandler(workService)
    try {
      const res = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.sidecarAsk}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            question: '看看这张图',
            attachments: [
              {
                type: 'image',
                mediaType: 'image/png',
                data: PNG_1X1_BASE64,
                name: 'dot.png',
              },
            ],
          }),
        }),
      )
      assert.equal(res.status, 202)
      await new Promise((resolve) => setTimeout(resolve, 10))
      assert.deepEqual(capturedAttachments, [
        {
          type: 'image',
          mediaType: 'image/png',
          data: PNG_1X1_BASE64,
          name: 'dot.png',
        },
      ])
    } finally {
      await workService.dispose()
      safeRemoveTree(tempDir)
    }
  })

  it('persists Sidecar Ask image attachments in user message meta and forwards them to fast-decision vision requests', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'metis-work-image-sidecar-'))
    const metisHome = join(tempDir, 'metis-home')
    let capturedAsk: FastAskRequest | null = null
    const fastDecision: FastDecisionPort = {
      getConfig: () => {
        throw new Error('unused')
      },
      saveConfig: () => {
        throw new Error('unused')
      },
      getStatus: () => {
        throw new Error('unused')
      },
      isDecisionEnabled: () => false,
      isAskDisabled: () => false,
      suggestFastSlots: async () => {
        throw new Error('unused')
      },
      classifyIntake: async () => {
        throw new Error('unused')
      },
      toIntakeClassifier: () => async () => ({ decision: 'distinct' }),
      streamAsk: async (
        req: FastAskRequest,
        onDelta: (delta: string) => void,
      ): Promise<FastAskResult> => {
        capturedAsk = req
        onDelta('图中是一个单像素点。')
        return {
          contentMd: '图中是一个单像素点。',
          modelLabel: 'mock-vision',
          tier: 'local',
          latencyMs: 3,
        }
      },
    }
    const workService = new MetisWorkService({
      metisHome,
      fastDecisionService: fastDecision,
    })
    const handler = createWorkFetchHandler(workService)

    try {
      const askRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.sidecarAsk}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            question: '这张图里有什么？',
            attachments: [
              {
                type: 'image',
                mediaType: 'image/png',
                data: PNG_1X1_BASE64,
                name: 'dot.png',
              },
            ],
          }),
        }),
      )
      assert.equal(askRes.status, 202)
      const askBody = (await askRes.json()) as SidecarAskResponse
      assert.equal(askBody.ok, true)
      assert.deepEqual(askBody.userMessage.meta.attachments, [
        {
          type: 'image',
          mediaType: 'image/png',
          data: PNG_1X1_BASE64,
          name: 'dot.png',
        },
      ])

      // Wait for the mocked stream turn to complete.
      const deadline = Date.now() + 1000
      let detail: SidecarThreadDetailResponse | undefined
      while (Date.now() < deadline) {
        const threadRes = await handler(
          new Request(
            `http://127.0.0.1${METIS_WORK_ROUTES.sidecarThread}?id=${encodeURIComponent(askBody.thread.id)}`,
          ),
        )
        detail = (await threadRes.json()) as SidecarThreadDetailResponse
        const assistant = detail.messages.find((m) => m.id === askBody.assistantMessageId)
        if (assistant?.meta.status === 'completed') break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.ok(detail)
      const persistedUser = detail.messages.find((m) => m.id === askBody.userMessage.id)
      assert.deepEqual(persistedUser?.meta.attachments, askBody.userMessage.meta.attachments)
      const assistant = detail.messages.find((m) => m.id === askBody.assistantMessageId)
      assert.equal(assistant?.contentMd, '图中是一个单像素点。')

      assert.ok(capturedAsk)
      assert.deepEqual((capturedAsk as FastAskRequest).images, [
        {
          mediaType: 'image/png',
          dataBase64: PNG_1X1_BASE64,
          name: 'dot.png',
        },
      ])

      const badRes = await handler(
        new Request(`http://127.0.0.1${METIS_WORK_ROUTES.sidecarAsk}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            question: '坏图片',
            attachments: [
              { type: 'image', mediaType: 'image/gif', data: '!!!invalid!!!' },
            ],
          }),
        }),
      )
      assert.equal(badRes.status, 400)
      const badBody = (await badRes.json()) as { ok: boolean; code: string }
      assert.equal(badBody.code, 'ERR_INVALID_INPUT')
    } finally {
      await workService.dispose()
      safeRemoveTree(tempDir)
    }
  })
})
