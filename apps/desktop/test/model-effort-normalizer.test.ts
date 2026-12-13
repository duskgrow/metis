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

test('normalizeModelCatalog preserves upstream effort metadata without intensive guesses or fabricated defaults', () => {
  const { entries } = normalizeModelCatalog({
    routableProviders: ['openai', 'anthropic', 'google', 'pi-ai', 'custom'],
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
        id: 'pi-ai',
        name: 'Pi AI',
        models: [
          {
            id: 'pi-no-default',
            name: 'Pi No Default',
            reasoning: {
              efforts: [
                { id: 'off', name: 'off' },
                { id: 'low', name: 'low' },
                { id: 'medium', name: 'medium' },
                { id: 'high', name: 'high' },
              ],
            },
          },
          {
            id: 'pi-unknown-default',
            name: 'Pi Unknown Default',
            reasoning: {
              defaultEffort: 'nonexistent',
              efforts: ['off', 'low', 'high'],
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
  assert.deepEqual(codex.reasoning, {
    kind: 'levels',
    defaultLevel: 'high',
    levels: [
      { id: 'minimal', label: 'minimal' },
      { id: 'low', label: 'low' },
      { id: 'medium', label: 'medium' },
      { id: 'high', label: 'high' },
      { id: 'xhigh', label: 'xhigh' },
    ],
  })
  assert.equal('hint' in codex.reasoning.levels[4], false)

  const claude = entries.find((m) => m.id === 'claude-sonnet-4-6')
  assert.ok(claude)
  assert.deepEqual(claude.reasoning, {
    kind: 'levels',
    defaultLevel: 'high',
    levels: [
      { id: 'low', label: 'low', fullLabel: 'Faster responses' },
      { id: 'high', label: 'high' },
      { id: 'max', label: 'Max', fullLabel: 'Deep reasoning' },
    ],
  })
  assert.equal('hint' in claude.reasoning.levels[2], false)

  const piNoDefault = entries.find((m) => m.id === 'pi-no-default')
  assert.ok(piNoDefault)
  assert.equal(piNoDefault.reasoning.kind, 'levels')
  assert.equal(piNoDefault.reasoning.defaultLevel, undefined)
  assert.deepEqual(piNoDefault.reasoning, {
    kind: 'levels',
    levels: [
      { id: 'off', label: 'off' },
      { id: 'low', label: 'low' },
      { id: 'medium', label: 'medium' },
      { id: 'high', label: 'high' },
    ],
  })

  const piUnknownDefault = entries.find((m) => m.id === 'pi-unknown-default')
  assert.ok(piUnknownDefault)
  assert.equal(piUnknownDefault.reasoning.kind, 'levels')
  assert.equal(piUnknownDefault.reasoning.defaultLevel, undefined)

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
