export interface StreamCoalescerOptions<TEvent> {
  readonly windowMs?: number
  readonly onFlush: (events: readonly TEvent[]) => void
  readonly schedule?: (callback: () => void, delayMs: number) => unknown
  readonly cancel?: (handle: unknown) => void
}

const DEFAULT_WINDOW_MS = 16

/**
 * Coalesces high-frequency stream events into fixed-window batches so IPC and
 * renderer state updates stay bounded (~60Hz at the default 16ms window).
 */
export class StreamCoalescer<TEvent> {
  private readonly windowMs: number
  private readonly onFlush: (events: readonly TEvent[]) => void
  private readonly schedule: (callback: () => void, delayMs: number) => unknown
  private readonly cancel: (handle: unknown) => void
  private buffer: TEvent[] = []
  private timer: unknown = undefined
  private disposed = false

  constructor(options: StreamCoalescerOptions<TEvent>) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS
    this.onFlush = options.onFlush
    this.schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms))
    this.cancel =
      options.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  }

  get pendingCount(): number {
    return this.buffer.length
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  push(event: TEvent): void {
    if (this.disposed) {
      return
    }
    this.buffer.push(event)
    this.ensureScheduled()
  }

  pushMany(events: readonly TEvent[]): void {
    if (this.disposed || events.length === 0) {
      return
    }
    for (const event of events) {
      this.buffer.push(event)
    }
    this.ensureScheduled()
  }

  flush(): void {
    if (this.timer !== undefined) {
      const handle = this.timer
      this.timer = undefined
      this.cancel(handle)
    }
    if (this.buffer.length === 0) {
      return
    }
    const batch = this.buffer
    this.buffer = []
    this.onFlush(batch)
  }

  dispose(): void {
    if (this.disposed) {
      return
    }
    this.flush()
    this.disposed = true
  }

  private ensureScheduled(): void {
    if (this.timer !== undefined) {
      return
    }
    this.timer = this.schedule(() => {
      this.timer = undefined
      this.flush()
    }, this.windowMs)
  }
}
