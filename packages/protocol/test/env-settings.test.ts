import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  METIS_ENV_SETTINGS_SCHEMA_VERSION,
  METIS_ENV_SHELL_SOURCES,
  METIS_SHELL_DIALECTS,
  createDefaultMetisEnvSettings,
  mergeMetisEnvSettings,
  parseMetisEnvSettings,
  parseMetisEnvShellSource,
  parseMetisShellDialect,
  parseMetisUpdateEnvSettingsRequest,
  type MetisEnvSettings,
} from '../dist/index.js'

describe('Metis host env & shell settings contract', () => {
  it('exposes canonical schema version, dialects, shell sources, and fresh defaults', () => {
    assert.equal(METIS_ENV_SETTINGS_SCHEMA_VERSION, 1)
    assert.deepEqual(METIS_SHELL_DIALECTS, ['posix', 'fish', 'pwsh', 'cmd'])
    assert.deepEqual(METIS_ENV_SHELL_SOURCES, ['override', 'env', 'platform-default'])

    assert.equal(parseMetisShellDialect('posix'), 'posix')
    assert.equal(parseMetisShellDialect('  FISH  '), 'fish')
    assert.equal(parseMetisShellDialect('PWSH'), 'pwsh')
    assert.equal(parseMetisShellDialect('cmd'), 'cmd')
    assert.equal(parseMetisShellDialect('zsh'), undefined)
    assert.equal(parseMetisShellDialect(null), undefined)

    assert.equal(parseMetisEnvShellSource('override'), 'override')
    assert.equal(parseMetisEnvShellSource('  ENV '), 'env')
    assert.equal(parseMetisEnvShellSource('platform-default'), 'platform-default')
    assert.equal(parseMetisEnvShellSource('custom'), undefined)
    assert.equal(parseMetisEnvShellSource(123), undefined)

    const a = createDefaultMetisEnvSettings()
    const b = createDefaultMetisEnvSettings()
    assert.deepEqual(a, {
      schemaVersion: 1,
      shell: 'auto',
      direnv: { enabled: 'auto' },
    })
    assert.notEqual(a, b)
    assert.notEqual(a.direnv, b.direnv)
  })

  it('parses valid env settings including defaults, custom shell paths, and direnv modes', () => {
    assert.deepEqual(parseMetisEnvSettings({}), {
      schemaVersion: 1,
      shell: 'auto',
      direnv: { enabled: 'auto' },
    })

    assert.deepEqual(
      parseMetisEnvSettings({
        schemaVersion: 1,
        shell: '  /opt/homebrew/bin/fish  ',
        direnv: { enabled: true },
      }),
      {
        schemaVersion: 1,
        shell: '/opt/homebrew/bin/fish',
        direnv: { enabled: true },
      },
    )

    assert.deepEqual(
      parseMetisEnvSettings({
        shell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
        direnv: { enabled: false },
      }),
      {
        schemaVersion: 1,
        shell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
        direnv: { enabled: false },
      },
    )

    assert.deepEqual(
      parseMetisEnvSettings({
        shell: 'auto',
        direnv: { enabled: 'auto' },
      }),
      {
        schemaVersion: 1,
        shell: 'auto',
        direnv: { enabled: 'auto' },
      },
    )

    // Boundary length: exactly 512 chars is accepted
    const maxLenShell = `/bin/${'a'.repeat(507)}`
    assert.equal(maxLenShell.length, 512)
    assert.equal(parseMetisEnvSettings({ shell: maxLenShell }).shell, maxLenShell)
  })

  it('rejects malformed env settings (invalid types, schemaVersion, empty/overlong shell, control chars)', () => {
    for (const invalid of [null, undefined, 'auto', 42, true, []]) {
      assert.throws(() => parseMetisEnvSettings(invalid), /expected an object/i)
    }

    assert.throws(() => parseMetisEnvSettings({ schemaVersion: 2 }), /schemaVersion/i)
    assert.throws(() => parseMetisEnvSettings({ schemaVersion: '1' }), /schemaVersion/i)
    assert.throws(() => parseMetisEnvSettings({ schemaVersion: null }), /schemaVersion/i)

    // Empty / whitespace-only / non-string / too-long shell
    for (const badShell of ['', '   ', null, 123, {}, []]) {
      assert.throws(() => parseMetisEnvSettings({ shell: badShell }), /shell/i)
    }
    assert.throws(() => parseMetisEnvSettings({ shell: 'a'.repeat(513) }), /maximum of 512/i)

    // Control characters (including null byte, newline, CR, tab, DEL) must be rejected before trimming
    for (const ctrlShell of [
      '/bin/zsh\u0000',
      '\u0000/bin/zsh',
      '/bin/zsh\n',
      '\n/bin/zsh',
      '/bin/zsh\r',
      '/bin/zsh\t',
      '/bin/zsh\u001f',
      '/bin/zsh\u007f',
      '/bin/bash; echo \u001b[31mhi',
    ]) {
      assert.throws(() => parseMetisEnvSettings({ shell: ctrlShell }), /control characters/i)
    }

    // Invalid direnv container and direnv.enabled modes
    for (const badDirenv of [null, 'auto', true, false, 1, []]) {
      assert.throws(() => parseMetisEnvSettings({ direnv: badDirenv }), /direnv/i)
    }
    for (const badMode of ['yes', 'no', 'true', 'false', '', 'AUTO', null, 0, 1, {}, []]) {
      assert.throws(
        () => parseMetisEnvSettings({ direnv: { enabled: badMode } }),
        /direnv\.enabled/i,
      )
    }
  })

  it('strips prototype-pollution keys safely during parse and merge', () => {
    const poisoned = JSON.parse(
      '{"shell":"/bin/zsh","direnv":{"enabled":true,"__proto__":{"pollutedDir":true}},"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad"}',
    ) as unknown

    const parsed = parseMetisEnvSettings(poisoned)
    assert.deepEqual(parsed, {
      schemaVersion: 1,
      shell: '/bin/zsh',
      direnv: { enabled: true },
    })
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
    assert.equal(({} as Record<string, unknown>).pollutedDir, undefined)
  })

  it('validates patches and merges immutably in mergeMetisEnvSettings', () => {
    const base: MetisEnvSettings = {
      schemaVersion: 1,
      shell: '/bin/zsh',
      direnv: { enabled: true },
    }

    // Update shell only
    const updatedShell = mergeMetisEnvSettings(base, { shell: '  /usr/bin/fish  ' })
    assert.deepEqual(updatedShell, {
      schemaVersion: 1,
      shell: '/usr/bin/fish',
      direnv: { enabled: true },
    })
    assert.equal(base.shell, '/bin/zsh')

    // Update direnv.enabled only (false, 'auto', true)
    assert.deepEqual(mergeMetisEnvSettings(base, { direnv: { enabled: false } }), {
      schemaVersion: 1,
      shell: '/bin/zsh',
      direnv: { enabled: false },
    })
    assert.deepEqual(mergeMetisEnvSettings(base, { direnv: { enabled: 'auto' } }), {
      schemaVersion: 1,
      shell: '/bin/zsh',
      direnv: { enabled: 'auto' },
    })

    // Empty patch preserves existing settings as a fresh clone
    const cloned = mergeMetisEnvSettings(base, {})
    assert.deepEqual(cloned, base)
    assert.notEqual(cloned, base)
    assert.notEqual(cloned.direnv, base.direnv)

    // parseMetisUpdateEnvSettingsRequest normalizes partial patches
    assert.deepEqual(parseMetisUpdateEnvSettingsRequest({ shell: ' /bin/bash ' }), {
      shell: '/bin/bash',
    })
    assert.deepEqual(parseMetisUpdateEnvSettingsRequest({ direnv: { enabled: false } }), {
      direnv: { enabled: false },
    })
    assert.deepEqual(parseMetisUpdateEnvSettingsRequest({}), {})

    // Rejects malformed patches
    assert.throws(() => mergeMetisEnvSettings(base, null), /expected an object/i)
    assert.throws(() => mergeMetisEnvSettings(base, []), /expected an object/i)
    assert.throws(() => mergeMetisEnvSettings(base, { shell: '' }), /patch\.shell/i)
    assert.throws(
      () => mergeMetisEnvSettings(base, { shell: '/bin/sh\u0000' }),
      /control characters/i,
    )
    assert.throws(() => mergeMetisEnvSettings(base, { direnv: 'auto' }), /patch\.direnv/i)
    assert.throws(
      () => mergeMetisEnvSettings(base, { direnv: { enabled: 'invalid' } }),
      /patch\.direnv\.enabled/i,
    )
    assert.throws(() => mergeMetisEnvSettings(base, { schemaVersion: 2 }), /schemaVersion/i)
  })
})
