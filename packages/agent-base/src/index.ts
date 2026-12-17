export const name = 'metis-base'

export interface MetisBaseConfig {
  readonly brandName?: string
  readonly personaNote?: string
}

type MetisPermissionMode = 'plan' | 'default' | 'auto-edit' | 'full-access'

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'zsh',
  'fish',
  'sh',
  'dash',
  'ksh',
  'ksh93',
  'mksh',
  'pwsh',
  'powershell',
  'cmd',
])

const FILE_MUTATION_TOOL_NAMES = new Set(['write', 'edit', 'apply_patch'])

/**
 * Map a DSH permission preset name (including legacy upstream presets still
 * present in older Session logs) to Metis' canonical permission mode.
 */
export function permissionModeFromPreset(
  preset: string | undefined,
): MetisPermissionMode | undefined {
  switch (preset?.trim()) {
    case 'plan':
    case 'read-only':
      return 'plan'
    case 'default':
    case 'workspace-write':
      return 'default'
    case 'auto-edit':
      return 'auto-edit'
    case 'full-access':
    case 'danger-full-access':
      return 'full-access'
    default:
      return undefined
  }
}

/**
 * Whether a tool call needs a Metis approval prompt under the given mode.
 * `plan` is enforced by the read-only sandbox; `full-access` never prompts.
 */
export function toolRequiresMetisApproval(
  mode: MetisPermissionMode | undefined,
  toolName: string,
): boolean {
  if (mode === 'default') {
    return (
      SHELL_TOOL_NAMES.has(toolName) || FILE_MUTATION_TOOL_NAMES.has(toolName)
    )
  }
  if (mode === 'auto-edit') return SHELL_TOOL_NAMES.has(toolName)
  return false
}

/**
 * Structural view of the DSH services this plugin consumes. Keeping the
 * contracts structural preserves the runtime adapter isolation boundary.
 */
interface PermissionPresetsLike {
  current(session: unknown): string
}

interface ToolExecutionLike {
  readonly name: string
  readonly agent?: { readonly session?: unknown }
  readonly parent?: unknown
}

type PreToolDecisionLike =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly reason: string }
  | { readonly kind: 'cancel' }
  | {
      readonly kind: 'ask'
      readonly reason?: string
      readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
    }

interface ToolScopeLike {
  readonly permissionPresets?: PermissionPresetsLike
  on(
    event: 'tools/pre-execute',
    listener: (
      exec: ToolExecutionLike,
      next: () => Promise<PreToolDecisionLike>,
    ) => Promise<PreToolDecisionLike>,
    options?: { readonly prepend?: boolean },
  ): unknown
}

export function apply(ctx: Record<string, any>, config: MetisBaseConfig = {}): void {
  const brandName = config.brandName ?? 'Metis'
  const personaNote = config.personaNote?.trim()

  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (spCtx: Record<string, any>) => {
      if (typeof spCtx.systemPrompt?.section === 'function') {
        const lines = [
          `You are running inside ${brandName}, a personal multi-machine agent platform built on DeepSeek Harness.`,
        ]
        if (personaNote) lines.push(personaNote)
        spCtx.effect?.(() =>
          spCtx.systemPrompt.section('metis-identity', {
            content: lines.join('\n'),
          }),
        )
      }
    })

    ctx.inject(['tools', 'permissionPresets'], (scope: ToolScopeLike) => {
      const permissionPresets =
        scope.permissionPresets ?? (ctx.permissionPresets as PermissionPresetsLike | undefined)
      if (typeof permissionPresets?.current !== 'function') return
      scope.on(
        'tools/pre-execute',
        async (exec, next) => {
          // The outer PTC run_code transport is not a real side effect itself;
          // its nested tool dispatches pass through this gate individually.
          if (exec.parent === undefined && exec.name === 'run_code') return next()
          const session = exec.agent?.session
          if (session === undefined) return next()
          const preset = permissionPresets.current(session)
          const mode = permissionModeFromPreset(preset)
          if (!toolRequiresMetisApproval(mode, exec.name)) return next()
          const downstream = await next()
          if (downstream.kind !== 'allow') return downstream
          return {
            kind: 'ask',
            reason: `permission mode "${preset}" requires approval before running tool "${exec.name}"`,
            displayReason: {
              en: `Permission mode "${preset}" requires approval before running "${exec.name}".`,
              zh: `当前权限模式需经人工确认后才会执行工具「${exec.name}」。`,
            },
          }
        },
        { prepend: true },
      )
    })
  }
}
