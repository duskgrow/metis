import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL?.includes('/renderer/bridge/')
    ) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(candidate))) {
        return { url: pathToFileURL(fileURLToPath(candidate)).href, shortCircuit: true }
      }
    }
    return nextResolve(specifier, context)
  },
})

const { normalizeModelCatalog } = await import('../renderer/bridge/dsh-model-normalizers.ts')

test('normalizeModelCatalog preserves raw upstream effort labels without Chinese translation', () => {
  const { entries } = normalizeModelCatalog({
    routableProviders: ['openai', 'anthropic', 'google', 'custom'],
    groups: [
      {
        id: 'openai',
        name: 'OpenAI',
        models: [
          {
            id: 'gpt-5.4-codex',
            name: 'GPT-5.4 Codex',
            reasoning: {
              defaultEffort: 'high',
              efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
            },
          },
        ],
      },
      {
        id: 'anthropic',
        name: 'Anthropic',
        models: [
          {
            id: 'claude-sonnet-4-6',
            name: 'Claude Sonnet 4.6',
            reasoning: {
              defaultEffort: 'high',
              efforts: [
                { id: 'low', label: 'low', description: 'Faster responses' },
                { id: 'high', label: 'high', description: 'high' },
                { id: 'max', name: 'Max', description: 'Deep reasoning' },
              ],
            },
          },
        ],
      },
      {
        id: 'google',
        name: 'Google',
        models: [
          {
            id: 'gemini-2.5-pro',
            name: 'Gemini 2.5 Pro',
            reasoning: true,
          },
        ],
      },
      {
        id: 'custom',
        name: 'Custom',
        models: [
          {
            id: 'toggle-model',
            name: 'Toggle Model',
            reasoning: {
              defaultEffort: 'off',
              efforts: [
                { id: 'off', label: 'off' },
                { id: 'on', label: 'reasoning' },
              ],
            },
          },
          {
            id: 'plain-model',
            name: 'Plain Model',
            reasoning: false,
          },
        ],
      },
    ],
  })

  const codex = entries.find((m) => m.id === 'gpt-5.4-codex')
  assert.ok(codex)
  assert.equal(codex.reasoning.kind, 'levels')
  assert.equal(codex.reasoning.defaultLevel, 'high')
  assert.deepEqual(
    codex.reasoning.levels.map((l) => ({ id: l.id, label: l.label, hint: l.hint })),
    [
      { id: 'minimal', label: 'minimal', hint: undefined },
      { id: 'low', label: 'low', hint: undefined },
      { id: 'medium', label: 'medium', hint: undefined },
      { id: 'high', label: 'high', hint: 'recommended' },
      { id: 'xhigh', label: 'xhigh', hint: 'intensive' },
    ],
  )

  const claude = entries.find((m) => m.id === 'claude-sonnet-4-6')
  assert.ok(claude)
  assert.equal(claude.reasoning.kind, 'levels')
  assert.deepEqual(claude.reasoning.levels, [
    { id: 'low', label: 'low', fullLabel: 'Faster responses' },
    { id: 'high', label: 'high', hint: 'recommended' },
    { id: 'max', label: 'Max', fullLabel: 'Deep reasoning', hint: 'intensive' },
  ])

  const gemini = entries.find((m) => m.id === 'gemini-2.5-pro')
  assert.ok(gemini)
  assert.deepEqual(gemini.reasoning, { kind: 'toggle', defaultEnabled: true, label: 'thinking' })

  const toggleModel = entries.find((m) => m.id === 'toggle-model')
  assert.ok(toggleModel)
  assert.deepEqual(toggleModel.reasoning, { kind: 'toggle', defaultEnabled: false, label: 'reasoning' })

  const plain = entries.find((m) => m.id === 'plain-model')
  assert.ok(plain)
  assert.deepEqual(plain.reasoning, { kind: 'none' })
})
