import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  PERSISTED_PROMPT_IMAGE_ATTACHMENT_LIMITS,
  PROMPT_IMAGE_ATTACHMENT_LIMITS,
  parseMetisPromptImageAttachments,
} from '../dist/index.js'

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

describe('parseMetisPromptImageAttachments', () => {
  it('accepts absent/empty lists and normalizes valid image attachments', () => {
    assert.deepEqual(parseMetisPromptImageAttachments(undefined), {
      ok: true,
      attachments: [],
    })
    assert.deepEqual(parseMetisPromptImageAttachments([]), {
      ok: true,
      attachments: [],
    })
    const parsed = parseMetisPromptImageAttachments([
      {
        type: 'image',
        mediaType: 'image/jpg',
        data: ` ${PNG_1X1_BASE64} `,
        name: '  shot.png  ',
      },
    ])
    assert.equal(parsed.ok, true)
    if (!parsed.ok) return
    assert.equal(parsed.attachments.length, 1)
    assert.equal(parsed.attachments[0]!.mediaType, 'image/jpeg')
    assert.equal(parsed.attachments[0]!.data, PNG_1X1_BASE64)
    assert.equal(parsed.attachments[0]!.name, 'shot.png')
  })

  it('fails closed on non-image types, unsupported MIME, malformed base64, and overruns', () => {
    const nonArray = parseMetisPromptImageAttachments({ type: 'image' })
    assert.equal(nonArray.ok, false)

    const fileAttachment = parseMetisPromptImageAttachments([
      { type: 'file', mediaType: 'text/plain', data: 'aGVsbG8=' },
    ])
    assert.equal(fileAttachment.ok, false)

    const svg = parseMetisPromptImageAttachments([
      { type: 'image', mediaType: 'image/svg+xml', data: PNG_1X1_BASE64 },
    ])
    assert.equal(svg.ok, false)
    if (!svg.ok) assert.match(svg.error, /不支持的图片格式/)

    const badBase64 = parseMetisPromptImageAttachments([
      { type: 'image', mediaType: 'image/png', data: 'not base64 !!' },
    ])
    assert.equal(badBase64.ok, false)

    const tooMany = parseMetisPromptImageAttachments(
      Array.from({ length: 2 }, () => ({
        type: 'image',
        mediaType: 'image/png',
        data: PNG_1X1_BASE64,
      })),
      { maxImages: 1, maxImageBytes: 1024, maxTotalBytes: 2048 },
    )
    assert.equal(tooMany.ok, false)
    if (!tooMany.ok) assert.match(tooMany.error, /最多附加 1 张图片/)

    const tooLarge = parseMetisPromptImageAttachments(
      [{ type: 'image', mediaType: 'image/png', data: PNG_1X1_BASE64 }],
      { maxImages: 1, maxImageBytes: 10, maxTotalBytes: 100 },
    )
    assert.equal(tooLarge.ok, false)
    if (!tooLarge.ok) assert.match(tooLarge.error, /大小上限/)

    const totalOverrun = parseMetisPromptImageAttachments(
      [
        { type: 'image', mediaType: 'image/png', data: PNG_1X1_BASE64 },
        { type: 'image', mediaType: 'image/png', data: PNG_1X1_BASE64 },
      ],
      { maxImages: 2, maxImageBytes: 1024, maxTotalBytes: 100 },
    )
    assert.equal(totalOverrun.ok, false)
    if (!totalOverrun.ok) assert.match(totalOverrun.error, /总大小超过上限/)
  })

  it('enforces the shared Work image budget and persisted history caps', () => {
    assert.equal(PROMPT_IMAGE_ATTACHMENT_LIMITS.maxImages, 4)
    assert.ok(
      PERSISTED_PROMPT_IMAGE_ATTACHMENT_LIMITS.maxImages >
        PROMPT_IMAGE_ATTACHMENT_LIMITS.maxImages,
    )
    assert.ok(
      PROMPT_IMAGE_ATTACHMENT_LIMITS.maxTotalBytes <=
        PROMPT_IMAGE_ATTACHMENT_LIMITS.maxImages *
          PROMPT_IMAGE_ATTACHMENT_LIMITS.maxImageBytes,
    )
    const five = parseMetisPromptImageAttachments(
      Array.from({ length: 5 }, () => ({
        type: 'image',
        mediaType: 'image/png',
        data: PNG_1X1_BASE64,
      })),
    )
    assert.equal(five.ok, false)
  })
})
