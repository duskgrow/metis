import {
  listAgySessionArtifacts,
  readAgySessionArtifact,
  type AcpSessionArtifactContent,
  type AcpSessionArtifactEntry,
  type AgyArtifactListOptions,
  type AgyArtifactReadOptions,
} from '@metis/acp-runtime'
import type {
  MetisSessionArtifact,
  MetisSessionArtifactContent,
  MetisSessionArtifactSource,
} from '@metis/protocol'

export interface HostSessionArtifactReadTarget {
  readonly artifactId?: string
  readonly relativePath?: string
}

/**
 * Provider-neutral SPI for session artifact discovery and reads so future
 * DSH and ACP `resource` providers register alongside `agy-brain`.
 */
export interface HostSessionArtifactProvider {
  readonly source: MetisSessionArtifactSource
  listArtifacts(sessionId: string): Promise<readonly MetisSessionArtifact[]>
  readArtifact(
    sessionId: string,
    target: HostSessionArtifactReadTarget,
  ): Promise<MetisSessionArtifactContent | null>
}

export interface SessionArtifactsDiffResult {
  readonly changed: boolean
  readonly changedIds: readonly string[]
}

export interface AgyBrainArtifactReader {
  list(
    sessionId: string,
    driverSessionId: string,
    opts?: Omit<AgyArtifactListOptions, 'brainDir'>,
  ): Promise<readonly MetisSessionArtifact[]>
  read(
    sessionId: string,
    driverSessionId: string,
    relativePath: string,
    opts?: Omit<AgyArtifactReadOptions, 'brainDir'>,
  ): Promise<MetisSessionArtifactContent | null>
}

/** Convert an ACP runtime artifact entry into the unified Metis protocol shape. */
export function toMetisSessionArtifact(
  sessionId: string,
  entry: AcpSessionArtifactEntry,
): MetisSessionArtifact {
  return {
    id: entry.id,
    sessionId,
    name: entry.name,
    ...(entry.title ? { title: entry.title } : {}),
    ...(entry.summary ? { summary: entry.summary } : {}),
    ...(entry.artifactType ? { artifactType: entry.artifactType } : {}),
    kind: entry.kind,
    relativePath: entry.relativePath,
    mimeType: entry.mimeType,
    bytes: entry.bytes,
    updatedAtMs: entry.updatedAtMs,
    revision: entry.revision,
    source: entry.source,
  }
}

/** Convert an ACP runtime artifact read payload into the unified Metis protocol shape. */
export function toMetisSessionArtifactContent(
  sessionId: string,
  content: AcpSessionArtifactContent,
): MetisSessionArtifactContent {
  return {
    artifact: toMetisSessionArtifact(sessionId, content.entry),
    encoding: content.encoding,
    content: content.content,
    ...(content.truncated !== undefined ? { truncated: content.truncated } : {}),
  }
}

/**
 * Diff two artifact snapshots by `id` and `revision`.
 * - `changedIds` contains IDs of newly added or updated artifacts.
 * - `changed` is `true` if any artifact was added, updated, or removed.
 */
export function diffSessionArtifacts(
  prev: readonly MetisSessionArtifact[],
  next: readonly MetisSessionArtifact[],
): SessionArtifactsDiffResult {
  const prevById = new Map<string, MetisSessionArtifact>()
  for (const item of prev) {
    prevById.set(item.id, item)
  }

  const nextIds = new Set<string>()
  const changedIds: string[] = []
  for (const item of next) {
    nextIds.add(item.id)
    const prior = prevById.get(item.id)
    if (
      !prior ||
      prior.revision !== item.revision ||
      prior.title !== item.title ||
      prior.summary !== item.summary ||
      prior.artifactType !== item.artifactType ||
      prior.updatedAtMs !== item.updatedAtMs
    ) {
      changedIds.push(item.id)
    }
  }

  let removed = false
  for (const id of prevById.keys()) {
    if (!nextIds.has(id)) {
      removed = true
      break
    }
  }

  return {
    changed: changedIds.length > 0 || removed,
    changedIds,
  }
}

/**
 * Create a server-side read-only artifact reader for `agy` brain directories.
 * Callers must resolve `driverSessionId` strictly on the server and never expose it to clients.
 */
export function createAgyBrainArtifactReader(brainDir?: string): AgyBrainArtifactReader {
  return {
    async list(
      sessionId: string,
      driverSessionId: string,
      opts?: Omit<AgyArtifactListOptions, 'brainDir'>,
    ): Promise<readonly MetisSessionArtifact[]> {
      const entries = await listAgySessionArtifacts(driverSessionId, {
        ...opts,
        ...(brainDir !== undefined ? { brainDir } : {}),
      })
      return entries.map((entry) => toMetisSessionArtifact(sessionId, entry))
    },

    async read(
      sessionId: string,
      driverSessionId: string,
      relativePath: string,
      opts?: Omit<AgyArtifactReadOptions, 'brainDir'>,
    ): Promise<MetisSessionArtifactContent | null> {
      const result = await readAgySessionArtifact(driverSessionId, relativePath, {
        ...opts,
        ...(brainDir !== undefined ? { brainDir } : {}),
      })
      if (!result) return null
      return toMetisSessionArtifactContent(sessionId, result)
    },
  }
}
