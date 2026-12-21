import { resolve } from 'node:path'
import { createWorkKernel, type WorkKernel } from '../kernel.ts'
import {
  createWorkMcpServer,
  serveWorkMcpStdio,
  WORK_MCP_ROLES,
  type WorkMcpRole,
} from '../mcp/server.ts'
import type { DecayingReviewRating } from '../scheduler/frontier.ts'
import {
  type AnchorVerifier,
  ARTIFACT_KINDS,
  type ArtifactKind,
  AUTONOMY_LEVELS,
  type AutonomyLevel,
  type Clock,
  EDGE_KINDS,
  type EdgeKind,
  type ForkGuardCode,
  type IdGen,
  type IntakeClassifier,
  type ProcessRunner,
  WORK_CADENCES,
  WORK_STATUSES,
  type WorkCadence,
  type WorkId,
  WorkKernelError,
  WORKSPACE_DRIVER_KINDS,
  type WorkspaceDriverKind,
  type WorkStatus,
} from '../types.ts'

export interface WorkCliDeps {
  readonly dataDir: string
  readonly cwd?: string
  readonly clock?: Clock
  readonly idGen?: IdGen
  readonly runner?: ProcessRunner
  readonly classifier?: IntakeClassifier
  readonly anchorVerifier?: AnchorVerifier
  readonly kernel?: WorkKernel
  readonly stdout?: (text: string) => void
  readonly stderr?: (text: string) => void
  readonly stdin?: NodeJS.ReadableStream
  readonly stdoutStream?: NodeJS.WritableStream
  readonly signal?: AbortSignal
}

export interface WorkCliResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly data?: unknown
}

interface ParsedArgs {
  readonly positional: readonly string[]
  readonly flags: ReadonlyMap<string, readonly string[]>
  readonly json: boolean
  readonly help: boolean
}

const VALUE_FLAGS = new Set([
  'summary',
  'spec',
  'project',
  'status',
  'cadence',
  'autonomy',
  'parent',
  'ttl',
  'priority',
  'title',
  'reason',
  'actor',
  'limit',
  'edge',
  'work',
  'override-reason',
  'allow-guard',
  'acceptance',
  'kind',
  'body',
  'rating',
  'role',
  'max-bytes',
  'note',
  'window-days',
  'min',
])

const DECAYING_REVIEW_RATINGS = ['again', 'hard', 'good', 'easy'] as const
const INHERIT_EDGE_KINDS = ['discovered_from', 'supersedes'] as const
const LENS_KINDS = ['learning', 'life', 'evolution'] as const
type LensKind = (typeof LENS_KINDS)[number]

function hasJsonFlagBeforeTerminator(argv: readonly string[]): boolean {
  for (const token of argv) {
    if (token === '--') return false
    if (token === '--json') return true
  }
  return false
}

function parseCliArgs(argv: readonly string[]): ParsedArgs {
  const positional: string[] = []
  const flags = new Map<string, string[]>()
  let json = false
  let help = false
  let endOfOptions = false

  const pushFlag = (key: string, val: string): void => {
    const list = flags.get(key)
    if (list) {
      list.push(val)
    } else {
      flags.set(key, [val])
    }
  }

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!
    if (!endOfOptions && token === '--') {
      endOfOptions = true
      continue
    }
    if (endOfOptions) {
      positional.push(token)
      continue
    }
    if (token === '--json') {
      json = true
      continue
    }
    if (token === '--help' || token === '-h') {
      help = true
      continue
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=')
      if (eqIdx !== -1) {
        const key = token.slice(2, eqIdx)
        const val = token.slice(eqIdx + 1)
        pushFlag(key, val)
        continue
      }
      const key = token.slice(2)
      if (VALUE_FLAGS.has(key)) {
        const next = argv[i + 1]
        if (next === undefined || next === '--' || next.startsWith('--')) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            `Missing value for option --${key}`,
            { option: key },
          )
        }
        pushFlag(key, next)
        i += 1
      } else {
        pushFlag(key, 'true')
      }
      continue
    }
    positional.push(token)
  }

  return { positional, flags, json, help }
}

function getFlag(parsed: ParsedArgs, name: string): string | undefined {
  const vals = parsed.flags.get(name)
  return vals && vals.length > 0 ? vals[vals.length - 1] : undefined
}

function getFlagAll(parsed: ParsedArgs, name: string): readonly string[] {
  return parsed.flags.get(name) ?? []
}

function hasBoolFlag(parsed: ParsedArgs, name: string): boolean {
  const vals = parsed.flags.get(name)
  return vals !== undefined && vals.length > 0 && vals[vals.length - 1] !== 'false'
}

function parseEnumValue<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  label: string,
): T | undefined {
  if (raw === undefined) return undefined
  if ((allowed as readonly string[]).includes(raw)) {
    return raw as T
  }
  throw new WorkKernelError(
    'ERR_INVALID_INPUT',
    `Invalid ${label} '${raw}'. Allowed: ${allowed.join(', ')}`,
  )
}

function parsePositiveIntFlag(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Invalid --${name} '${raw}': expected a positive integer (>= 1)`,
    )
  }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Invalid --${name} '${raw}': expected a positive integer (>= 1)`,
    )
  }
  return value
}

function parseFiniteNumberFlag(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Invalid --${name} '${raw}': expected a finite number`,
    )
  }
  const value = Number(trimmed)
  if (!Number.isFinite(value)) {
    throw new WorkKernelError(
      'ERR_INVALID_INPUT',
      `Invalid --${name} '${raw}': expected a finite number`,
    )
  }
  return value
}

function renderHelpText(): string {
  return [
    'Metis Work OS CLI — usage: metis work <command> [options]',
    '',
    'Commands:',
    '  init                                   Initialize the Work OS ledger',
    '  add <title> [options]                  Create a work item (via intake funnel & guards)',
    '  ls [--status S] [--project P]          List work items',
    '  show <workId>                          Show work details, edges, mount, progress & artifacts',
    '  ready [--project P] [--limit N]        Show topological Ready Frontier ranked by priority',
    '  update <workId> [options]              Update work fields or transition status',
    '  edge <fromId> <kind> <toId>            Add (or --remove) a directed typed edge',
    '  artifact add <workId> [options]        Record a CAS-backed artifact on a work item',
    '  review <workId> --rating <R>           Record FSRS decaying review (again|hard|good|easy)',
    '  supersede <oldId> <newId>              Supersede work and cascade staleness downstream',
    '  compost <workId> [--cascade]           Compost work and cascade-cancel children/runs/subs',
    '  inherit <fromId> <toId>                Extract and inherit tech-stack-agnostic heritage',
    '  mount <workId> <driver> <rootPath>     Attach a workspace mount (null|folder|git)',
    '  unmount <workId>                       Detach a workspace mount from a work item',
    '  hygiene                                Reconcile anchors, expire TTLs, re-awaken cadences',
    '  digest                                 Render L2 digest, review backpressure & action cards',
    '  lens <learning|life|evolution>         Project a zero-table userland lens view',
    '  checkin <workId> [--skip] [--note T]   Record a forgiving recurring habit check-in',
    '  evolve [--propose] [--window-days N]   Cluster friction signals (and optionally propose MetaWorks)',
    '  recall <query> [--work ID]             Search works and artifacts via MemoryPort (FTS5/LIKE)',
    '  mcp [--role R] [--work ID]             Serve local 4-verb MCP server over stdio JSON-RPC 2.0',
    '',
    'Global flags:',
    '  --json                                 Output machine-readable JSON',
    '  --                                     End of options terminator',
    '  -h, --help                             Show this help message',
  ].join('\n')
}

export async function runWorkCli(
  argv: readonly string[],
  deps: WorkCliDeps,
): Promise<WorkCliResult> {
  const finish = (exitCode: number, stdout: string, stderr: string, data?: unknown): WorkCliResult => {
    if (stdout && deps.stdout) deps.stdout(stdout)
    if (stderr && deps.stderr) deps.stderr(stderr)
    return { exitCode, stdout, stderr, data }
  }

  let jsonMode = hasJsonFlagBeforeTerminator(argv)
  const ownedKernel = deps.kernel === undefined
  let kernel: WorkKernel | null = deps.kernel ?? null

  try {
    const parsed = parseCliArgs(argv)
    jsonMode = parsed.json
    const command = parsed.positional[0] ?? 'help'

    if (parsed.help || command === 'help') {
      const text = renderHelpText()
      const out = parsed.json ? JSON.stringify({ ok: true, help: text }) : text
      return finish(0, out, '', { help: text })
    }

    if (!kernel) {
      kernel = createWorkKernel({
        dataDir: deps.dataDir,
        clock: deps.clock,
        idGen: deps.idGen,
        runner: deps.runner,
        classifier: deps.classifier,
        anchorVerifier: deps.anchorVerifier,
      })
    }

    const respond = (data: unknown, humanText: string): WorkCliResult => {
      const out = parsed.json ? JSON.stringify({ ok: true, data }) : humanText
      return finish(0, out, '', data)
    }

    switch (command) {
      case 'init': {
        const schemaVersion = kernel.getSchemaVersion()
        const data = {
          initialized: true,
          dataDir: deps.dataDir,
          dbPath: kernel.store.dbPath,
          schemaVersion,
        }
        return respond(
          data,
          `Initialized Metis Work OS ledger (schema v${schemaVersion}) at ${kernel.store.dbPath}`,
        )
      }

      case 'add': {
        const title = parsed.positional.slice(1).join(' ').trim()
        if (!title) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Usage: metis work add <title>')
        }
        const status = parseEnumValue<WorkStatus>(getFlag(parsed, 'status'), WORK_STATUSES, 'status')
        const cadence = parseEnumValue<WorkCadence>(
          getFlag(parsed, 'cadence'),
          WORK_CADENCES,
          'cadence',
        )
        const autonomy = parseEnumValue<AutonomyLevel>(
          getFlag(parsed, 'autonomy'),
          AUTONOMY_LEVELS,
          'autonomy',
        )
        const priorityScore = parseFiniteNumberFlag(getFlag(parsed, 'priority'), 'priority')
        const overrideReason = getFlag(parsed, 'override-reason')
        const allowGuards = getFlagAll(parsed, 'allow-guard') as ForkGuardCode[]
        const override =
          overrideReason || allowGuards.length > 0
            ? { reason: overrideReason ?? '', allowGuards }
            : undefined

        const result = await kernel.createWork({
          title,
          summary: getFlag(parsed, 'summary'),
          livingSpec: getFlag(parsed, 'spec'),
          projectKey: getFlag(parsed, 'project') ?? null,
          status,
          cadence,
          autonomy,
          priorityScore,
          parentId: getFlag(parsed, 'parent') as WorkId | undefined,
          ttlAt: getFlag(parsed, 'ttl') ?? null,
          acceptance: getFlagAll(parsed, 'acceptance'),
          actor: getFlag(parsed, 'actor') ?? 'human',
          override,
          skipDedup: hasBoolFlag(parsed, 'no-dedup'),
        })

        return respond(
          result,
          `${result.outcome}: ${result.work.id} [${result.work.status}] ${result.work.title}`,
        )
      }

      case 'ls': {
        const rawStatuses = getFlagAll(parsed, 'status')
        const statuses: WorkStatus[] = []
        for (const s of rawStatuses) {
          const parsedStatus = parseEnumValue<WorkStatus>(s, WORK_STATUSES, 'status')
          if (parsedStatus) statuses.push(parsedStatus)
        }
        const cadence = parseEnumValue<WorkCadence>(
          getFlag(parsed, 'cadence'),
          WORK_CADENCES,
          'cadence',
        )
        const limit = parsePositiveIntFlag(getFlag(parsed, 'limit'), 'limit')

        const works = kernel.listWorks({
          statuses: statuses.length > 0 ? statuses : undefined,
          projectKey: getFlag(parsed, 'project'),
          cadence,
          limit,
        })

        const lines =
          works.length === 0
            ? 'No works found.'
            : works
                .map(
                  (w) =>
                    `${w.id}  [${w.status.padEnd(10)}]  (${w.cadence})  ${w.projectKey ? `[${w.projectKey}] ` : ''}${w.title}`,
                )
                .join('\n')
        return respond({ works }, lines)
      }

      case 'show': {
        const workId = parsed.positional[1] as WorkId | undefined
        if (!workId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Usage: metis work show <workId>')
        }
        const work = kernel.requireWork(workId)
        const edges = kernel.listEdges(workId)
        const progress = kernel.getParentProgress(workId)
        const artifacts = kernel.listArtifacts({ workId })
        const mount = work.workspaceMountId ? kernel.repo.getMount(work.workspaceMountId) : null
        const freshness = await kernel.checkPreflightFreshness(workId)
        const data = { work, mount, progress, edges, artifacts, freshness }
        const lines = [
          `${work.id} — ${work.title}`,
          `Status: ${work.status} | Cadence: ${work.cadence} | Autonomy: ${work.autonomy} | Rev: ${work.revision}`,
          `Project: ${work.projectKey ?? '(none)'} | Mount: ${mount ? `${mount.driver}:${mount.rootPath}` : '(none)'}`,
          `Fresh: ${freshness.fresh ? 'yes' : 'no'} | Children: ${progress.done}/${progress.total} done (${Math.round(progress.completionRatio * 100)}%)`,
          `Edges: ${edges.length} | Artifacts: ${artifacts.length}`,
        ]
        if (work.summary) lines.push(`Summary: ${work.summary}`)
        return respond(data, lines.join('\n'))
      }

      case 'ready': {
        const limit = parsePositiveIntFlag(getFlag(parsed, 'limit'), 'limit')
        const frontier = kernel.getReadyFrontier({
          projectKey: getFlag(parsed, 'project'),
          limit,
        })
        const lines =
          frontier.length === 0
            ? 'Ready frontier is empty.'
            : frontier
                .map(
                  (e, idx) =>
                    `${idx + 1}. ${e.work.id}  score=${e.computedScore}  blocks=${e.downstreamBlocksCount}  ${e.work.title}`,
                )
                .join('\n')
        return respond({ frontier }, lines)
      }

      case 'update': {
        const workId = parsed.positional[1] as WorkId | undefined
        if (!workId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Usage: metis work update <workId> [options]')
        }
        const status = parseEnumValue<WorkStatus>(getFlag(parsed, 'status'), WORK_STATUSES, 'status')
        const cadence = parseEnumValue<WorkCadence>(
          getFlag(parsed, 'cadence'),
          WORK_CADENCES,
          'cadence',
        )
        const autonomy = parseEnumValue<AutonomyLevel>(
          getFlag(parsed, 'autonomy'),
          AUTONOMY_LEVELS,
          'autonomy',
        )
        const priorityScore = parseFiniteNumberFlag(getFlag(parsed, 'priority'), 'priority')
        const actor = getFlag(parsed, 'actor') ?? 'human'
        const overrideReason = getFlag(parsed, 'override-reason')
        const allowGuards = getFlagAll(parsed, 'allow-guard') as ForkGuardCode[]
        const override =
          overrideReason || allowGuards.length > 0
            ? { reason: overrideReason ?? '', allowGuards }
            : undefined

        const title = getFlag(parsed, 'title')
        const summary = getFlag(parsed, 'summary')
        const livingSpec = getFlag(parsed, 'spec')
        const hasProject = parsed.flags.has('project')
        const hasTtl = parsed.flags.has('ttl')
        const hasNonStatusPatch =
          title !== undefined ||
          summary !== undefined ||
          livingSpec !== undefined ||
          hasProject ||
          cadence !== undefined ||
          autonomy !== undefined ||
          priorityScore !== undefined ||
          hasTtl

        if (!hasNonStatusPatch && status === undefined) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'Usage: metis work update <workId> [options] (specify at least one field or --status)',
          )
        }

        let finalWork
        let unlockedWorks: readonly unknown[] = []

        if (!hasNonStatusPatch && status !== undefined) {
          const tr = kernel.transitionWork(workId, status, {
            reason: getFlag(parsed, 'reason'),
            actor,
            override,
          })
          finalWork = tr.work
          unlockedWorks = tr.unlockedWorks
        } else {
          const activeKernel = kernel
          const txResult = activeKernel.store.transaction(() => {
            const updated = activeKernel.updateWork(workId, {
              title,
              summary,
              livingSpec,
              projectKey: hasProject ? (getFlag(parsed, 'project') ?? null) : undefined,
              cadence,
              autonomy,
              priorityScore,
              ttlAt: hasTtl ? (getFlag(parsed, 'ttl') ?? null) : undefined,
              actor,
            })

            if (status !== undefined && status !== updated.status) {
              const tr = activeKernel.transitionWork(workId, status, {
                reason: getFlag(parsed, 'reason'),
                actor,
                override,
              })
              return { work: tr.work, unlockedWorks: tr.unlockedWorks }
            }
            return { work: updated, unlockedWorks: [] }
          })
          finalWork = txResult.work
          unlockedWorks = txResult.unlockedWorks
        }

        return respond(
          { work: finalWork, unlockedWorks },
          `Updated ${finalWork.id} [${finalWork.status}] rev=${finalWork.revision}`,
        )
      }

      case 'artifact': {
        const subcommand = parsed.positional[1]
        if (subcommand !== 'add') {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'Usage: metis work artifact add <workId> --kind <decision|lesson|spec|note|proof|diff> --title <title> [--body <text>]',
          )
        }
        const workId = parsed.positional[2] as WorkId | undefined
        const kind = parseEnumValue<ArtifactKind>(
          getFlag(parsed, 'kind'),
          ARTIFACT_KINDS,
          'artifact kind',
        )
        const title = getFlag(parsed, 'title')?.trim()
        if (!workId || !kind || !title) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'Usage: metis work artifact add <workId> --kind <decision|lesson|spec|note|proof|diff> --title <title> [--body <text>]',
          )
        }
        const body = getFlag(parsed, 'body')
        const l1Summary =
          getFlag(parsed, 'summary') ??
          (body !== undefined ? body.split(/\r?\n/)[0]?.slice(0, 160) ?? title : title)
        const artifact = kernel.recordArtifact({
          workId,
          kind,
          title,
          content: body,
          l1Summary,
          actor: getFlag(parsed, 'actor') ?? 'human',
        })
        return respond(
          { artifact },
          `Recorded ${artifact.kind} artifact ${artifact.id} on ${artifact.workId}: ${artifact.title}`,
        )
      }

      case 'review': {
        const workId = parsed.positional[1] as WorkId | undefined
        const rating = parseEnumValue<DecayingReviewRating>(
          getFlag(parsed, 'rating'),
          DECAYING_REVIEW_RATINGS,
          'review rating',
        )
        if (!workId || !rating) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'Usage: metis work review <workId> --rating <again|hard|good|easy>',
          )
        }
        const work = kernel.recordDecayingReview(workId, {
          rating,
          actor: getFlag(parsed, 'actor') ?? 'human',
        })
        return respond(
          { work, rating },
          `Reviewed ${work.id} (rating=${rating}, status=${work.status}, stabilityDays=${String(work.cadenceState.stabilityDays ?? '')})`,
        )
      }

      case 'edge': {
        const fromId = parsed.positional[1] as WorkId | undefined
        const kindRaw = parsed.positional[2]
        const toId = parsed.positional[3] as WorkId | undefined
        const kind = parseEnumValue<EdgeKind>(kindRaw, EDGE_KINDS, 'edge kind')
        if (!fromId || !kind || !toId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'Usage: metis work edge <fromId> <kind> <toId> [--reason R] [--remove]',
          )
        }
        const actor = getFlag(parsed, 'actor') ?? 'human'
        if (hasBoolFlag(parsed, 'remove')) {
          const removed = kernel.removeEdge(fromId, toId, kind, actor)
          return respond(
            { removed, fromId, kind, toId },
            removed ? `Removed edge ${fromId} -[${kind}]-> ${toId}` : 'Edge not found.',
          )
        }

        const overrideReason = getFlag(parsed, 'override-reason')
        const allowGuards = getFlagAll(parsed, 'allow-guard') as ForkGuardCode[]
        const override =
          overrideReason || allowGuards.length > 0
            ? { reason: overrideReason ?? '', allowGuards }
            : undefined

        const edge = kernel.addEdge({
          fromId,
          toId,
          kind,
          reason: getFlag(parsed, 'reason'),
          actor,
          override,
        })
        return respond({ edge }, `Added edge ${edge.fromId} -[${edge.kind}]-> ${edge.toId}`)
      }

      case 'supersede': {
        const oldId = parsed.positional[1] as WorkId | undefined
        const newId = parsed.positional[2] as WorkId | undefined
        if (!oldId || !newId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'Usage: metis work supersede <oldId> <newId> [--reason R]',
          )
        }
        const res = kernel.supersedeWork(oldId, newId, {
          reason: getFlag(parsed, 'reason'),
          actor: getFlag(parsed, 'actor') ?? 'human',
        })
        return respond(
          res,
          `Superseded ${res.oldWork.id} with ${res.newWork.id} (${res.staleWorkIds.length} stale works, ${res.staleArtifactIds.length} stale artifacts)`,
        )
      }

      case 'compost': {
        const workId = parsed.positional[1] as WorkId | undefined
        if (!workId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'Usage: metis work compost <workId> [--reason R] [--cascade]',
          )
        }
        const res = kernel.compostWork(workId, {
          reason: getFlag(parsed, 'reason'),
          actor: getFlag(parsed, 'actor') ?? 'human',
          cascade: hasBoolFlag(parsed, 'cascade'),
        })
        return respond(
          res,
          `Composted ${res.work.id} (${res.compostedChildIds.length} children, ${res.cancelledRunIds.length} cancelled runs, ${res.deactivatedSubscriptionCount} subscriptions deactivated)`,
        )
      }

      case 'inherit': {
        const fromId = parsed.positional[1] as WorkId | undefined
        const toId = parsed.positional[2] as WorkId | undefined
        if (!fromId || !toId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'Usage: metis work inherit <fromId> <toId> [--edge discovered_from|supersedes]',
          )
        }
        const edgeKind = parseEnumValue<'discovered_from' | 'supersedes'>(
          getFlag(parsed, 'edge'),
          INHERIT_EDGE_KINDS,
          'inherit edge kind',
        )
        const res = kernel.inheritHeritage(fromId, toId, {
          edgeKind,
          actor: getFlag(parsed, 'actor') ?? 'human',
        })
        return respond(
          res,
          `Inherited ${res.inheritedArtifacts.length} heritage artifact(s) from ${fromId} -> ${toId}`,
        )
      }

      case 'mount': {
        const workId = parsed.positional[1] as WorkId | undefined
        const driver = parseEnumValue<WorkspaceDriverKind>(
          parsed.positional[2],
          WORKSPACE_DRIVER_KINDS,
          'workspace driver',
        )
        const rawPath = parsed.positional[3] ?? ''
        if (!workId || !driver || (driver !== 'null' && !rawPath)) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'Usage: metis work mount <workId> <null|folder|git> <rootPath>',
          )
        }
        const rootPath = driver === 'null' ? '' : resolve(deps.cwd ?? process.cwd(), rawPath)
        const res = await kernel.mountWorkspace(workId, {
          driver,
          rootPath,
          actor: getFlag(parsed, 'actor') ?? 'human',
        })
        return respond(
          res,
          `Mounted ${res.mount.driver} (${res.mount.rootPath || 'null'}) onto ${res.work.id} as ${res.mount.id}`,
        )
      }

      case 'unmount': {
        const workId = parsed.positional[1] as WorkId | undefined
        if (!workId) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Usage: metis work unmount <workId>')
        }
        const res = kernel.unmountWorkspace(workId, {
          actor: getFlag(parsed, 'actor') ?? 'human',
        })
        return respond(
          res,
          `Unmounted workspace (${res.previousMountId ?? 'none'}) from ${res.work.id}`,
        )
      }

      case 'hygiene': {
        const report = await kernel.runHygiene({ actor: getFlag(parsed, 'actor') ?? 'kernel:hygiene' })
        return respond(
          report,
          [
            `Hygiene pass complete:`,
            `  Anchors checked: ${report.anchors.checkedAnchorCount} (auto-resolved: ${report.anchors.autoResolvedWorkIds.length}, stale works: ${report.anchors.staleWorkIds.length}, stale artifacts: ${report.anchors.staleArtifactIds.length})`,
            `  TTL composted: ${report.composted.length}`,
            `  Cadences re-awakened: ${report.cadences.reawakenedWorks.length}`,
          ].join('\n'),
        )
      }

      case 'digest': {
        const topReadyLimit = parsePositiveIntFlag(getFlag(parsed, 'limit'), 'limit')
        const digest = kernel.buildDigest({
          focusProjectKey: getFlag(parsed, 'project'),
          topReadyLimit,
        })
        return respond(
          digest,
          [
            `Metis Work OS Digest (${digest.generatedAt})`,
            `  Reviews pending: ${digest.backpressure.pendingReviews}/${digest.backpressure.maxPendingReviews}${digest.backpressure.backpressured ? ' [BACKPRESSURED]' : ''}`,
            `  Ready frontier: ${digest.topReady.length} | Conflicts: ${digest.conflictCards.length} | Stale works: ${digest.staleWorkIds.length}`,
          ].join('\n'),
        )
      }

      case 'lens': {
        const lensKind = parseEnumValue<LensKind>(parsed.positional[1], LENS_KINDS, 'lens')
        if (!lensKind) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'Usage: metis work lens <learning|life|evolution> [--json]',
          )
        }
        if (lensKind === 'learning') {
          const view = kernel.getLearningLens()
          const lines = [
            `Learning Lens (${view.generatedAt})`,
            `  Total: ${view.stats.total} | Mastered: ${view.stats.mastered} | Due now: ${view.stats.dueNowCount} | Avg retention: ${Math.round(view.stats.averageRetention * 100)}%`,
            `  Tide: <=24h=${view.tide.within24h.length}, <=7d=${view.tide.within7d.length}, <=14d=${view.tide.within14d.length}, stable=${view.tide.stable.length}`,
            `  Prerequisite frontier: ${view.prerequisiteFrontier.length}`,
          ]
          for (const item of view.dueNow.slice(0, 10)) {
            lines.push(
              `  [DUE] ${item.work.id}  R=${Math.round(item.retrievability * 100)}%  S=${item.stabilityDays}d  ${item.work.title}`,
            )
          }
          return respond(view, lines.join('\n'))
        }
        if (lensKind === 'life') {
          const view = kernel.getLifeLens()
          const lines = [
            `Life Rhythm Lens (${view.generatedAt})`,
            `  Rhythms: ${view.stats.totalRhythms} | Gentle nudges: ${view.stats.dueForGentleNudgeCount} | Check-ins (7d): ${view.stats.totalCheckIns7d}`,
          ]
          for (const pillar of view.pillarSummary) {
            lines.push(
              `  [${pillar.pillar}] rhythms=${pillar.totalRhythms} nudges=${pillar.dueForGentleNudge} checkIns7d=${pillar.recentCheckIns7d}`,
            )
          }
          for (const item of view.rhythms.slice(0, 10)) {
            lines.push(
              `  ${item.dueForGentleNudge ? '[NUDGE]' : '[OK]   '} ${item.work.id}  streak=${item.currentStreak} (best=${item.bestStreak})  ${item.work.title}`,
            )
          }
          return respond(view, lines.join('\n'))
        }
        const windowDays = parsePositiveIntFlag(getFlag(parsed, 'window-days'), 'window-days')
        const minOccurrences = parsePositiveIntFlag(getFlag(parsed, 'min'), 'min')
        const view = kernel.getEvolutionLens({ windowDays, minOccurrences })
        const lines = [
          `Evolution Lens (${view.generatedAt}, window=${view.windowDays}d, min=${view.minOccurrences})`,
          `  Friction clusters: ${view.stats.clusterCount} | Open MetaWorks: ${view.stats.openMetaWorkCount} | Unaddressed: ${view.stats.unaddressedClusterCount}`,
        ]
        for (const cluster of view.clusters.slice(0, 10)) {
          lines.push(
            `  [${cluster.patternKey}] x${cluster.count}  ${cluster.suggestedProposal.title}`,
          )
        }
        return respond(view, lines.join('\n'))
      }

      case 'checkin': {
        const workId = parsed.positional[1] as WorkId | undefined
        if (!workId) {
          throw new WorkKernelError(
            'ERR_INVALID_INPUT',
            'Usage: metis work checkin <workId> [--skip] [--note <text>] [--json]',
          )
        }
        const outcome = hasBoolFlag(parsed, 'skip') ? 'skipped' : 'completed'
        const res = kernel.recordLifeCheckIn(workId, {
          outcome,
          note: getFlag(parsed, 'note'),
          actor: getFlag(parsed, 'actor') ?? 'human',
        })
        return respond(
          res,
          `Checked in ${res.work.id} (${res.outcome}): streak=${res.currentStreak} (best=${res.bestStreak}), next=${res.nextGentleWindowAt}`,
        )
      }

      case 'evolve': {
        const windowDays = parsePositiveIntFlag(getFlag(parsed, 'window-days'), 'window-days')
        const minOccurrences = parsePositiveIntFlag(getFlag(parsed, 'min'), 'min')
        const shouldPropose = hasBoolFlag(parsed, 'propose')

        if (shouldPropose) {
          const res = await kernel.proposeMetaWorks({
            windowDays,
            minOccurrences,
            actor: getFlag(parsed, 'actor') ?? 'lens:evolution',
          })
          const lines = [
            `Double-Loop Evolution (${res.generatedAt}, window=${res.windowDays}d, min=${res.minOccurrences})`,
            `  Clusters: ${res.clusters.length} | Proposed MetaWorks: ${res.createdWorks.length} | Skipped existing: ${res.skippedPatterns.length}`,
          ]
          for (const created of res.createdWorks) {
            lines.push(
              `  [+] ${created.id}  [${String(created.traits.frictionPattern ?? '')}]  ${created.title}`,
            )
          }
          return respond(res, lines.join('\n'))
        }

        const view = kernel.getEvolutionLens({ windowDays, minOccurrences })
        const lines = [
          `Double-Loop Evolution Preview (${view.generatedAt}, window=${view.windowDays}d, min=${view.minOccurrences})`,
          `  Clusters: ${view.stats.clusterCount} | Open MetaWorks: ${view.stats.openMetaWorkCount} | Unaddressed: ${view.stats.unaddressedClusterCount}`,
        ]
        if (view.clusters.length === 0) {
          lines.push('  No recurring friction clusters detected.')
        } else {
          for (const cluster of view.clusters.slice(0, 10)) {
            lines.push(
              `  [${cluster.patternKey}] x${cluster.count}  ${cluster.suggestedProposal.title}`,
            )
          }
        }
        return respond(view, lines.join('\n'))
      }

      case 'recall': {
        const query = parsed.positional.slice(1).join(' ').trim()
        if (!query) {
          throw new WorkKernelError('ERR_INVALID_INPUT', 'Usage: metis work recall <query>')
        }
        const limit = parsePositiveIntFlag(getFlag(parsed, 'limit'), 'limit') ?? 10
        const hits = await kernel.recall(query, {
          workId: getFlag(parsed, 'work') as WorkId | undefined,
          projectKey: getFlag(parsed, 'project'),
          onlyFresh: !hasBoolFlag(parsed, 'all'),
          limit,
        })
        const lines =
          hits.length === 0
            ? `No memory hits for "${query}".`
            : hits
                .map(
                  (h, i) =>
                    `${i + 1}. [${h.source}] ${h.provenanceRef}  score=${h.score.toFixed(2)}  ${h.title}`,
                )
                .join('\n')
        return respond({ query, hits }, lines)
      }

      case 'mcp': {
        for (const flag of ['role', 'work', 'actor', 'max-bytes']) {
          if (getFlagAll(parsed, flag).length > 1) {
            throw new WorkKernelError(
              'ERR_INVALID_INPUT',
              `Duplicate option --${flag} is not allowed`,
            )
          }
        }
        const role =
          parseEnumValue<WorkMcpRole>(getFlag(parsed, 'role'), WORK_MCP_ROLES, 'mcp role') ??
          'execute'
        const boundWorkId = getFlag(parsed, 'work') as WorkId | undefined
        if (boundWorkId) {
          kernel.requireWork(boundWorkId)
        }
        const maxMessageBytes = parsePositiveIntFlag(getFlag(parsed, 'max-bytes'), 'max-bytes')
        const server = createWorkMcpServer(kernel, {
          role,
          boundWorkId,
          actor: getFlag(parsed, 'actor'),
          cwd: deps.cwd,
        })
        await serveWorkMcpStdio({
          server,
          input: deps.stdin ?? process.stdin,
          output: deps.stdoutStream ?? process.stdout,
          maxMessageBytes,
          signal: deps.signal,
        })
        return finish(0, '', '', { role, boundWorkId: boundWorkId ?? null })
      }

      default:
        throw new WorkKernelError(
          'ERR_INVALID_INPUT',
          `Unknown subcommand '${command}'. Run 'metis work --help' for available commands.`,
        )
    }
  } catch (error) {
    const code = error instanceof WorkKernelError ? error.code : 'ERR_UNKNOWN'
    const message = error instanceof Error ? error.message : String(error)
    const details = error instanceof WorkKernelError ? error.details : undefined
    if (jsonMode) {
      const payload = { ok: false, error: { code, message, details } }
      return finish(1, JSON.stringify(payload), '', payload)
    }
    return finish(1, '', `Error [${code}]: ${message}`)
  } finally {
    if (ownedKernel && kernel) {
      kernel.close()
    }
  }
}
