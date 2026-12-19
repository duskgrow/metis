import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AuthorizedDeviceStore } from '../dist/index.js'
import {
  createTunnelMuxer,
  DuplexMessageStream,
  startWsKeepalive,
  waitForDrain,
  type DrainableSocket,
  type TunnelDuplex,
  type TunnelKeepaliveSocket,
} from '../dist/tunnel.js'

function createControllableDuplex(): {
  readonly duplex: TunnelDuplex
  readonly push: (chunk: Uint8Array) => void
  readonly endSource: () => void
  readonly received: Uint8Array[]
} {
  const queue: Uint8Array[] = []
  let ended = false
  let notify: (() => void) | undefined
  const received: Uint8Array[] = []

  const source: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          while (queue.length === 0 && !ended) {
            await new Promise<void>((resolve) => {
              notify = resolve
            })
          }
          if (queue.length > 0) {
            return { done: false, value: queue.shift()! }
          }
          return { done: true, value: undefined }
        },
      }
    },
  }

  const sink = async (input: AsyncIterable<Uint8Array>): Promise<void> => {
    for await (const chunk of input) {
      received.push(chunk)
    }
  }

  return {
    duplex: { source, sink },
    push: (chunk: Uint8Array) => {
      queue.push(chunk)
      notify?.()
      notify = undefined
    },
    endSource: () => {
      ended = true
      notify?.()
      notify = undefined
    },
    received,
  }
}

test('DuplexMessageStream transitions status and readableEnded on close and abort', async () => {
  const { duplex: d1 } = createControllableDuplex()
  const s1 = new DuplexMessageStream(d1, 'inbound')
  assert.equal(s1.status, 'open')
  assert.equal(s1.readableEnded, false)
  assert.equal(s1.timeline.close, undefined)

  let closeEventCount = 0
  s1.addEventListener('close', () => {
    closeEventCount++
  })

  await s1.close()
  assert.equal(s1.status, 'closed')
  assert.equal(s1.readableEnded, true)
  assert.equal(typeof s1.timeline.close, 'number')
  assert.equal(closeEventCount, 1)
  assert.equal(s1.send(new Uint8Array([1, 2, 3])), false)

  const { duplex: d2 } = createControllableDuplex()
  const s2 = new DuplexMessageStream(d2, 'outbound')
  let abortError: Error | undefined
  s2.addEventListener('close', (evt) => {
    abortError = (evt as { error?: Error }).error
  })
  const boom = new Error('muxer protocol fault')
  s2.abort(boom)
  assert.equal(s2.status, 'aborted')
  assert.equal(s2.readableEnded, true)
  assert.equal(abortError, boom)
})

test('createTunnelMuxer invokes onClose immediately on muxer protocol error while duplex stays open', async () => {
  const { duplex, push, endSource } = createControllableDuplex()
  let closedCount = 0
  let closeErr: Error | undefined
  const muxer = createTunnelMuxer(duplex, 'inbound', {
    onClose: (err) => {
      closedCount++
      closeErr = err
    },
  })

  try {
    assert.equal(muxer.status, 'open')
    // Feed a malformed yamux header (invalid version byte 0xff, 12 bytes) while
    // keeping the underlying duplex open (simulating a live WS with a dead muxer).
    push(new Uint8Array([0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))
    for (let i = 0; i < 50 && closedCount === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(closedCount, 1)
    assert.notEqual(muxer.status, 'open')
    assert.ok(closeErr instanceof Error)
  } finally {
    endSource()
    await muxer.close().catch(() => {})
  }
})

test('startWsKeepalive treats message/pong/markAlive as liveness and terminates silent sockets', async () => {
  const emitter = new EventEmitter()
  let pings = 0
  let terminated = 0
  let nowMs = 1_000

  const fakeSocket: TunnelKeepaliveSocket = {
    readyState: 1,
    ping: () => {
      pings++
    },
    terminate: () => {
      terminated++
    },
    on: (event, listener) => emitter.on(event, listener),
    off: (event, listener) => emitter.off(event, listener),
    addEventListener: (type, listener) => emitter.once(type, listener),
  }

  let deadError: Error | undefined
  const stop = startWsKeepalive(fakeSocket, {
    intervalMs: 15,
    deadTimeoutMs: 40,
    now: () => nowMs,
    onDead: (err) => {
      deadError = err
    },
  })

  try {
    // Advance clock by 30ms (< 40ms dead threshold) and emit inbound 'message'
    nowMs += 30
    emitter.emit('message')
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(terminated, 0)
    assert.equal(deadError, undefined)
    assert.ok(pings >= 1)

    // Advance another 30ms and refresh via markAlive()
    nowMs += 30
    stop.markAlive()
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(terminated, 0)
    assert.equal(deadError, undefined)

    // Now go silent past 40ms threshold -> keepalive must declare dead and terminate
    nowMs += 50
    for (let i = 0; i < 40 && terminated === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(terminated, 1)
    assert.ok(deadError instanceof Error)
    assert.match(deadError.message, /no activity/u)
  } finally {
    stop()
    assert.equal(emitter.listenerCount('pong'), 0)
    assert.equal(emitter.listenerCount('message'), 0)
  }
})

test('waitForDrain resolves on drain, rejects on abrupt close/error/abort, and cleans up listeners', async () => {
  const emitter = new EventEmitter()
  const socket: DrainableSocket = Object.assign(emitter, {
    destroyed: false,
    writableEnded: false,
  })

  // 1. Resolves on drain and removes all listeners
  const drainPromise = waitForDrain(socket)
  emitter.emit('drain')
  await drainPromise
  assert.equal(emitter.listenerCount('drain'), 0)
  assert.equal(emitter.listenerCount('close'), 0)
  assert.equal(emitter.listenerCount('error'), 0)

  // 2. Rejects cleanly on abrupt close (never hangs!)
  const closePromise = waitForDrain(socket)
  emitter.emit('close')
  await assert.rejects(() => closePromise, /closed while draining/u)
  assert.equal(emitter.listenerCount('drain'), 0)
  assert.equal(emitter.listenerCount('close'), 0)
  assert.equal(emitter.listenerCount('error'), 0)

  // 3. Rejects cleanly on error
  const errorPromise = waitForDrain(socket)
  emitter.emit('error', new Error('EPIPE'))
  await assert.rejects(() => errorPromise, /EPIPE/u)
  assert.equal(emitter.listenerCount('drain'), 0)
  assert.equal(emitter.listenerCount('error'), 0)

  // 4. Rejects cleanly on AbortSignal
  const ac = new AbortController()
  const abortPromise = waitForDrain(socket, ac.signal)
  ac.abort()
  await assert.rejects(() => abortPromise, /drain aborted/u)
  assert.equal(emitter.listenerCount('drain'), 0)
  assert.equal(emitter.listenerCount('close'), 0)

  // 5. Rejects immediately when socket is already destroyed
  const destroyedSocket: DrainableSocket = Object.assign(new EventEmitter(), {
    destroyed: true,
    writableEnded: false,
  })
  await assert.rejects(() => waitForDrain(destroyedSocket), /closed while draining/u)
})

test('AuthorizedDeviceStore caches parsed devices by stat metadata and reloads on external edits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'metis-device-cache-'))
  const filePath = join(dir, 'authorized_devices.json')
  let readCalls = 0

  try {
    const store = new AuthorizedDeviceStore(filePath, {
      statSync: (p) => {
        const st = statSync(p, { bigint: true })
        return { mtimeNs: st.mtimeNs, size: st.size, ino: st.ino }
      },
      readFileSync: (p, enc) => {
        readCalls++
        return readFileSync(p, enc)
      },
    })

    // Missing file returns empty without reading
    assert.deepEqual(store.load(), { version: 1, devices: [] })
    assert.equal(readCalls, 0)

    // External write creates file -> first load reads once, subsequent loads hit cache
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        devices: [
          { deviceId: 'dev-1', label: 'First', publicKeyPem: 'KEY-1', addedAt: 100 },
        ],
      }),
      'utf8',
    )
    assert.equal(store.findActive('dev-1')?.label, 'First')
    assert.equal(readCalls, 1)
    assert.equal(store.findActive('dev-1')?.label, 'First')
    assert.equal(store.load().devices.length, 1)
    assert.equal(readCalls, 1, 'unchanged file must be served from mtime/size cache')

    // External modification with different content/size invalidates cache immediately
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        devices: [
          { deviceId: 'dev-1', label: 'First', publicKeyPem: 'KEY-1', addedAt: 100, revokedAt: 200 },
          { deviceId: 'dev-2', label: 'Second', publicKeyPem: 'KEY-2', addedAt: 201 },
        ],
      }),
      'utf8',
    )
    assert.equal(store.findActive('dev-1'), undefined)
    assert.equal(store.findActive('dev-2')?.label, 'Second')
    assert.equal(readCalls, 2)
    // Next lookup hits cache again
    assert.equal(store.findActive('dev-2')?.label, 'Second')
    assert.equal(readCalls, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
