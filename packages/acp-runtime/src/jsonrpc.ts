import type { Readable, Writable } from 'node:stream'

export interface JsonRpcErrorObject {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

export class JsonRpcError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'JsonRpcError'
    this.code = code
    this.data = data
  }
}

export interface JsonRpcMessage {
  readonly jsonrpc?: string
  readonly id?: string | number
  readonly method?: string
  readonly params?: unknown
  readonly result?: unknown
  readonly error?: JsonRpcErrorObject
}

export type JsonRpcRequestHandler = (
  method: string,
  params: unknown,
) => Promise<unknown> | unknown

export type JsonRpcNotificationHandler = (method: string, params: unknown) => void

export interface JsonRpcConnectionOptions {
  readonly input: Readable
  readonly output: Writable
  readonly onRequest?: JsonRpcRequestHandler
  readonly onNotification?: JsonRpcNotificationHandler
  readonly onParseError?: (line: string, error: unknown) => void
  readonly onClose?: (error?: Error) => void
  readonly defaultTimeoutMs?: number
}

interface PendingCall {
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
  readonly timer?: ReturnType<typeof setTimeout>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Minimal, zero-dependency bidirectional NDJSON JSON-RPC 2.0 connection.
 * Preserves message ordering, supports inbound requests from the agent
 * (e.g. session/request_permission, elicitation/create), and cleanly rejects
 * all in-flight calls on dispose or stream termination.
 */
export class NdjsonJsonRpcConnection {
  private readonly input: Readable
  private readonly output: Writable
  private readonly onRequest?: JsonRpcRequestHandler
  private readonly onNotification?: JsonRpcNotificationHandler
  private readonly onParseError?: (line: string, error: unknown) => void
  private readonly onClose?: (error?: Error) => void
  private readonly defaultTimeoutMs: number
  private readonly pending = new Map<string, PendingCall>()
  private nextId = 1
  private buffer = ''
  private closed = false

  private readonly handleData: (chunk: Buffer | string) => void
  private readonly handleEnd: () => void
  private readonly handleError: (err: Error) => void

  constructor(options: JsonRpcConnectionOptions) {
    this.input = options.input
    this.output = options.output
    this.onRequest = options.onRequest
    this.onNotification = options.onNotification
    this.onParseError = options.onParseError
    this.onClose = options.onClose
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000

    this.handleData = (chunk: Buffer | string): void => {
      this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      let newlineIdx = this.buffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const line = this.buffer.slice(0, newlineIdx).replace(/\r$/, '')
        this.buffer = this.buffer.slice(newlineIdx + 1)
        this.processLine(line)
        newlineIdx = this.buffer.indexOf('\n')
      }
    }

    this.handleEnd = (): void => {
      if (this.buffer.trim()) {
        this.processLine(this.buffer.replace(/\r$/, ''))
        this.buffer = ''
      }
      this.close()
    }

    this.handleError = (err: Error): void => {
      this.close(err)
    }

    this.input.on('data', this.handleData)
    this.input.on('end', this.handleEnd)
    this.input.on('error', this.handleError)
  }

  get isClosed(): boolean {
    return this.closed
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new JsonRpcError(-32099, `JSON-RPC connection is closed (method: ${method})`))
    }

    const id = this.nextId
    this.nextId += 1
    const key = String(id)
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs

    return new Promise<T>((resolve, reject) => {
      let aborted = false
      const onAbort = (): void => {
        aborted = true
        const entry = this.pending.get(key)
        if (!entry) return
        if (entry.timer) clearTimeout(entry.timer)
        this.pending.delete(key)
        reject(new JsonRpcError(-32800, `Request aborted: ${method}`))
      }

      if (options.signal?.aborted) {
        reject(new JsonRpcError(-32800, `Request aborted: ${method}`))
        return
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              const entry = this.pending.get(key)
              if (!entry) return
              this.pending.delete(key)
              options.signal?.removeEventListener('abort', onAbort)
              reject(new JsonRpcError(-32098, `Request timed out after ${timeoutMs}ms: ${method}`))
            }, timeoutMs)
          : undefined
      timer?.unref?.()

      this.pending.set(key, {
        resolve: (value) => {
          options.signal?.removeEventListener('abort', onAbort)
          if (!aborted) resolve(value as T)
        },
        reject: (reason) => {
          options.signal?.removeEventListener('abort', onAbort)
          if (!aborted) reject(reason)
        },
        timer,
      })

      try {
        this.writeFrame({
          jsonrpc: '2.0',
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        })
      } catch (err) {
        const entry = this.pending.get(key)
        if (entry?.timer) clearTimeout(entry.timer)
        this.pending.delete(key)
        options.signal?.removeEventListener('abort', onAbort)
        reject(err)
      }
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return
    this.writeFrame({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    })
  }

  close(error?: Error): void {
    if (this.closed) return
    this.closed = true

    this.input.off('data', this.handleData)
    this.input.off('end', this.handleEnd)
    this.input.off('error', this.handleError)

    const closeErr = error ?? new JsonRpcError(-32099, 'JSON-RPC connection closed')
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(closeErr)
    }
    this.pending.clear()
    this.onClose?.(error)
  }

  private writeFrame(payload: Record<string, unknown>): void {
    this.output.write(JSON.stringify(payload) + '\n')
  }

  private processLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return

    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch (err) {
      this.onParseError?.(trimmed, err)
      return
    }

    if (!isRecord(parsed)) {
      this.onParseError?.(trimmed, new Error('JSON-RPC frame must be an object'))
      return
    }

    const msg = parsed as JsonRpcMessage
    const hasId = msg.id !== undefined && msg.id !== null
    const hasMethod = typeof msg.method === 'string' && msg.method.length > 0

    // Inbound response to one of our outgoing requests
    if (hasId && !hasMethod) {
      const key = String(msg.id)
      const entry = this.pending.get(key)
      if (!entry) return
      if (entry.timer) clearTimeout(entry.timer)
      this.pending.delete(key)
      if (isRecord(msg.error)) {
        const code = typeof msg.error.code === 'number' ? msg.error.code : -32603
        const message = typeof msg.error.message === 'string' ? msg.error.message : 'Unknown JSON-RPC error'
        entry.reject(new JsonRpcError(code, message, msg.error.data))
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    // Inbound request from agent -> client
    if (hasId && hasMethod) {
      void this.handleInboundRequest(msg.id!, msg.method!, msg.params)
      return
    }

    // Inbound notification from agent -> client
    if (hasMethod) {
      try {
        this.onNotification?.(msg.method!, msg.params)
      } catch {
        // Isolate notification listener failures so the wire stays alive.
      }
    }
  }

  private async handleInboundRequest(
    id: string | number,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (!this.onRequest) {
      if (!this.closed) {
        this.writeFrame({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not implemented by client: ${method}` },
        })
      }
      return
    }

    try {
      const result = await this.onRequest(method, params)
      if (!this.closed) {
        this.writeFrame({
          jsonrpc: '2.0',
          id,
          result: result ?? null,
        })
      }
    } catch (err) {
      if (this.closed) return
      if (err instanceof JsonRpcError) {
        this.writeFrame({
          jsonrpc: '2.0',
          id,
          error: {
            code: err.code,
            message: err.message,
            ...(err.data !== undefined ? { data: err.data } : {}),
          },
        })
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      this.writeFrame({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message },
      })
    }
  }
}
