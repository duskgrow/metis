import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { HostSessionConfigOption } from '@metis/protocol'
import {
  countNonDefaultConfigOptions,
  getCanonicalConfigOptionCategory,
  getExtraSessionConfigOptions,
  isConfigOptionNonDefault,
  partitionSessionConfigOptions,
} from '../dist/config-options.js'

const SAMPLE_OPTIONS: readonly HostSessionConfigOption[] = [
  {
    id: 'mode',
    name: 'Permission Mode',
    category: 'mode',
    type: 'select',
    currentValue: 'auto-edit',
    defaultValue: 'default',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'auto-edit', name: 'Auto Edit' },
    ],
  },
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'claude-sonnet-4-6',
    defaultValue: 'claude-sonnet-4-6',
    options: [{ value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
  },
  {
    id: 'thought_level',
    name: 'Thinking Effort',
    category: 'thought_level',
    type: 'select',
    currentValue: 'high',
    defaultValue: 'medium',
    options: [
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  },
  {
    id: 'web_search',
    name: 'Web Search',
    description: 'Enable live web queries',
    type: 'boolean',
    currentValue: true,
    defaultValue: false,
  },
  {
    id: 'output_style',
    name: 'Output Style',
    type: 'select',
    currentValue: 'concise',
    defaultValue: 'concise',
    options: [
      { value: 'concise', name: 'Concise' },
      { value: 'verbose', name: 'Verbose' },
    ],
  },
  {
    id: 'telemetry_opt_in',
    name: 'Telemetry',
    type: 'boolean',
    currentValue: true,
  },
]

describe('client-core config-options helpers', () => {
  it('classifies canonical options (mode, model, effort) vs extra options', () => {
    assert.equal(getCanonicalConfigOptionCategory({ id: 'model' }), 'model')
    assert.equal(getCanonicalConfigOptionCategory({ id: 'custom_id', category: 'model' }), 'model')
    assert.equal(getCanonicalConfigOptionCategory({ id: 'permission_mode' }), 'mode')
    assert.equal(getCanonicalConfigOptionCategory({ id: 'reasoning_effort' }), 'effort')
    assert.equal(getCanonicalConfigOptionCategory({ id: 'x', category: 'thinking' }), 'effort')
    assert.equal(getCanonicalConfigOptionCategory({ id: 'web_search' }), undefined)
  })

  it('partitions canonical toolbar options separately from extra overflow options', () => {
    const partitioned = partitionSessionConfigOptions(SAMPLE_OPTIONS)
    assert.equal(partitioned.canonical.mode?.id, 'mode')
    assert.equal(partitioned.canonical.model?.id, 'model')
    assert.equal(partitioned.canonical.effort?.id, 'thought_level')
    assert.deepEqual(
      partitioned.extra.map((opt) => opt.id),
      ['web_search', 'output_style', 'telemetry_opt_in'],
    )

    assert.deepEqual(
      getExtraSessionConfigOptions(SAMPLE_OPTIONS).map((opt) => opt.id),
      ['web_search', 'output_style', 'telemetry_opt_in'],
    )
    assert.deepEqual(partitionSessionConfigOptions(undefined), { canonical: {}, extra: [] })
  })

  it('counts non-default overrides using defaultValue and optional baselineDefaults', () => {
    const extra = getExtraSessionConfigOptions(SAMPLE_OPTIONS)
    assert.equal(isConfigOptionNonDefault(extra[0]!), true) // web_search: true !== false
    assert.equal(isConfigOptionNonDefault(extra[1]!), false) // output_style: concise === concise
    assert.equal(isConfigOptionNonDefault(extra[2]!), false) // telemetry_opt_in: no defaultValue
    assert.equal(isConfigOptionNonDefault(extra[2]!, false), true) // baselineDefault false !== true

    assert.equal(countNonDefaultConfigOptions(extra), 1)
    assert.equal(
      countNonDefaultConfigOptions(extra, { telemetry_opt_in: false, output_style: 'verbose' }),
      2, // output_style has explicit defaultValue 'concise' which takes precedence over baselineDefaults
    )
    assert.equal(countNonDefaultConfigOptions(SAMPLE_OPTIONS), 3) // mode + thought_level + web_search
  })
})
