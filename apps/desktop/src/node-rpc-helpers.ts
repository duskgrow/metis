import { MetisRemoteInvokeError, type MetisNodeHandle } from '@metis/dsh-adapter'
import type { IpcResult } from './ipc-contract.js'

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
export const strTrim = (r: Record<string, unknown>, k: string): string | undefined =>
  typeof r[k] === 'string' && (r[k] as string).trim().length > 0 ? (r[k] as string).trim() : undefined
export const finiteNum = (r: Record<string, unknown>, k: string): number | undefined =>
  typeof r[k] === 'number' && Number.isFinite(r[k]) ? (r[k] as number) : undefined
export const parseIntOpt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isInteger(v)
    ? v
    : typeof v === 'string' && /^\d+$/u.test(v.trim()) ? Number(v.trim()) : undefined

export const ok = <T>(data: T): IpcResult<T> => ({ ok: true, data })
export const invalid = (error: string): IpcResult<never> => ({ ok: false, error, code: 'INVALID_REQUEST' })
export const compactObj = (entries: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(entries).filter(([, v]) => v !== undefined))

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const isUnavailable = (e: unknown): boolean =>
  (e instanceof MetisRemoteInvokeError && (e.code === 'METHOD_NOT_FOUND' || e.code === 'UNSUPPORTED_METHOD'))
  || (e instanceof Error && /remote method .* is not available/iu.test(e.message))
const isHttp404 = (e: unknown): boolean => e instanceof Error && /\bHTTP 404\b/u.test(e.message)

export function toNodeRpcError(error: unknown): { readonly ok: false; readonly error: string; readonly code: string } {
  if (error instanceof MetisRemoteInvokeError) return { ok: false, error: error.message, code: error.code }
  if (isUnavailable(error)) return { ok: false, error: errorMessage(error), code: 'UNSUPPORTED_METHOD' }
  return { ok: false, error: errorMessage(error), code: 'RPC_ERROR' }
}

export function buildPromptContent(text: string, attachments: unknown): unknown[] {
  const parts: unknown[] = []
  if (text.length > 0 || !Array.isArray(attachments) || attachments.length === 0) parts.push({ type: 'text', text })
  if (Array.isArray(attachments)) {
    for (const item of attachments) if (isRecord(item)) parts.push(item)
  }
  return parts
}

export async function fetchWorkspaceDiff(
  handle: MetisNodeHandle,
  sessionId: string | undefined,
  seq: number | undefined,
  pathFilter: string | undefined,
): Promise<unknown> {
  if (!sessionId || seq === undefined) return { files: [] }
  const qBase = `sessionId=${encodeURIComponent(sessionId)}&seq=${encodeURIComponent(String(seq))}`
  let summary: unknown
  try {
    summary = await handle.fetchJson(`/api/changes.summary?${qBase}`)
  } catch (error) {
    if (isHttp404(error)) return { files: [] }
    throw error
  }
  if (!isRecord(summary) || !Array.isArray(summary.files)) return { files: [] }

  const files: unknown[] = []
  for (let index = 0; index < summary.files.length; index += 1) {
    const file = summary.files[index]
    if (!isRecord(file)) continue
    if (pathFilter && file.path !== pathFilter && file.display !== pathFilter) continue
    let diff: unknown
    try {
      diff = await handle.fetchJson(`/api/changes.diff?${qBase}&index=${String(index)}`)
    } catch (error) {
      if (!isHttp404(error)) throw error
    }
    files.push(diff !== undefined ? { ...file, diff } : file)
  }
  return { ...summary, files }
}
