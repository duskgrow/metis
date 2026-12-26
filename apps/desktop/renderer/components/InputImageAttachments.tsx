import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { ImagePlus, X } from 'lucide-react'
import {
  METIS_PROMPT_IMAGE_MEDIA_TYPES,
  PERSISTED_PROMPT_IMAGE_ATTACHMENT_LIMITS,
  PROMPT_IMAGE_ATTACHMENT_LIMITS,
  parseMetisPromptImageAttachments,
  type MetisPromptImageAttachment,
} from '@metis/protocol/runtime'
import type {
  ComposerAttachment,
  SessionImageLimits,
} from '../bridge/types'
import {
  buildSafeImageDataUrl,
  extractClipboardFiles,
  isImageMediaType,
  normalizeMediaType,
  prepareMediaAttachmentsFromFiles,
} from '../bridge/media-attachments'
import { ImageLightbox, type LightboxImage } from './MediaAttachments'

/** Shared image budget for Work quick-summon dispatch / Sidecar Ask inputs. */
export const WORK_IMAGE_ATTACHMENT_LIMITS: SessionImageLimits = {
  maxImageBytes: PROMPT_IMAGE_ATTACHMENT_LIMITS.maxImageBytes,
  maxImagesPerMessage: PROMPT_IMAGE_ATTACHMENT_LIMITS.maxImages,
  maxMessageImageBytes: PROMPT_IMAGE_ATTACHMENT_LIMITS.maxTotalBytes,
  mediaTypes: [...METIS_PROMPT_IMAGE_MEDIA_TYPES],
}

export const IMAGE_ATTACHMENT_ACCEPT = METIS_PROMPT_IMAGE_MEDIA_TYPES.join(',')

const IMAGE_ONLY_ERROR = '仅支持图片（PNG / JPEG / WebP / GIF）'

export interface ClipboardLike {
  readonly items?: ArrayLike<{
    readonly kind?: string
    getAsFile(): File | null
  } | null> | null
  readonly files?: ArrayLike<File | null> | null
}

function filterImageFiles(files: readonly File[]): File[] {
  return files.filter((file) => {
    if (!file) return false
    const mediaType = normalizeMediaType(file.type, file.name)
    return isImageMediaType(mediaType)
  })
}

export function extractImageFilesFromClipboard(
  clipboardData: ClipboardLike | null | undefined,
): File[] {
  if (!clipboardData) return []
  return filterImageFiles(extractClipboardFiles(clipboardData))
}

export function extractImageFilesFromDataTransfer(
  dataTransfer: {
    readonly files?: ArrayLike<File | null | undefined> | null
  } | null | undefined,
): File[] {
  if (!dataTransfer?.files) return []
  const files: File[] = []
  for (let i = 0; i < dataTransfer.files.length; i += 1) {
    const file = dataTransfer.files[i]
    if (file) files.push(file)
  }
  return filterImageFiles(files)
}

export function composerAttachmentToPromptImage(
  att: ComposerAttachment,
): MetisPromptImageAttachment | null {
  if (att.kind !== 'image' || !att.dataBase64) return null
  const mediaType = (att.mediaType || 'image/png').split(';')[0]!.trim().toLowerCase()
  const allowed = METIS_PROMPT_IMAGE_MEDIA_TYPES as readonly string[]
  if (!allowed.includes(mediaType)) return null
  const name = att.fileName ?? att.label
  return {
    type: 'image',
    mediaType,
    data: att.dataBase64,
    ...(name ? { name } : {}),
  }
}

export function composerAttachmentsToPromptImages(
  attachments: readonly ComposerAttachment[],
): MetisPromptImageAttachment[] {
  const out: MetisPromptImageAttachment[] = []
  for (const att of attachments) {
    const image = composerAttachmentToPromptImage(att)
    if (image) out.push(image)
  }
  return out
}

function decodedBase64Bytes(raw: string): number {
  return Math.floor((raw.replace(/=+$/, '').length * 3) / 4)
}

export function parseMessageImageAttachments(
  meta: Readonly<Record<string, unknown>> | null | undefined,
): readonly MetisPromptImageAttachment[] {
  if (!meta || typeof meta !== 'object') return []
  const raw = (meta as Record<string, unknown>).attachments
  if (!Array.isArray(raw) || raw.length === 0) return []
  const out: MetisPromptImageAttachment[] = []
  let totalBytes = 0
  for (const entry of raw) {
    if (out.length >= PERSISTED_PROMPT_IMAGE_ATTACHMENT_LIMITS.maxImages) break
    const remainingBytes =
      PERSISTED_PROMPT_IMAGE_ATTACHMENT_LIMITS.maxTotalBytes - totalBytes
    if (remainingBytes <= 0) break
    const parsed = parseMetisPromptImageAttachments([entry], {
      ...PERSISTED_PROMPT_IMAGE_ATTACHMENT_LIMITS,
      maxTotalBytes: remainingBytes,
    })
    if (parsed.ok && parsed.attachments.length > 0) {
      out.push(...parsed.attachments)
      for (const att of parsed.attachments) {
        totalBytes += decodedBase64Bytes(att.data)
      }
    }
  }
  return out
}

export interface UseInputImageAttachmentsOptions {
  readonly disabled?: boolean
}

export interface UseInputImageAttachmentsResult {
  readonly attachments: readonly ComposerAttachment[]
  readonly error: string | null
  readonly busy: boolean
  readonly addFiles: (files: readonly File[]) => Promise<void>
  readonly removeAttachment: (id: string) => void
  readonly clearAttachments: () => void
  readonly setError: (message: string | null) => void
  readonly toPromptAttachments: () => MetisPromptImageAttachment[]
}

/**
 * Shared image attachment state for lightweight Work inputs (QuickSummonBar /
 * SidecarAskPane). Reuses the designed composer's media preparation pipeline
 * (`prepareMediaAttachmentsFromFiles` + safe preview data URLs) with the
 * bounded Work image budget so payloads stay inside the multimodal route cap.
 */
export function useInputImageAttachments(
  options: UseInputImageAttachmentsOptions = {},
): UseInputImageAttachmentsResult {
  const disabled = options.disabled === true
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<boolean>(false)
  const attachmentsRef = useRef<ComposerAttachment[]>([])
  const generationRef = useRef<number>(0)
  const inflightRef = useRef<number>(0)
  const queueRef = useRef<Promise<void>>(Promise.resolve())
  const mountedRef = useRef<boolean>(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const commit = useCallback((next: ComposerAttachment[]) => {
    attachmentsRef.current = next
    if (mountedRef.current) setAttachments(next)
  }, [])

  const addFiles = useCallback(
    (files: readonly File[]): Promise<void> => {
      if (disabled || files.length === 0) return Promise.resolve()
      const imageFiles = filterImageFiles(files)
      if (imageFiles.length === 0) {
        if (mountedRef.current) setError(IMAGE_ONLY_ERROR)
        return Promise.resolve()
      }
      const generation = generationRef.current
      inflightRef.current += 1
      if (mountedRef.current) setBusy(true)
      const run = async (): Promise<void> => {
        try {
          if (generation !== generationRef.current) return
          const result = await prepareMediaAttachmentsFromFiles(imageFiles, {
            existingAttachments: attachmentsRef.current,
            imageLimits: WORK_IMAGE_ATTACHMENT_LIMITS,
            allowNonImageFiles: false,
            disallowNonImageReason: IMAGE_ONLY_ERROR,
          })
          if (generation !== generationRef.current) return
          if (result.added.length > 0) {
            commit([...attachmentsRef.current, ...result.added])
          }
          if (mountedRef.current) {
            setError(result.errors.length > 0 ? result.errors[0]! : null)
          }
        } catch {
          if (mountedRef.current && generation === generationRef.current) {
            setError('读取图片失败，请重新选择图片')
          }
        } finally {
          inflightRef.current = Math.max(0, inflightRef.current - 1)
          if (inflightRef.current === 0 && mountedRef.current) {
            setBusy(false)
          }
        }
      }
      const next = queueRef.current.then(run, run)
      queueRef.current = next.catch(() => {})
      return next
    },
    [commit, disabled],
  )

  const removeAttachment = useCallback(
    (id: string) => {
      commit(attachmentsRef.current.filter((att) => att.id !== id))
      if (mountedRef.current) setError(null)
    },
    [commit],
  )

  const clearAttachments = useCallback(() => {
    generationRef.current += 1
    commit([])
    if (mountedRef.current) setError(null)
  }, [commit])

  const toPromptAttachments = useCallback(
    (): MetisPromptImageAttachment[] =>
      composerAttachmentsToPromptImages(attachmentsRef.current),
    [],
  )

  return {
    attachments,
    error,
    busy,
    addFiles,
    removeAttachment,
    clearAttachments,
    setError,
    toPromptAttachments,
  }
}

export function InputImageAttachButton({
  onFiles,
  disabled = false,
  testId,
  className = 'icon-btn icon-btn-sm',
}: {
  readonly onFiles: (files: readonly File[]) => void
  readonly disabled?: boolean
  readonly testId: string
  readonly className?: string
}) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const handleChange = (e: ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files ? Array.from(e.target.files) : []
    e.target.value = ''
    if (picked.length > 0) onFiles(picked)
  }
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        multiple
        accept={IMAGE_ATTACHMENT_ACCEPT}
        className="sr-only-input"
        tabIndex={-1}
        aria-hidden="true"
        disabled={disabled}
        data-testid={`${testId}-input`}
        onChange={handleChange}
      />
      <button
        type="button"
        className={className}
        disabled={disabled}
        aria-label="添加图片"
        title="添加图片（支持粘贴或拖拽）"
        data-testid={testId}
        onClick={() => inputRef.current?.click()}
      >
        <ImagePlus size={13} aria-hidden="true" />
      </button>
    </>
  )
}

export interface InputImageTrayItem {
  readonly id: string
  readonly src: string
  readonly name: string
  readonly mediaType?: string
  readonly bytes?: number
  readonly detail?: string
}

function ChromeImageTray({
  items,
  onRemove,
  testId,
  className,
  children,
}: {
  readonly items: readonly InputImageTrayItem[]
  readonly onRemove?: (id: string) => void
  readonly testId: string
  readonly className?: string
  readonly children?: ReactNode
}) {
  const [lightbox, setLightbox] = useState<LightboxImage | null>(null)
  if (items.length === 0) return null
  return (
    <>
      <div
        className={`input-image-tray${className ? ` ${className}` : ''}`}
        data-testid={testId}
      >
        {children}
        {items.map((item) => (
          <div
            key={item.id}
            className="input-image-chip"
            title={item.detail ?? item.name}
          >
            <button
              type="button"
              className="input-image-thumb-btn"
              aria-label={`预览图片 ${item.name}`}
              onClick={() =>
                setLightbox({
                  src: item.src,
                  name: item.name,
                  ...(item.mediaType ? { mediaType: item.mediaType } : {}),
                  ...(item.bytes !== undefined ? { bytes: item.bytes } : {}),
                })
              }
            >
              <img className="input-image-thumb" src={item.src} alt={item.name} />
            </button>
            {onRemove && (
              <button
                type="button"
                className="input-image-remove"
                aria-label={`移除图片 ${item.name}`}
                data-testid={`${testId}-remove-${item.id}`}
                onClick={() => onRemove(item.id)}
              >
                <X size={10} aria-hidden="true" />
              </button>
            )}
          </div>
        ))}
      </div>
      {lightbox && typeof document !== 'undefined' && document.body
        ? createPortal(
            <ImageLightbox item={lightbox} onClose={() => setLightbox(null)} />,
            document.body,
          )
        : null}
    </>
  )
}

export function InputImageAttachmentTray({
  attachments,
  onRemove,
  testId,
  variant = 'composer',
}: {
  readonly attachments: readonly ComposerAttachment[]
  readonly onRemove?: (id: string) => void
  readonly testId: string
  readonly variant?: 'composer' | 'plain'
}) {
  const items: InputImageTrayItem[] = []
  for (const att of attachments) {
    const src =
      buildSafeImageDataUrl(att.previewUrl, att.mediaType) ??
      buildSafeImageDataUrl(att.dataBase64, att.mediaType)
    if (!src) continue
    const name = att.fileName ?? att.label ?? '图片'
    items.push({
      id: att.id,
      src,
      name,
      ...(att.mediaType ? { mediaType: att.mediaType } : {}),
      ...(att.bytes !== undefined ? { bytes: att.bytes } : {}),
      ...(att.detail ? { detail: att.detail } : {}),
    })
  }
  return (
    <ChromeImageTray
      items={items}
      testId={testId}
      className={
        variant === 'composer' ? 'input-image-tray-composer' : 'input-image-tray-plain'
      }
      {...(onRemove ? { onRemove } : {})}
    />
  )
}

/** Renders persisted Sidecar Ask user-message images from `meta.attachments`. */
export function MessageImageAttachments({
  meta,
  testId,
  onRemove,
}: {
  readonly meta: Readonly<Record<string, unknown>> | null | undefined
  readonly testId: string
  readonly onRemove?: (id: string) => void
}) {
  const parsed = parseMessageImageAttachments(meta)
  const items: InputImageTrayItem[] = []
  for (let i = 0; i < parsed.length; i += 1) {
    const att = parsed[i]!
    const src = buildSafeImageDataUrl(att.data, att.mediaType)
    if (!src) continue
    items.push({
      id: `${testId}-${i}`,
      src,
      name: att.name ?? `图片 ${i + 1}`,
      mediaType: att.mediaType,
    })
  }
  return (
    <ChromeImageTray
      items={items}
      testId={testId}
      className="input-image-tray-message"
      {...(onRemove ? { onRemove } : {})}
    />
  )
}
