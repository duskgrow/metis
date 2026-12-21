import { lstatSync, mkdtempSync, readdirSync, rmdirSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { Clock, IdGen, IdPrefix } from '../src/types.ts'

/**
 * Mirrors scripts/safe-rm.mjs: attempts rmdirSync() before descending so Windows
 * NTFS junctions and POSIX symlinks are never traversed or deleted at target.
 */
export function safeRemoveTree(targetPath: string): void {
  let stat
  try {
    stat = lstatSync(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return
    throw error
  }

  if (stat.isSymbolicLink()) {
    try {
      unlinkSync(targetPath)
    } catch {
      rmdirSync(targetPath)
    }
    return
  }

  if (stat.isDirectory()) {
    try {
      rmdirSync(targetPath)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'ENOTEMPTY' && code !== 'EEXIST') {
        throw error
      }
    }
    for (const entry of readdirSync(targetPath)) {
      safeRemoveTree(join(targetPath, entry))
    }
    rmdirSync(targetPath)
    return
  }

  rmSync(targetPath, { force: true })
}

export interface LifoCleanup {
  add(fn: () => void | Promise<void>): void
}

/**
 * node:test executes t.after hooks in FIFO order; wrap them in a LIFO stack so
 * SQLite handles always close BEFORE temp directories are removed (required on Windows).
 */
export function createLifoCleanup(t: TestContext): LifoCleanup {
  const stack: Array<() => void | Promise<void>> = []
  t.after(async () => {
    while (stack.length > 0) {
      const fn = stack.pop()!
      await fn()
    }
  })
  return {
    add(fn: () => void | Promise<void>): void {
      stack.push(fn)
    },
  }
}

export function createTempDir(cleanup: LifoCleanup, prefix = 'metis-work-core-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup.add(() => safeRemoveTree(dir))
  return dir
}

export interface ControllableClock extends Clock {
  advanceMs(ms: number): void
  advanceDays(days: number): void
  setIso(iso: string): void
}

export function createTestClock(initialIso = '2026-12-21T00:00:00.000Z'): ControllableClock {
  let currentMs = Date.parse(initialIso)
  return {
    nowMs(): number {
      return currentMs
    },
    nowIso(): string {
      return new Date(currentMs).toISOString()
    },
    advanceMs(ms: number): void {
      currentMs += ms
    },
    advanceDays(days: number): void {
      currentMs += Math.round(days * 86_400_000)
    },
    setIso(iso: string): void {
      currentMs = Date.parse(iso)
    },
  }
}

export function createSequentialIdGen(): IdGen {
  const counters = new Map<IdPrefix, number>()
  return {
    next(prefix: IdPrefix): string {
      const nextNum = (counters.get(prefix) ?? 0) + 1
      counters.set(prefix, nextNum)
      return `${prefix}_${String(nextNum).padStart(4, '0')}`
    },
  }
}
