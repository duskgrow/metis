import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { MetisRoleSpec } from '@metis/protocol'
import { composeMetisPromptStack, detectModelPromptTrait } from '../src/prompt-stack.ts'
import { BUILTIN_METIS_ROLES } from '../src/roles.ts'

describe('Metis 3-layer engine-neutral prompt stack', () => {
  it('detects coarse model-family traits without brittle minor release numbers', () => {
    assert.equal(detectModelPromptTrait('gemini-3-pro'), 'gemini')
    assert.equal(detectModelPromptTrait('models/gemini-2.5-flash'), 'gemini')
    assert.equal(detectModelPromptTrait('gemma-3-27b'), 'gemini')

    assert.equal(detectModelPromptTrait('gpt-5'), 'gpt')
    assert.equal(detectModelPromptTrait('openai/gpt-5.4-codex'), 'gpt')
    assert.equal(detectModelPromptTrait('o3-mini'), 'gpt')
    assert.equal(detectModelPromptTrait('o4-preview'), 'gpt')

    assert.equal(detectModelPromptTrait('claude-sonnet-4'), 'claude')
    assert.equal(detectModelPromptTrait('anthropic/claude-opus-next'), 'claude')

    assert.equal(detectModelPromptTrait('deepseek-reasoner'), 'generic')
    assert.equal(detectModelPromptTrait(undefined), 'generic')
    assert.equal(detectModelPromptTrait(''), 'generic')
  })

  it('composes strictly static Layer 1/2A/2B without volatile Work Context, and excludes reviewer from Work-bound DELEGATION_ROSTER (D2)', () => {
    const orchestrator = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!

    const standaloneStack = composeMetisPromptStack({
      role: orchestrator,
      availableRoles: BUILTIN_METIS_ROLES,
      modelId: 'gemini-3-pro',
    })
    assert.deepEqual(
      standaloneStack.sections.map((s) => s.id),
      ['metis-identity', 'metis-role', 'metis-runtime-boundaries'],
    )
    assert.equal(standaloneStack.combinedText.includes('# Work Context'), false)
    assert.match(standaloneStack.sections[0]!.content, /Metis/)
    assert.match(standaloneStack.sections[0]!.content, /METIS_HOME/)
    assert.match(standaloneStack.sections[0]!.content, /REFUSAL_IS_FINAL/)
    assert.match(standaloneStack.sections[1]!.content, /<TOOL_CALL_MANDATE>/)
    assert.match(standaloneStack.sections[2]!.content, /<ROLE_BOUNDARIES>/)
    assert.match(standaloneStack.sections[2]!.content, /<DELEGATION_ROSTER>/)
    // Standalone non-Work orchestrator retains reviewer, worker, explorer, planner
    assert.equal(standaloneStack.sections[2]!.content.includes('| `chief` |'), false)
    assert.ok(standaloneStack.sections[2]!.content.includes('| `worker` |'))
    assert.ok(standaloneStack.sections[2]!.content.includes('| `explorer` |'))
    assert.ok(standaloneStack.sections[2]!.content.includes('| `reviewer` |'))
    assert.match(standaloneStack.sections[2]!.content, /wait_ms/)
    assert.match(standaloneStack.sections[2]!.content, /notify_on_complete/)
    assert.match(standaloneStack.sections[2]!.content, /<METIS_CHILD_NOTIFICATION>/)
    assert.equal(/DeepSeek Harness/i.test(standaloneStack.combinedText), false)

    // D2: Work-bound orchestrator structurally omits reviewer from DELEGATION_ROSTER
    const workBoundStack = composeMetisPromptStack({
      role: orchestrator,
      availableRoles: BUILTIN_METIS_ROLES,
      delegationContext: { workBound: true },
      modelId: 'gemini-3-pro',
    })
    assert.equal(workBoundStack.sections[2]!.content.includes('| `reviewer` |'), false)
    assert.ok(workBoundStack.sections[2]!.content.includes('| `worker` |'))
    assert.ok(workBoundStack.sections[2]!.content.includes('| `explorer` |'))

    const gptStack = composeMetisPromptStack({
      role: orchestrator,
      modelId: 'openai/gpt-5-codex',
    })
    assert.deepEqual(
      gptStack.sections.map((s) => s.id),
      ['metis-identity', 'metis-role', 'metis-runtime-boundaries'],
    )
    assert.match(gptStack.sections[1]!.content, /stop condition/i)

    // includeIdentity: false (used by DSH agent-base which already registers metis-identity)
    const claudeDshStack = composeMetisPromptStack({
      role: orchestrator,
      modelId: 'claude-sonnet-4',
      includeIdentity: false,
    })
    assert.deepEqual(
      claudeDshStack.sections.map((s) => s.id),
      ['metis-role', 'metis-runtime-boundaries'],
    )
    assert.match(claudeDshStack.sections[0]!.content, /parallel/i)
    assert.equal(/DeepSeek Harness/i.test(claudeDshStack.combinedText), false)
  })

  it('injects custom user roles into DELEGATION_ROSTER, honors DELEGATED_SUBAGENT and depth exhaustion, and appends promptAppend', () => {
    const orchestrator = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!
    const customImageGen: MetisRoleSpec = {
      schemaVersion: 1,
      id: 'image-gen',
      name: '生图专员',
      description: 'Generate bespoke illustrations and assets.',
      capabilities: ['fs.read', 'media.generate_image'],
      permissions: { sandbox: 'read-only', onAsk: 'deny' },
      delegation: { allow: [], maxDepth: 0, interaction: 'one_shot' },
      dispatch: {
        category: 'specialist',
        costTier: 'standard',
        delegatable: true,
        useWhen: ['Creating diagrams or illustrations'],
      },
      prompt: 'Generate images directly.',
    }

    const rosterStack = composeMetisPromptStack({
      role: { ...orchestrator, promptAppend: 'Always verify docs before finishing.' },
      availableRoles: [...BUILTIN_METIS_ROLES, customImageGen],
      delegationContext: { currentDepth: 0, effectiveMaxDepth: 2 },
    })
    const roleSection = rosterStack.sections.find((s) => s.id === 'metis-role')!
    const runtimeSection = rosterStack.sections.find((s) => s.id === 'metis-runtime-boundaries')!
    assert.match(roleSection.content, /Always verify docs before finishing\./)
    assert.ok(runtimeSection.content.includes('| `worker` | `image-gen` |'))
    assert.ok(runtimeSection.content.includes('[archetype=orchestrator]'))

    // Depth-exhausted continuable subagent gets DELEGATED_SUBAGENT + DELEGATION_BUDGET_EXHAUSTED, no roster
    const exhaustedStack = composeMetisPromptStack({
      role: orchestrator,
      availableRoles: [...BUILTIN_METIS_ROLES, customImageGen],
      delegationContext: {
        isSubagent: true,
        parentRoleId: 'chief',
        parentRoleName: '工作幕僚',
        subagentMode: 'continuable',
        currentDepth: 2,
        effectiveMaxDepth: 2,
      },
    })
    const exhaustedRuntime = exhaustedStack.sections.find(
      (s) => s.id === 'metis-runtime-boundaries',
    )!
    assert.match(exhaustedRuntime.content, /<DELEGATED_SUBAGENT>/)
    assert.match(exhaustedRuntime.content, /continuable/)
    assert.match(exhaustedRuntime.content, /<DELEGATION_BUDGET_EXHAUSTED>/)
    assert.equal(exhaustedRuntime.content.includes('<DELEGATION_ROSTER>'), false)
  })

  it('applies role promptOverlays matching trait and exact modelId without duplicating identical content', () => {
    const customRole: MetisRoleSpec = {
      schemaVersion: 1,
      id: 'overlay-tester',
      name: 'Overlay Tester',
      description: 'Tests per-model overlays',
      capabilities: ['fs.read'],
      permissions: { sandbox: 'read-only' },
      promptOverlays: {
        gemini: 'TRAIT_GEMINI_OVERLAY',
        'gemini-custom-preview': 'EXACT_MODEL_OVERLAY',
      },
      prompt: 'Base prompt text.',
    }

    const stack = composeMetisPromptStack({
      role: customRole,
      modelId: 'gemini-custom-preview',
    })
    const roleSection = stack.sections.find((s) => s.id === 'metis-role')!
    assert.match(roleSection.content, /Base prompt text\./)
    assert.match(roleSection.content, /TRAIT_GEMINI_OVERLAY/)
    assert.match(roleSection.content, /EXACT_MODEL_OVERLAY/)
  })

  it('Chief v2 retirement: built-in roles exclude chief and orchestrator DELEGATION_ROSTER stays concise', () => {
    assert.equal(
      BUILTIN_METIS_ROLES.some((r) => r.id === 'chief'),
      false,
    )
    const orchestratorRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!
    const orchStack = composeMetisPromptStack({
      role: orchestratorRole,
      availableRoles: BUILTIN_METIS_ROLES,
    })
    const orchBoundaries = orchStack.sections.find((s) => s.id === 'metis-runtime-boundaries')!
    assert.match(orchBoundaries.content, /omit `wait_ms` by default/)
    assert.doesNotMatch(orchBoundaries.content, /Chief Non-Blocking Async/)
  })
})
