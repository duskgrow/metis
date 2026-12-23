import type { MetisRoleSpec } from '@metis/protocol'

export type ModelPromptTrait = 'gemini' | 'gpt' | 'claude' | 'generic'

export interface MetisPromptSection {
  readonly id: string
  readonly content: string
}

export interface ComposeMetisPromptStackInput {
  readonly role: MetisRoleSpec
  readonly modelId?: string
  readonly brandName?: string
  readonly workContext?: string
  readonly includeIdentity?: boolean
}

export interface ComposedMetisPromptStack {
  readonly sections: readonly MetisPromptSection[]
  readonly combinedText: string
}

const GPT_FAMILY_RE = /(?:^|[/_:\s-])(?:gpt|codex|chatgpt|o1|o3|o4)(?:$|[._:\s-])/i

/**
 * Detect a coarse model-family behavioral prompt trait without keying on brittle
 * minor release numbers.
 */
export function detectModelPromptTrait(modelId?: string): ModelPromptTrait {
  const normalized = modelId?.trim().toLowerCase()
  if (!normalized) return 'generic'
  if (normalized.includes('claude')) return 'claude'
  if (normalized.includes('gemini') || normalized.includes('gemma')) return 'gemini'
  if (GPT_FAMILY_RE.test(normalized) || normalized.includes('openai/')) return 'gpt'
  return 'generic'
}

const TRAIT_CALIBRATION_DELTAS: Readonly<Record<ModelPromptTrait, string>> = {
  gemini: [
    '<TOOL_CALL_MANDATE>',
    '- Never simulate, fabricate, or narrate tool calls or command outputs in plain text; invoke real tools directly.',
    '- Classify intent, constraints, and permission scope before acting, and ground every conclusion in observed tool results.',
    '</TOOL_CALL_MANDATE>',
  ].join('\n'),
  gpt: [
    'Execution Calibration:',
    '- Lead with the core principle or invariant, define a clear stop condition, and execute cleanly to completion.',
    '- Avoid unnecessary mid-turn check-in questions unless blocked by genuine ambiguity, missing credentials, or a permission boundary.',
  ].join('\n'),
  claude: [
    'Execution Calibration:',
    '- Fan out independent read, search, and verification tool calls in parallel.',
    '- Stop cleanly once verification passes without redundant re-reads or out-of-scope edits.',
  ].join('\n'),
  generic: [
    'Execution Calibration:',
    '- Use real tools for all inspection and verification, respect declared role permissions, and stop once the requested outcome is verified.',
  ].join('\n'),
}

function buildLayer1Identity(brandName: string): string {
  return [
    `You are an agent operating inside ${brandName}, an independent personal multi-machine workbench.`,
    'Respect host and METIS_HOME state boundaries: never write hidden platform configuration or secrets into user repositories.',
    'Glass Box clarity: surface key tradeoffs, assumptions, blindspots, and verification gaps concisely and honestly.',
    'REFUSAL_IS_FINAL: A permission denial or refusal by the user or policy engine is final for that intended action; never work around a refusal with another tool, command, or path—report the block or ask the user instead.',
  ].join('\n')
}

function buildLayer2Role(role: MetisRoleSpec, modelId?: string): string {
  const trait = detectModelPromptTrait(modelId)
  const blocks: string[] = []

  const headerLines = [`# Role: ${role.name} (${role.id})`]
  if (role.description.trim().length > 0) {
    headerLines.push(role.description.trim())
  }
  blocks.push(headerLines.join('\n'))

  const rolePrompt = role.prompt.trim()
  if (rolePrompt.length > 0) {
    blocks.push(rolePrompt)
  }

  blocks.push(TRAIT_CALIBRATION_DELTAS[trait])

  const overlays = role.promptOverlays
  if (overlays) {
    const added = new Set<string>()
    const traitOverlay = overlays[trait]?.trim()
    if (traitOverlay) {
      blocks.push(traitOverlay)
      added.add(traitOverlay)
    }
    const trimmedModelId = modelId?.trim()
    if (trimmedModelId && trimmedModelId !== trait) {
      const exactOverlay = overlays[trimmedModelId]?.trim()
      if (exactOverlay && !added.has(exactOverlay)) {
        blocks.push(exactOverlay)
        added.add(exactOverlay)
      }
    }
  }

  return blocks.join('\n\n')
}

/**
 * Compose Metis' 3-layer engine-neutral prompt stack:
 * - Layer 1 (`metis-identity`): identity, METIS_HOME boundary, Glass Box, REFUSAL_IS_FINAL
 * - Layer 2 (`metis-role`): role spec prompt + model-family trait delta + promptOverlays
 * - Layer 3 (`metis-work-context`): optional Work OS / session task context
 */
export function composeMetisPromptStack(
  input: ComposeMetisPromptStackInput,
): ComposedMetisPromptStack {
  const brandName = input.brandName?.trim() || 'Metis'
  const includeIdentity = input.includeIdentity !== false
  const sections: MetisPromptSection[] = []

  if (includeIdentity) {
    sections.push({
      id: 'metis-identity',
      content: buildLayer1Identity(brandName),
    })
  }

  sections.push({
    id: 'metis-role',
    content: buildLayer2Role(input.role, input.modelId),
  })

  const workContext = input.workContext?.trim()
  if (workContext && workContext.length > 0) {
    sections.push({
      id: 'metis-work-context',
      content: `# Work Context\n\n${workContext}`,
    })
  }

  return {
    sections,
    combinedText: sections.map((section) => section.content).join('\n\n'),
  }
}
