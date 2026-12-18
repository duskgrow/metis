export const METIS_AGENT_ID_SYMBOL = Symbol('metis.agentId')

const TRANSIENT_REMOTE_STREAM_MESSAGES: readonly RegExp[] = [
  /^api gateway: Remote stream WebSocket\b/i,
  /^api gateway: Remote stream reconnect requested\b/i,
  /^api gateway: Remote stream client disposed\b/i,
]

/**
 * Recognize the DSH Remote stream carrier failures that mean the physical
 * socket was lost or replaced. Connection reconnects automatically and
 * re-opens supervised streams, so callers must not surface these as domain
 * failures. Mirrors DSH `RemoteStreamCarrierError` messages at the adapter
 * boundary; keep in sync when upgrading the DSH baseline.
 */
export function isTransientRemoteStreamError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : typeof error === 'object'
          && error !== null
          && typeof (error as { message?: unknown }).message === 'string'
          ? (error as { message: string }).message
          : ''
  const text = message.trim()
  return text.length > 0
    && TRANSIENT_REMOTE_STREAM_MESSAGES.some((pattern) => pattern.test(text))
}

export interface MetisWaterfallMeta {
  agentId?: string
  signal?: AbortSignal
}

export type MetisWaterfallHandler<TReq = unknown, TRes = unknown> = (
  payload: TReq,
  meta: MetisWaterfallMeta,
) => Promise<TRes | undefined>

export interface MetisRemoteStream<TOut = unknown, TIn = unknown> extends AsyncIterable<TOut> {
  send(item: TIn): void
  end(): void
  dispose(): void
}

interface RawRemoteStreamLike<TOut, TIn> {
  [Symbol.asyncIterator](): AsyncIterator<TOut>
  send?: (item: TIn) => void
  end?: () => void
  dispose?: () => void
}

export function extractAgentId(candidate: unknown): string | undefined {
  if (typeof candidate !== 'object' || candidate === null) return undefined
  const tagged = (candidate as Record<symbol, unknown>)[METIS_AGENT_ID_SYMBOL]
  return typeof tagged === 'string' && tagged.length > 0 ? tagged : undefined
}

export function wrapWaterfallListener<TReq, TRes>(
  handler: MetisWaterfallHandler<TReq, TRes>,
): (this: unknown, ...args: unknown[]) => Promise<unknown> {
  return async function (this: unknown, ...args: unknown[]): Promise<unknown> {
    const [req, next] = args
    let agentId: string | undefined
    let signal: AbortSignal | undefined
    let payload: unknown = req

    if (typeof req === 'object' && req !== null && !Array.isArray(req)) {
      const record = req as Record<string, unknown>
      agentId = extractAgentId(record.agent) ?? extractAgentId(this)
      if (record.signal instanceof AbortSignal) {
        signal = record.signal
      }
      const clean: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(record)) {
        if (key === 'agent' || key === 'signal') continue
        clean[key] = value
      }
      payload = clean
    } else {
      agentId = extractAgentId(this)
    }

    const meta: MetisWaterfallMeta = {
      ...(agentId !== undefined ? { agentId } : {}),
      ...(signal !== undefined ? { signal } : {}),
    }
    const result = await handler(payload as TReq, meta)
    if (result === undefined) {
      return typeof next === 'function' ? await next() : undefined
    }
    return result
  }
}

export function wrapRemoteStream<TOut, TIn>(
  raw: unknown,
  endpoint: string,
  nodeId: string,
  onDispose: () => void,
): MetisRemoteStream<TOut, TIn> {
  if (
    typeof raw !== 'object'
    || raw === null
    || typeof (raw as Partial<RawRemoteStreamLike<TOut, TIn>>)[Symbol.asyncIterator] !== 'function'
  ) {
    throw new Error(
      `dsh-adapter: remote method "${endpoint}" on node "${nodeId}" did not return an AsyncIterable stream`,
    )
  }

  const inner = raw as RawRemoteStreamLike<TOut, TIn>
  let disposed = false

  const release = (): void => {
    if (disposed) return
    disposed = true
    onDispose()
    inner.dispose?.()
  }

  return {
    send(item: TIn): void {
      if (disposed) {
        throw new Error(`dsh-adapter: stream "${endpoint}" on node "${nodeId}" has been disposed`)
      }
      if (typeof inner.send !== 'function') {
        throw new Error(`dsh-adapter: stream "${endpoint}" on node "${nodeId}" does not support send()`)
      }
      inner.send(item)
    },
    end(): void {
      if (disposed) return
      inner.end?.()
    },
    dispose(): void {
      release()
    },
    [Symbol.asyncIterator](): AsyncIterator<TOut> {
      const iterator = inner[Symbol.asyncIterator]()
      return {
        async next(): Promise<IteratorResult<TOut>> {
          try {
            const step = await iterator.next()
            if (step.done) release()
            return step
          } catch (error) {
            release()
            throw error
          }
        },
        async return(value?: unknown): Promise<IteratorResult<TOut>> {
          release()
          if (typeof iterator.return === 'function') {
            return iterator.return(value)
          }
          return { done: true, value: undefined }
        },
        async throw(error?: unknown): Promise<IteratorResult<TOut>> {
          release()
          if (typeof iterator.throw === 'function') {
            return iterator.throw(error)
          }
          throw error
        },
      }
    },
  }
}
