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

  it('composes Layer 1 (identity + REFUSAL_IS_FINAL), Layer 2 (role + trait delta), runtime boundaries, and optional Layer 3 without upstream branding', () => {
    const orchestrator = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!

    const geminiStack = composeMetisPromptStack({
      role: orchestrator,
      availableRoles: BUILTIN_METIS_ROLES,
      modelId: 'gemini-3-pro',
      workContext: 'Work item wrk_42: implement permission engine.',
    })
    assert.deepEqual(
      geminiStack.sections.map((s) => s.id),
      ['metis-identity', 'metis-role', 'metis-runtime-boundaries', 'metis-work-context'],
    )
    assert.match(geminiStack.sections[0]!.content, /Metis/)
    assert.match(geminiStack.sections[0]!.content, /METIS_HOME/)
    assert.match(geminiStack.sections[0]!.content, /REFUSAL_IS_FINAL/)
    assert.match(geminiStack.sections[1]!.content, /<TOOL_CALL_MANDATE>/)
    assert.match(geminiStack.sections[2]!.content, /<ROLE_BOUNDARIES>/)
    assert.match(geminiStack.sections[2]!.content, /<DELEGATION_ROSTER>/)
    // Non-delegatable chief must NOT appear in orchestrator's delegation roster
    assert.equal(geminiStack.sections[2]!.content.includes('| `chief` |'), false)
    assert.ok(geminiStack.sections[2]!.content.includes('| `worker` |'))
    assert.ok(geminiStack.sections[2]!.content.includes('| `explorer` |'))
    assert.match(geminiStack.sections[2]!.content, /wait_ms/)
    assert.match(geminiStack.sections[2]!.content, /notify_on_complete/)
    assert.match(geminiStack.sections[2]!.content, /<METIS_CHILD_NOTIFICATION>/)
    assert.match(geminiStack.sections[3]!.content, /wrk_42/)
    assert.equal(/DeepSeek Harness/i.test(geminiStack.combinedText), false)

    // Without workContext -> Layer 3 omitted
    const gptStack = composeMetisPromptStack({
      role: orchestrator,
      modelId: 'openai/gpt-5-codex',
      workContext: '   ',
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
    assert.ok(runtimeSection.content.includes('| `image-gen` |'))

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

  it('Work 1: instructs Chief to use non-blocking fire-and-forget async dispatch (omit wait_ms/wait) in role prompt and DELEGATION_ROSTER', () => {
    const chiefRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'chief')!
    const orchestratorRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!
    const chiefStack = composeMetisPromptStack({
      role: chiefRole,
      availableRoles: BUILTIN_METIS_ROLES,
    })
    const chiefRoleSection = chiefStack.sections.find((s) => s.id === 'metis-role')!
    const chiefBoundaries = chiefStack.sections.find((s) => s.id === 'metis-runtime-boundaries')!
    assert.match(chiefRoleSection.content, /omit `wait_ms` and `wait`/i)
    assert.match(chiefBoundaries.content, /Chief Non-Blocking Async/)
    assert.match(chiefBoundaries.content, /wait_ms = 0/)
    assert.doesNotMatch(chiefBoundaries.content, /up to 120000 ms/)

    const orchStack = composeMetisPromptStack({
      role: orchestratorRole,
      availableRoles: BUILTIN_METIS_ROLES,
    })
    const orchBoundaries = orchStack.sections.find((s) => s.id === 'metis-runtime-boundaries')!
    assert.match(orchBoundaries.content, /omit `wait_ms` by default/)
  })
})
