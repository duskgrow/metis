import type { HostSessionConfigOption } from '@metis/protocol'

export type CanonicalSessionConfigCategory = 'mode' | 'model' | 'effort'

const MODEL_CONFIG_IDS: ReadonlySet<string> = new Set(['model'])
const MODE_CONFIG_IDS: ReadonlySet<string> = new Set([
  'mode',
  'permission_mode',
  'approval_mode',
])
const EFFORT_CONFIG_IDS: ReadonlySet<string> = new Set([
  'thought_level',
  'thoughtlevel',
  'reasoning_effort',
  'thinking_level',
  'effort',
  'variant',
])

/**
 * Classify a session `configOption` as one of the canonical toolbar controls
 * (`mode`, `model`, `effort`), or `undefined` when it is an extra/overflow option.
 */
export function getCanonicalConfigOptionCategory(
  option: Pick<HostSessionConfigOption, 'id' | 'category'>,
): CanonicalSessionConfigCategory | undefined {
  const idLower = option.id.trim().toLowerCase()
  const catLower = option.category?.trim().toLowerCase() ?? ''

  if (MODEL_CONFIG_IDS.has(idLower) || catLower === 'model') {
    return 'model'
  }
  if (MODE_CONFIG_IDS.has(idLower) || catLower === 'mode') {
    return 'mode'
  }
  if (
    EFFORT_CONFIG_IDS.has(idLower) ||
    catLower.includes('thought') ||
    catLower.includes('reason') ||
    catLower.includes('think') ||
    catLower.includes('effort')
  ) {
    return 'effort'
  }
  return undefined
}

export interface PartitionedSessionConfigOptions {
  readonly canonical: {
    readonly mode?: HostSessionConfigOption
    readonly model?: HostSessionConfigOption
    readonly effort?: HostSessionConfigOption
  }
  readonly extra: readonly HostSessionConfigOption[]
}

/**
 * Separate canonical toolbar config options (`mode`, `model`, `effort`) from
 * generic overflow options (`select` & `boolean`) exposed in a secondary popover.
 */
export function partitionSessionConfigOptions(
  options: readonly HostSessionConfigOption[] | undefined,
): PartitionedSessionConfigOptions {
  if (!options || options.length === 0) {
    return { canonical: {}, extra: [] }
  }

  let mode: HostSessionConfigOption | undefined
  let model: HostSessionConfigOption | undefined
  let effort: HostSessionConfigOption | undefined
  const extra: HostSessionConfigOption[] = []

  for (const option of options) {
    const category = getCanonicalConfigOptionCategory(option)
    if (category === 'mode' && !mode) {
      mode = option
    } else if (category === 'model' && !model) {
      model = option
    } else if (category === 'effort' && !effort) {
      effort = option
    } else {
      extra.push(option)
    }
  }

  return {
    canonical: {
      ...(mode !== undefined ? { mode } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
    },
    extra,
  }
}

/** Return only the non-canonical overflow config options. */
export function getExtraSessionConfigOptions(
  options: readonly HostSessionConfigOption[] | undefined,
): readonly HostSessionConfigOption[] {
  return partitionSessionConfigOptions(options).extra
}

/**
 * Determine whether a single config option currently differs from its default
 * (comparing against `option.defaultValue` first, then optional `baselineDefault`).
 */
export function isConfigOptionNonDefault(
  option: HostSessionConfigOption,
  baselineDefault?: string | boolean,
): boolean {
  const expectedDefault =
    option.defaultValue !== undefined ? option.defaultValue : baselineDefault
  if (expectedDefault === undefined) return false
  return option.currentValue !== expectedDefault
}

/**
 * Count how many config options currently diverge from their default values
 * (useful for displaying an active-override badge on an overflow options trigger).
 */
export function countNonDefaultConfigOptions(
  options: readonly HostSessionConfigOption[] | undefined,
  baselineDefaults?: Readonly<Record<string, string | boolean>>,
): number {
  if (!options || options.length === 0) return 0
  let count = 0
  for (const option of options) {
    if (isConfigOptionNonDefault(option, baselineDefaults?.[option.id])) {
      count += 1
    }
  }
  return count
}
