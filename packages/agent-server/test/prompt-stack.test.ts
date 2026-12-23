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

  it('composes Layer 1 (identity + REFUSAL_IS_FINAL), Layer 2 (role + trait delta), and optional Layer 3 without upstream branding', () => {
    const defaultRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'default')!

    const geminiStack = composeMetisPromptStack({
      role: defaultRole,
      modelId: 'gemini-3-pro',
      workContext: 'Work item wrk_42: implement permission engine.',
    })
    assert.deepEqual(
      geminiStack.sections.map((s) => s.id),
      ['metis-identity', 'metis-role', 'metis-work-context'],
    )
    assert.match(geminiStack.sections[0]!.content, /Metis/)
    assert.match(geminiStack.sections[0]!.content, /METIS_HOME/)
    assert.match(geminiStack.sections[0]!.content, /REFUSAL_IS_FINAL/)
    assert.match(geminiStack.sections[1]!.content, /<TOOL_CALL_MANDATE>/)
    assert.match(geminiStack.sections[2]!.content, /wrk_42/)
    assert.equal(/DeepSeek Harness/i.test(geminiStack.combinedText), false)

    // Without workContext -> Layer 3 omitted
    const gptStack = composeMetisPromptStack({
      role: defaultRole,
      modelId: 'openai/gpt-5-codex',
      workContext: '   ',
    })
    assert.deepEqual(
      gptStack.sections.map((s) => s.id),
      ['metis-identity', 'metis-role'],
    )
    assert.match(gptStack.sections[1]!.content, /stop condition/i)

    // includeIdentity: false (used by DSH agent-base which already registers metis-identity)
    const claudeDshStack = composeMetisPromptStack({
      role: defaultRole,
      modelId: 'claude-sonnet-4',
      includeIdentity: false,
    })
    assert.deepEqual(
      claudeDshStack.sections.map((s) => s.id),
      ['metis-role'],
    )
    assert.match(claudeDshStack.sections[0]!.content, /parallel/i)
    assert.equal(/DeepSeek Harness/i.test(claudeDshStack.combinedText), false)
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
})
