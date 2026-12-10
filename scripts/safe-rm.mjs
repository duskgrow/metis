import { lstatSync, readdirSync, rmSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Safely remove a directory tree on all platforms without ever recursing into
 * Windows NTFS junctions or POSIX symlinks.
 *
 * Key Windows quirk (Node 24 + sandboxed/virtualized temp paths):
 * `lstatSync(junction).isSymbolicLink()` can return `false`, while `rmdirSync(junction)`
 * removes the junction reparse point in one atomic call WITHOUT touching its target,
 * and throws `ENOTEMPTY` on real non-empty directories.
 * Therefore we ALWAYS attempt `rmdirSync()` BEFORE descending into a directory!
 */
export function safeRemoveTree(targetPath) {
  let stat
  try {
    stat = lstatSync(targetPath)
  } catch (error) {
    if (error && error.code === 'ENOENT') return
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
    // Try rmdirSync FIRST: removes empty dirs AND Windows NTFS junctions safely
    // without ever reading or deleting files inside a junction target!
    try {
      rmdirSync(targetPath)
      return
    } catch (error) {
      if (!error || (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST')) {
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
