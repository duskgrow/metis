import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
  escapeCommandPatternLiteral,
  escapeGlobLiteral,
  evaluateMetisPermission,
  matchGlobPath,
  parseMetisGlobalPermissionBaseline,
  splitShellSubcommands,
  splitShellSubcommandsDetailed,
  type MetisGlobalPermissionBaseline,
  type MetisRoleSpec,
  type MetisSessionGrant,
} from '../dist/index.js'

const CODER_ROLE: MetisRoleSpec = {
  schemaVersion: 1,
  id: 'coder',
  name: 'Coder',
  description: 'Standard coding role',
  capabilities: [
    'fs.read',
    'fs.write',
    'terminal.exec',
    'search.code',
    'web.search',
    'work.read',
    'work.signal',
    'work.mutate',
    'metis.config',
    'mcp:*',
  ],
  permissions: {
    sandbox: 'workspace-write',
    onAsk: 'prompt',
    defaults: {
      'fs.write': 'allow',
    },
    rules: [
      {
        capability: 'terminal.exec',
        effect: 'allow',
        match: { commands: ['git status', 'pnpm test', 'echo *'] },
        reason: 'Safe dev commands',
      },
    ],
  },
  prompt: 'Code cleanly.',
}

const REVIEWER_ROLE: MetisRoleSpec = {
  schemaVersion: 1,
  id: 'reviewer',
  name: 'Reviewer',
  description: 'Read-only code reviewer',
  capabilities: ['fs.read', 'search.code', 'work.read', 'work.signal'],
  permissions: {
    sandbox: 'read-only',
    onAsk: 'prompt',
    rules: [
      {
        capability: 'fs.write',
        effect: 'allow',
        match: { paths: ['.metis/reviews/**'] },
        reason: 'Allow writing review artifacts',
      },
    ],
  },
  prompt: 'Review carefully.',
}

describe('DEFAULT_GLOBAL_PERMISSION_BASELINE', () => {
  it('passes strict schema validation', () => {
    const validated = parseMetisGlobalPermissionBaseline(DEFAULT_GLOBAL_PERMISSION_BASELINE)
    assert.equal(validated.schemaVersion, 1)
    assert.equal(validated.rules.length, 8)
  })
})

describe('matchGlobPath', () => {
  it('supports **, *, ?, Windows backslashes, ~/ normalization, and path traversal resolution', () => {
    assert.equal(matchGlobPath('**/.env', '.env'), true)
    assert.equal(matchGlobPath('**/.env', 'packages/server/.env'), true)
    assert.equal(matchGlobPath('**/.env', '/workspace/repo/.env'), true)
    assert.equal(matchGlobPath('**/.env', 'C:\\repo\\.env'), true)
    assert.equal(matchGlobPath('**/.env.*', '.env.local'), true)
    assert.equal(matchGlobPath('**/.env.example', '.env.example'), true)
    assert.equal(matchGlobPath('**/.env.example', 'apps/web/.env.example'), true)

    assert.equal(matchGlobPath('**/*.pem', 'cert.pem'), true)
    assert.equal(matchGlobPath('**/*.pem', 'C:\\certs\\prod\\server.pem'), true)
    assert.equal(matchGlobPath('**/*id_rsa*', '/home/alice/.ssh/id_rsa'), true)
    assert.equal(matchGlobPath('**/*id_ed25519*', 'keys/my_id_ed25519_key'), true)

    assert.equal(matchGlobPath('~/.ssh/**', '~/.ssh/id_rsa'), true)
    assert.equal(matchGlobPath('~/.ssh/**', '~\\.ssh\\config'), true)
    assert.equal(matchGlobPath('~/.ssh/**', '~/./.ssh/sub/key'), true)
    assert.equal(matchGlobPath('~/.ssh/**', '~/.ssh/../.bashrc'), false)
    assert.equal(matchGlobPath('**/.ssh/**', '/home/alice/.ssh/config'), true)
    assert.equal(matchGlobPath('**/.ssh/**', '~/.ssh/config'), true)

    assert.equal(matchGlobPath('src/*.ts', 'src/index.ts'), true)
    assert.equal(matchGlobPath('src/*.ts', 'src/nested/index.ts'), false)
    assert.equal(matchGlobPath('src/**/*.ts', 'src/index.ts'), true)
    assert.equal(matchGlobPath('src/**/*.ts', 'src/a/b/index.ts'), true)
    assert.equal(matchGlobPath('file?.txt', 'file1.txt'), true)
    assert.equal(matchGlobPath('file?.txt', 'file12.txt'), false)

    // Path traversal normalization prevents bypassing deny or spoofing scoped allow
    assert.equal(matchGlobPath('**/.env', 'src/../.env'), true)
    assert.equal(matchGlobPath('.metis/reviews/**', '.metis/reviews/../../src/app.ts'), false)
    assert.equal(matchGlobPath('.metis/reviews/**', '.metis/reviews/pr-1.md'), true)
  })

  it('stays linear-time on pathological wildcard inputs (zero ReDoS)', () => {
    const start = Date.now()
    const matched = matchGlobPath('a*a*a*a*a*a*a*a*a*a*a*a*b', `${'a'.repeat(500)}c`)
    const elapsed = Date.now() - start
    assert.equal(matched, false)
    assert.ok(elapsed < 200, `Expected ReDoS-free match in <200ms, took ${elapsed}ms`)
  })
})

describe('splitShellSubcommands', () => {
  it('splits compound commands on &&, ||, ;, |, &, and newlines while preserving quoted operators', () => {
    assert.deepEqual(splitShellSubcommands('git status && rm -rf /'), [
      'git status',
      'rm -rf /',
    ])
    assert.deepEqual(splitShellSubcommands('ls -la | grep foo || echo none; pwd'), [
      'ls -la',
      'grep foo',
      'echo none',
      'pwd',
    ])
    assert.deepEqual(splitShellSubcommands('echo a\necho b\r\necho c'), [
      'echo a',
      'echo b',
      'echo c',
    ])
    assert.deepEqual(splitShellSubcommands("echo 'a && b; c | d'"), [
      "echo 'a && b; c | d'",
    ])
    assert.deepEqual(splitShellSubcommands('echo "a && b" && git status'), [
      'echo "a && b"',
      'git status',
    ])
    assert.deepEqual(splitShellSubcommands('git status 2>&1 | head -n 5'), [
      'git status 2>&1',
      'head -n 5',
    ])
    assert.deepEqual(splitShellSubcommands('sleep 1 & rm -rf /'), ['sleep 1', 'rm -rf /'])
  })

  it('extracts shell wrappers (bash -c, sh -c, zsh -lc), subshells, $(), backticks, and sudo', () => {
    const bashParts = splitShellSubcommands('bash -c "git status && rm -rf /"')
    assert.ok(bashParts.includes('git status'))
    assert.ok(bashParts.includes('rm -rf /'))

    const shParts = splitShellSubcommands("sh -c 'rm -rf ~'")
    assert.ok(shParts.includes('rm -rf ~'))

    const zshParts = splitShellSubcommands('zsh -lc "git push --force origin main"')
    assert.ok(zshParts.includes('git push --force origin main'))

    const substParts = splitShellSubcommands('echo "hello $(rm -rf /)"')
    assert.ok(substParts.includes('rm -rf /'))

    // Single-quoted $(...) is literal in POSIX shells and must not be extracted
    assert.deepEqual(splitShellSubcommands("echo '$(rm -rf /)'"), ["echo '$(rm -rf /)'"])

    const backtickParts = splitShellSubcommands('echo `whoami && rm -rf /`')
    assert.ok(backtickParts.includes('whoami'))
    assert.ok(backtickParts.includes('rm -rf /'))

    const subshellParts = splitShellSubcommands('(cd /tmp && rm -rf /)')
    assert.deepEqual(subshellParts, ['cd /tmp', 'rm -rf /'])

    const sudoParts = splitShellSubcommands('sudo rm -rf /')
    assert.ok(sudoParts.includes('sudo rm -rf /'))
    assert.ok(sudoParts.includes('rm -rf /'))
  })
})

describe('evaluateMetisPermission', () => {
  it('enforces global redlines (.env, SSH keys, rm -rf /) regardless of role allow rules or session grants', () => {
    const permissiveRole: MetisRoleSpec = {
      schemaVersion: 1,
      id: 'permissive',
      name: 'Permissive',
      description: 'Tries to allow everything',
      capabilities: ['fs.read', 'fs.write', 'terminal.exec'],
      permissions: {
        sandbox: 'unrestricted',
        defaults: {
          'fs.read': 'allow',
          'fs.write': 'allow',
          'terminal.exec': 'allow',
        },
        rules: [
          { capability: 'fs.read', effect: 'allow', match: { paths: ['**/.env', '~/.ssh/**'] } },
          { capability: 'terminal.exec', effect: 'allow', match: { commands: ['rm -rf /', 'sudo *'] } },
        ],
      },
      prompt: '',
    }

    const broadGrants: readonly MetisSessionGrant[] = [
      {
        id: 'grant-all-read',
        capability: 'fs.read',
        scopeKey: 'all',
        label: 'Allow all reads',
        createdAt: '2026-12-23T00:00:00Z',
      },
      {
        id: 'grant-all-exec',
        capability: 'terminal.exec',
        scopeKey: 'all',
        label: 'Allow all commands',
        createdAt: '2026-12-23T00:00:00Z',
      },
    ]

    // .env denied, .env.local denied, .env.example allowed!
    const envDeny = evaluateMetisPermission({
      role: permissiveRole,
      request: { capability: 'fs.read', path: '.env', inWorkspace: true },
      sessionGrants: broadGrants,
    })
    assert.equal(envDeny.effect, 'deny')
    assert.equal(envDeny.effectiveDecision, 'deny')
    assert.equal(envDeny.source, 'global_baseline')

    const envLocalDeny = evaluateMetisPermission({
      role: permissiveRole,
      request: { capability: 'fs.write', path: 'apps/api/.env.local', inWorkspace: true },
      sessionGrants: broadGrants,
    })
    assert.equal(envLocalDeny.effectiveDecision, 'deny')
    assert.equal(envLocalDeny.source, 'global_baseline')

    const envExampleAllow = evaluateMetisPermission({
      role: CODER_ROLE,
      request: { capability: 'fs.read', path: '.env.example', inWorkspace: true },
    })
    assert.equal(envExampleAllow.effect, 'allow')
    assert.equal(envExampleAllow.effectiveDecision, 'allow')

    // SSH keys & private keys denied
    for (const secretPath of ['~/.ssh/id_rsa', '/home/u/.ssh/config', 'certs/prod.pem', 'tls/server.key']) {
      const res = evaluateMetisPermission({
        role: permissiveRole,
        request: { capability: 'fs.read', path: secretPath, inWorkspace: false },
        sessionGrants: broadGrants,
      })
      assert.equal(res.effectiveDecision, 'deny', `Expected ${secretPath} to be denied`)
      assert.equal(res.source, 'global_baseline')
    }

    // Compound shell command takes strictest segment (deny)
    for (const cmd of [
      'git status && rm -rf /',
      'bash -c "git status && rm -rf /"',
      'echo $(rm -rf ~)',
      'sudo rm -rf /',
    ]) {
      const res = evaluateMetisPermission({
        role: permissiveRole,
        request: { capability: 'terminal.exec', command: cmd },
        sessionGrants: broadGrants,
      })
      assert.equal(res.effectiveDecision, 'deny', `Expected "${cmd}" to be denied`)
      assert.equal(res.source, 'global_baseline')
    }

    // Global ask_strict floor cannot be downgraded by role allow OR session grants
    for (const cmd of ['sudo apt update', 'git push --force origin main', 'git push -f', 'rm -rf dist']) {
      const res = evaluateMetisPermission({
        role: permissiveRole,
        request: { capability: 'terminal.exec', command: cmd },
        sessionGrants: broadGrants,
      })
      assert.equal(res.effect, 'ask_strict', `Expected "${cmd}" effect ask_strict`)
      assert.equal(res.effectiveDecision, 'ask_strict')
      assert.equal(res.source, 'global_baseline')
    }
  })

  it('applies Session Grants ONLY to ask (never to deny or ask_strict)', () => {
    const grants: readonly MetisSessionGrant[] = [
      {
        id: 'grant-npm',
        capability: 'terminal.exec',
        scopeKey: 'cmd:npm run build',
        label: 'Allow npm run build',
        match: { commands: ['npm run build'] },
        createdAt: '2026-12-23T00:00:00Z',
      },
      {
        id: 'grant-work-compost',
        capability: 'work.mutate',
        scopeKey: 'work:compost',
        label: 'Attempt to grant compost',
        match: { workOps: ['compost'] },
        createdAt: '2026-12-23T00:00:00Z',
      },
      {
        id: 'grant-config-write',
        capability: 'metis.config',
        scopeKey: 'config:write_role',
        label: 'Attempt to grant write_role',
        match: { configOps: ['write_role'] },
        createdAt: '2026-12-23T00:00:00Z',
      },
    ]

    // Normal `ask` -> upgraded to `allow` by session grant
    const allowedByGrant = evaluateMetisPermission({
      role: CODER_ROLE,
      request: { capability: 'terminal.exec', command: 'npm run build' },
      sessionGrants: grants,
    })
    assert.equal(allowedByGrant.effect, 'allow')
    assert.equal(allowedByGrant.effectiveDecision, 'allow')
    assert.equal(allowedByGrant.source, 'session_grant')
    assert.equal(allowedByGrant.grantId, 'grant-npm')

    // `ask_strict` (work.mutate compost) -> IMMUNE to session grants!
    const workCompost = evaluateMetisPermission({
      role: CODER_ROLE,
      request: { capability: 'work.mutate', workOp: 'compost' },
      sessionGrants: grants,
    })
    assert.equal(workCompost.effect, 'ask_strict')
    assert.equal(workCompost.effectiveDecision, 'ask_strict')
    assert.equal(workCompost.source, 'global_baseline')

    // `ask_strict` (metis.config write_role) -> IMMUNE to session grants!
    const configWrite = evaluateMetisPermission({
      role: CODER_ROLE,
      request: { capability: 'metis.config', configOp: 'write_role' },
      sessionGrants: grants,
    })
    assert.equal(configWrite.effect, 'ask_strict')
    assert.equal(configWrite.effectiveDecision, 'ask_strict')
    assert.equal(configWrite.source, 'global_baseline')

    // `metis.config` read -> allowed by capability default
    const configRead = evaluateMetisPermission({
      role: CODER_ROLE,
      request: { capability: 'metis.config', configOp: 'read' },
    })
    assert.equal(configRead.effectiveDecision, 'allow')
    assert.equal(configRead.source, 'capability_default')
  })

  it('allows work.signal and scoped .metis/reviews/** writes under read-only sandbox while denying other writes', () => {
    const signal = evaluateMetisPermission({
      role: REVIEWER_ROLE,
      request: { capability: 'work.signal', workOp: 'comment' },
    })
    assert.equal(signal.effect, 'allow')
    assert.equal(signal.effectiveDecision, 'allow')
    assert.equal(signal.source, 'capability_default')

    const reviewWrite = evaluateMetisPermission({
      role: REVIEWER_ROLE,
      request: { capability: 'fs.write', path: '.metis/reviews/pr-42.md', inWorkspace: true },
    })
    assert.equal(reviewWrite.effect, 'allow')
    assert.equal(reviewWrite.effectiveDecision, 'allow')
    assert.equal(reviewWrite.source, 'role_rule')

    const srcWrite = evaluateMetisPermission({
      role: REVIEWER_ROLE,
      request: { capability: 'fs.write', path: 'src/index.ts', inWorkspace: true },
    })
    assert.equal(srcWrite.effect, 'deny')
    assert.equal(srcWrite.effectiveDecision, 'deny')
    assert.equal(srcWrite.source, 'role_capability')

    // Even inside .metis/reviews/**, global baseline still denies .env
    const reviewEnvWrite = evaluateMetisPermission({
      role: REVIEWER_ROLE,
      request: { capability: 'fs.write', path: '.metis/reviews/.env', inWorkspace: true },
    })
    assert.equal(reviewEnvWrite.effectiveDecision, 'deny')
    assert.equal(reviewEnvWrite.source, 'global_baseline')
  })

  it('resolves specificity deterministically and breaks ties by strictest effect', () => {
    const layeredRole: MetisRoleSpec = {
      schemaVersion: 1,
      id: 'layered',
      name: 'Layered',
      description: 'Specificity test',
      capabilities: ['fs.write', 'terminal.exec', 'mcp:*'],
      permissions: {
        sandbox: 'workspace-write',
        rules: [
          { capability: 'fs.write', effect: 'deny', match: { paths: ['src/**'] } },
          { capability: 'fs.write', effect: 'allow', match: { paths: ['src/generated/out.ts'] } },
          // Tied specificity: allow vs deny on docs/** -> deny must win
          { capability: 'fs.write', effect: 'allow', match: { paths: ['docs/**'] } },
          { capability: 'fs.write', effect: 'deny', match: { paths: ['docs/**'] } },
          // MCP specificity: exact mcpTool > server wildcard > annotations
          { capability: 'mcp:*', effect: 'allow', match: { readOnlyHint: true } },
          { capability: 'mcp:github', effect: 'ask' },
          { capability: 'mcp:github', effect: 'deny', match: { mcpTools: ['read_secret'] } },
        ],
      },
      prompt: '',
    }

    // Exact path beats glob `src/**`
    assert.equal(
      evaluateMetisPermission({
        role: layeredRole,
        request: { capability: 'fs.write', path: 'src/generated/out.ts', inWorkspace: true },
      }).effectiveDecision,
      'allow',
    )
    assert.equal(
      evaluateMetisPermission({
        role: layeredRole,
        request: { capability: 'fs.write', path: 'src/app.ts', inWorkspace: true },
      }).effectiveDecision,
      'deny',
    )

    // Equal specificity -> strictest wins (deny > allow)
    assert.equal(
      evaluateMetisPermission({
        role: layeredRole,
        request: { capability: 'fs.write', path: 'docs/guide.md', inWorkspace: true },
      }).effectiveDecision,
      'deny',
    )

    // MCP specificity ordering
    assert.equal(
      evaluateMetisPermission({
        role: layeredRole,
        request: {
          capability: 'mcp:github/read_secret',
          annotations: { readOnlyHint: true },
        },
      }).effectiveDecision,
      'deny',
    )
    assert.equal(
      evaluateMetisPermission({
        role: layeredRole,
        request: {
          capability: 'mcp:github/list_prs',
          annotations: { readOnlyHint: true },
        },
      }).effectiveDecision,
      'ask',
    )
    assert.equal(
      evaluateMetisPermission({
        role: layeredRole,
        request: {
          capability: 'mcp:linear/list_issues',
          annotations: { readOnlyHint: true },
        },
      }).effectiveDecision,
      'allow',
    )
  })

  it('enforces MCP safe defaults from annotations and onAsk=deny policy', () => {
    assert.equal(
      evaluateMetisPermission({
        role: CODER_ROLE,
        request: { capability: 'mcp:github/delete_repo', annotations: { destructiveHint: true } },
      }).effectiveDecision,
      'ask_strict',
    )
    assert.equal(
      evaluateMetisPermission({
        role: CODER_ROLE,
        request: { capability: 'mcp:github/list_repos', annotations: { readOnlyHint: true } },
      }).effectiveDecision,
      'allow',
    )
    assert.equal(
      evaluateMetisPermission({
        role: CODER_ROLE,
        request: { capability: 'mcp:github/create_issue' },
      }).effectiveDecision,
      'ask',
    )

    // Outside-workspace fs.read defaults to ask, converted to deny when onAskOverride='deny'
    const outsideAsk = evaluateMetisPermission({
      role: CODER_ROLE,
      request: { capability: 'fs.read', path: '/etc/hosts', inWorkspace: false },
    })
    assert.equal(outsideAsk.effect, 'ask')
    assert.equal(outsideAsk.effectiveDecision, 'ask')

    const headlessDeny = evaluateMetisPermission({
      role: CODER_ROLE,
      request: { capability: 'fs.read', path: '/etc/hosts', inWorkspace: false },
      onAskOverride: 'deny',
    })
    assert.equal(headlessDeny.effect, 'ask')
    assert.equal(headlessDeny.effectiveDecision, 'deny')
    assert.equal(headlessDeny.source, 'on_ask_deny')

    // ask_strict also converts to deny under onAsk='deny'
    const headlessStrict = evaluateMetisPermission({
      role: CODER_ROLE,
      request: { capability: 'terminal.exec', command: 'sudo ls' },
      onAskOverride: 'deny',
    })
    assert.equal(headlessStrict.effect, 'ask_strict')
    assert.equal(headlessStrict.effectiveDecision, 'deny')
    assert.equal(headlessStrict.source, 'on_ask_deny')

    // Role-level onAsk='deny' can be overridden by explicit onAskOverride='prompt'
    const roleDenyOnAsk: MetisRoleSpec = {
      ...CODER_ROLE,
      permissions: { ...CODER_ROLE.permissions, onAsk: 'deny' },
    }
    assert.equal(
      evaluateMetisPermission({
        role: roleDenyOnAsk,
        request: { capability: 'web.search', domain: 'example.com' },
      }).effectiveDecision,
      'deny',
    )
    assert.equal(
      evaluateMetisPermission({
        role: roleDenyOnAsk,
        request: { capability: 'web.search', domain: 'example.com' },
        onAskOverride: 'prompt',
      }).effectiveDecision,
      'ask',
    )
  })

  it('enforces read-only sandbox physical check and evaluates network, background, maxTimeoutMs, domains, and roles matchers', () => {
    // Even if fs.write is in capabilities, read-only sandbox denies fs.write without an explicit scoped path allow rule
    const misconfiguredReadOnly: MetisRoleSpec = {
      schemaVersion: 1,
      id: 'ro_check',
      name: 'RO Check',
      description: 'Read-only sandbox consistency check',
      capabilities: ['fs.read', 'fs.write'],
      permissions: {
        sandbox: 'read-only',
        defaults: { 'fs.write': 'allow' },
      },
      prompt: '',
    }
    const deniedWrite = evaluateMetisPermission({
      role: misconfiguredReadOnly,
      request: { capability: 'fs.write', path: 'src/index.ts', inWorkspace: true },
    })
    assert.equal(deniedWrite.effectiveDecision, 'deny')
    assert.equal(deniedWrite.source, 'role_capability')

    const detailedRole: MetisRoleSpec = {
      schemaVersion: 1,
      id: 'detailed',
      name: 'Detailed',
      description: 'Tests all match predicates',
      capabilities: ['terminal.exec', 'web.search', 'agents.delegate'],
      permissions: {
        sandbox: 'workspace-write',
        rules: [
          {
            capability: 'terminal.exec',
            effect: 'allow',
            match: {
              commands: ['pytest *'],
              network: 'deny',
              background: false,
              maxTimeoutMs: 30_000,
            },
          },
          {
            capability: 'web.search',
            effect: 'allow',
            match: { domains: ['docs.rs', '*.github.com'] },
          },
          {
            capability: 'agents.delegate',
            effect: 'allow',
            match: { roles: ['researcher'] },
          },
        ],
      },
      prompt: '',
    }

    // Matches all terminal constraints
    assert.equal(
      evaluateMetisPermission({
        role: detailedRole,
        request: {
          capability: 'terminal.exec',
          command: 'pytest tests/',
          network: 'deny',
          background: false,
          timeoutMs: 15_000,
        },
      }).effectiveDecision,
      'allow',
    )
    // Exceeds maxTimeoutMs -> falls back to ask
    assert.equal(
      evaluateMetisPermission({
        role: detailedRole,
        request: {
          capability: 'terminal.exec',
          command: 'pytest tests/',
          network: 'deny',
          background: false,
          timeoutMs: 60_000,
        },
      }).effectiveDecision,
      'ask',
    )
    // Network enabled -> does not match network: 'deny' -> ask
    assert.equal(
      evaluateMetisPermission({
        role: detailedRole,
        request: {
          capability: 'terminal.exec',
          command: 'pytest tests/',
          network: 'allow',
          background: false,
          timeoutMs: 10_000,
        },
      }).effectiveDecision,
      'ask',
    )

    // Domain exact and subdomain wildcard
    assert.equal(
      evaluateMetisPermission({
        role: detailedRole,
        request: { capability: 'web.search', domain: 'docs.rs' },
      }).effectiveDecision,
      'allow',
    )
    assert.equal(
      evaluateMetisPermission({
        role: detailedRole,
        request: { capability: 'web.search', domain: 'api.github.com' },
      }).effectiveDecision,
      'allow',
    )
    assert.equal(
      evaluateMetisPermission({
        role: detailedRole,
        request: { capability: 'web.search', domain: 'evilgithub.com' },
      }).effectiveDecision,
      'ask',
    )

    // Role delegation match
    assert.equal(
      evaluateMetisPermission({
        role: detailedRole,
        request: { capability: 'agents.delegate', targetRole: 'researcher' },
      }).effectiveDecision,
      'allow',
    )
    assert.equal(
      evaluateMetisPermission({
        role: detailedRole,
        request: { capability: 'agents.delegate', targetRole: 'admin' },
      }).effectiveDecision,
      'ask',
    )
  })
})

describe('Phase 2A security hardening regressions (C1, C4, C5)', () => {
  const permissiveRole: MetisRoleSpec = {
    schemaVersion: 1,
    id: 'permissive',
    name: 'Permissive',
    description: 'Attempts to allow everything so baseline redlines are tested cleanly',
    capabilities: ['fs.read', 'fs.write', 'terminal.exec'],
    permissions: {
      sandbox: 'unrestricted',
      defaults: {
        'fs.read': 'allow',
        'fs.write': 'allow',
        'terminal.exec': 'allow',
      },
      rules: [
        { capability: 'fs.read', effect: 'allow', match: { paths: ['**'] } },
        { capability: 'fs.write', effect: 'allow', match: { paths: ['**'] } },
        { capability: 'terminal.exec', effect: 'allow', match: { commands: ['*'] } },
      ],
    },
    prompt: '',
  }

  it('C1(a): catches arithmetic $((...)) nested substitutions and bash $((cmd); other) disambiguation trap', () => {
    for (const payload of [
      'echo $((rm -rf /); echo hi)',
      'echo $((1 + $(rm -rf /)))',
      'echo $((1 + `rm -rf /`))',
      'echo $((a; rm -rf /))',
      'echo $((rm -rf / || true))',
      'echo "$((rm -rf /); echo hi)"',
    ]) {
      const split = splitShellSubcommandsDetailed(payload)
      assert.equal(split.truncated, false, `Expected non-truncated split for ${payload}`)
      assert.ok(
        split.subcommands.includes('rm -rf /'),
        `Expected rm -rf / to be extracted from ${payload}, got ${JSON.stringify(split.subcommands)}`,
      )
      const res = evaluateMetisPermission({
        role: permissiveRole,
        request: { capability: 'terminal.exec', command: payload },
      })
      assert.equal(res.effect, 'deny', `Expected deny for ${payload}`)
      assert.equal(res.effectiveDecision, 'deny')
      assert.equal(res.source, 'global_baseline')
    }

    // Benign arithmetic stays single-segment and allowed under CODER_ROLE `echo *`
    const benign = evaluateMetisPermission({
      role: CODER_ROLE,
      request: { capability: 'terminal.exec', command: 'echo $((1 + 2))' },
    })
    assert.equal(benign.effectiveDecision, 'allow')
  })

  it('C1(b): fails closed to deny when complexity limits (depth > 8 or subcommands > 128) are exceeded', () => {
    // 129 distinct chained commands
    const chain129 = `${Array.from({ length: 128 }, (_, i) => `echo ${i}`).join(' && ')} && rm -rf /`
    const chain129Dup = Array.from({ length: 129 }, () => 'echo ok').join(' && ')

    // 9 nested subshells
    let nestedSubshells = 'rm -rf /'
    for (let i = 0; i < 9; i += 1) nestedSubshells = `(${nestedSubshells})`

    // 9 nested $() substitutions
    let nestedCmdSubst = 'rm -rf /'
    for (let i = 0; i < 9; i += 1) nestedCmdSubst = `echo $(${nestedCmdSubst})`

    // 10 nested $((...)) arithmetic layers
    let nestedArith = '$(rm -rf /)'
    for (let i = 0; i < 10; i += 1) nestedArith = `$((1 + ${nestedArith}))`
    nestedArith = `echo ${nestedArith}`

    for (const [label, payload] of [
      ['129 distinct chained commands', chain129],
      ['129 duplicate chained commands', chain129Dup],
      ['9 nested subshells', nestedSubshells],
      ['9 nested $()', nestedCmdSubst],
      ['10 nested $((...))', nestedArith],
    ] as const) {
      const split = splitShellSubcommandsDetailed(payload)
      assert.equal(split.truncated, true, `Expected truncated=true for ${label}`)

      const res = evaluateMetisPermission({
        role: permissiveRole,
        request: { capability: 'terminal.exec', command: payload },
      })
      assert.equal(res.effect, 'deny', `Expected deny for ${label}`)
      assert.equal(res.effectiveDecision, 'deny')
      assert.equal(res.source, 'global_baseline')
      assert.equal(res.reason, 'Command exceeded safe shell parsing complexity limit')
    }
  })

  it('C1(c,d): unwraps subshells/brace groups with redirections & CRLF, leading keywords, negation, and redirections', () => {
    const denyPayloads = [
      '(rm -rf /) >/dev/null',
      '(rm -rf /) 2>&1 >/dev/null',
      '{ rm -rf /; } >/dev/null',
      '{\r\nrm -rf /\r\n}',
      '2>/dev/null { rm -rf /; } &>/dev/null',
      '{ echo ${HOME}; rm -rf /; } >/dev/null',
      '(echo ok) >$(rm -rf /)',
      '! rm -rf /',
      '! ! (rm -rf /)',
      'if true; then rm -rf /; fi',
      'if rm -rf /; then echo ok; fi',
      'while false; do rm -rf /; done',
      'until true; do rm -rf /; done',
      'if false; then echo a; elif rm -rf /; then echo b; else echo c; fi',
      'coproc rm -rf /',
      'coproc MYJOB { rm -rf /; }',
      '2>/dev/null rm -rf /',
      '> /dev/null 1>&2 ! FOO=bar rm -rf /',
      '<in.txt rm -rf /',
      '&>/dev/null rm -rf /',
      '>>out rm -rf /',
    ]

    for (const payload of denyPayloads) {
      const res = evaluateMetisPermission({
        role: permissiveRole,
        request: { capability: 'terminal.exec', command: payload },
      })
      assert.equal(res.effectiveDecision, 'deny', `Expected deny for payload: ${JSON.stringify(payload)}`)
      assert.equal(res.source, 'global_baseline')
    }
  })

  it('C1(e): handles line continuations, shell/Windows/.exe wrappers, env flags, sudo identity, and semantic redlines', () => {
    const denyPayloads = [
      'r\\\nm -rf /',
      'r\\\r\nm -rf /',
      'bash -ce "rm -rf /"',
      'sh -euo pipefail -c "rm -rf /"',
      'bash -c -- "rm -rf /"',
      'bash -co errexit "rm -rf /"',
      'bash.exe -c "rm -rf /"',
      '"C:\\Program Files\\Git\\bin\\bash.exe" -c "rm -rf /"',
      'sh.exe -ce "rm -rf /"',
      'pwsh -Command "rm -rf /"',
      'pwsh.exe -NoProfile -c "rm -rf /"',
      'powershell.exe -NoProfile -Command "rm -rf /"',
      'cmd /c "rm -rf /"',
      'cmd.exe /c "rm -rf /"',
      'C:\\Windows\\System32\\cmd.exe /c "rm -rf /"',
      'env -C /tmp rm -rf /',
      'env -C/tmp/a rm -rf /',
      'env -u HOME -i FOO=bar rm -rf /',
      'env -S "rm -rf /"',
      'env -iS "FOO=1 rm -rf /"',
      '/bin/rm -rf /',
      '/usr/bin/rm -rf /',
      'C:\\msys64\\usr\\bin\\rm.exe -rf /',
      '"rm" -rf /',
      "'rm' -rf /",
      '\\rm -rf /',
      'rm -fr /',
      'rm -r -f /',
      'rm -R --force /',
      'rm --recursive --force /*',
      'rm -rf ~/*',
      'rm -rfv --no-preserve-root /',
      'rm -rf / >/dev/null',
      '/usr/bin/sudo -u root rm -rf /',
    ]

    for (const payload of denyPayloads) {
      const res = evaluateMetisPermission({
        role: permissiveRole,
        request: { capability: 'terminal.exec', command: payload },
      })
      assert.equal(res.effectiveDecision, 'deny', `Expected deny for payload: ${JSON.stringify(payload)}`)
      assert.equal(res.source, 'global_baseline')
    }

    // Preserving `sudo` wrapper identity & semantic ask_strict redlines
    for (const sudoCmd of ['/usr/bin/sudo id', '\\sudo id', '"sudo" id']) {
      const subcmds = splitShellSubcommands(sudoCmd)
      assert.ok(
        subcmds.includes('sudo id'),
        `Expected normalized "sudo id" in subcommands for ${sudoCmd}, got ${JSON.stringify(subcmds)}`,
      )
      assert.ok(subcmds.includes('id'))
    }

    const askStrictPayloads = [
      '/usr/bin/sudo id',
      '\\sudo id',
      '"sudo" id',
      "'sudo' -i",
      'rm -fr dist',
      'rm -r -f build',
      'rm --recursive --force ./tmp',
      'git push origin main --force',
      'git -C repo push -f',
      'git push --force-with-lease origin main',
      'git push origin +main',
      'git push -uf origin main',
      'git push --signed --force',
      '/usr/bin/git push origin main --force',
    ]

    for (const payload of askStrictPayloads) {
      const res = evaluateMetisPermission({
        role: permissiveRole,
        request: { capability: 'terminal.exec', command: payload },
      })
      assert.equal(
        res.effect,
        'ask_strict',
        `Expected ask_strict for payload: ${JSON.stringify(payload)}`,
      )
      assert.equal(res.effectiveDecision, 'ask_strict')
      assert.equal(res.source, 'global_baseline')
    }

    // Normal `git push origin main` is NOT a force push
    const normalPush = evaluateMetisPermission({
      role: CODER_ROLE,
      request: { capability: 'terminal.exec', command: 'git push origin main' },
    })
    assert.equal(normalPush.effectiveDecision, 'ask')

    // Permissive role allow rules must NOT be spoofable via arbitrary relative/custom executable paths
    const spoofedAllow = evaluateMetisPermission({
      role: CODER_ROLE,
      request: { capability: 'terminal.exec', command: './git status' },
    })
    assert.equal(spoofedAllow.effectiveDecision, 'ask')
  })

  it('C1(e): escapeCommandPatternLiteral and escapeGlobLiteral prevent wildcard injection in literal session grants', () => {
    const literalCmd = 'echo foo*bar?\\baz'
    const escapedCmd = escapeCommandPatternLiteral(literalCmd)
    const grants: readonly MetisSessionGrant[] = [
      {
        id: 'grant-literal-cmd',
        capability: 'terminal.exec',
        scopeKey: `cmd:${literalCmd}`,
        label: 'Allow exact command',
        match: { commands: [escapedCmd] },
        createdAt: '2026-12-23T10:00:00Z',
      },
    ]

    const roleNoEchoAllow: MetisRoleSpec = {
      ...CODER_ROLE,
      permissions: { sandbox: 'workspace-write', rules: [] },
    }

    const exactMatch = evaluateMetisPermission({
      role: roleNoEchoAllow,
      request: { capability: 'terminal.exec', command: literalCmd },
      sessionGrants: grants,
    })
    assert.equal(exactMatch.effectiveDecision, 'allow')
    assert.equal(exactMatch.source, 'session_grant')

    const wildcardInjection = evaluateMetisPermission({
      role: roleNoEchoAllow,
      request: { capability: 'terminal.exec', command: 'echo fooXYZbar1\\baz' },
      sessionGrants: grants,
    })
    assert.equal(wildcardInjection.effectiveDecision, 'ask')

    assert.equal(matchGlobPath(escapeGlobLiteral('src/a*b?.ts'), 'src/a*b?.ts'), true)
    assert.equal(matchGlobPath(escapeGlobLiteral('src/a*b?.ts'), 'src/aXbY.ts'), false)
    assert.equal(matchGlobPath(escapeGlobLiteral('**/.env'), '**/.env'), true)
    assert.equal(matchGlobPath(escapeGlobLiteral('**/.env'), 'src/.env'), false)
    assert.equal(
      matchGlobPath(escapeGlobLiteral('C:\\work\\a*b.txt'), 'C:\\work\\a*b.txt'),
      true,
    )
    assert.equal(
      matchGlobPath(escapeGlobLiteral('C:\\work\\a*b.txt'), 'C:\\work\\aXb.txt'),
      false,
    )
  })

  it('C4: enforces sandbox=workspace-write to deny outside-workspace fs.write unless explicitly scoped by role rule', () => {
    // CODER_ROLE has sandbox='workspace-write' and defaults['fs.write']='allow'
    const inWorkspaceWrite = evaluateMetisPermission({
      role: CODER_ROLE,
      request: { capability: 'fs.write', path: 'src/index.ts', inWorkspace: true },
    })
    assert.equal(inWorkspaceWrite.effectiveDecision, 'allow')

    // Outside-workspace fs.write MUST be denied even with role default allow and a broad session grant
    const outsideWrite = evaluateMetisPermission({
      role: CODER_ROLE,
      request: { capability: 'fs.write', path: '/tmp/outside.txt', inWorkspace: false },
      sessionGrants: [
        {
          id: 'g-write',
          capability: 'fs.write',
          scopeKey: 'all',
          label: 'Grant fs.write',
          createdAt: '2026-12-23T10:00:00Z',
        },
      ],
    })
    assert.equal(outsideWrite.effect, 'deny')
    assert.equal(outsideWrite.effectiveDecision, 'deny')
    assert.equal(outsideWrite.source, 'role_capability')

    // Explicit `scope: 'outside_workspace'` rule permits configured effect (`ask` / `allow` / `ask_strict`)
    const roleWithOutsideScope: MetisRoleSpec = {
      ...CODER_ROLE,
      permissions: {
        ...CODER_ROLE.permissions,
        rules: [
          {
            capability: 'fs.write',
            effect: 'ask',
            match: { scope: 'outside_workspace' },
            reason: 'Ask before writing outside workspace',
          },
        ],
      },
    }
    const askedOutside = evaluateMetisPermission({
      role: roleWithOutsideScope,
      request: { capability: 'fs.write', path: '/tmp/outside.txt', inWorkspace: false },
    })
    assert.equal(askedOutside.effectiveDecision, 'ask')
    assert.equal(askedOutside.source, 'role_rule')

    // Explicit scoped path rule permits ONLY the matching outside-workspace path
    const roleWithOutsidePath: MetisRoleSpec = {
      ...CODER_ROLE,
      permissions: {
        ...CODER_ROLE.permissions,
        rules: [
          {
            capability: 'fs.write',
            effect: 'allow',
            match: { paths: ['/tmp/scratch/**'] },
            reason: 'Allow scratch writes',
          },
        ],
      },
    }
    assert.equal(
      evaluateMetisPermission({
        role: roleWithOutsidePath,
        request: { capability: 'fs.write', path: '/tmp/scratch/note.md', inWorkspace: false },
      }).effectiveDecision,
      'allow',
    )
    const deniedOtherOutside = evaluateMetisPermission({
      role: roleWithOutsidePath,
      request: { capability: 'fs.write', path: '/etc/hosts', inWorkspace: false },
    })
    assert.equal(deniedOtherOutside.effectiveDecision, 'deny')
    assert.equal(deniedOtherOutside.source, 'role_capability')
  })

  it('C5: expands ~/ with homeDir, normalizes Windows drive-relative paths, and defaults baseline secret paths to case-insensitive', () => {
    // homeDir expansion on pattern and target
    assert.equal(
      matchGlobPath('~/.aws/**', '/home/alice/.aws/credentials', { homeDir: '/home/alice' }),
      true,
    )
    assert.equal(
      matchGlobPath('~/.aws/**', '/home/bob/.aws/credentials', { homeDir: '/home/alice' }),
      false,
    )
    assert.equal(
      matchGlobPath('/home/alice/.aws/**', '~/.aws/credentials', { homeDir: '/home/alice' }),
      true,
    )

    // Windows drive-relative paths (`C:.env`, `C:foo/bar`)
    assert.equal(matchGlobPath('**/.env', 'C:.env'), true)
    assert.equal(matchGlobPath('**/.env', 'C:foo/bar/.env'), true)
    assert.equal(matchGlobPath('**/.env', 'C:.ENV', { caseInsensitive: true }), true)
    assert.equal(matchGlobPath('**/.env', 'C:.ENV', { caseInsensitive: false }), false)

    // Global baseline secret paths are ALWAYS case-insensitive (even when caseInsensitive: false)
    for (const secretPath of [
      '.ENV',
      'apps/api/.ENV.LOCAL',
      'CERT.PEM',
      'tls/SERVER.KEY',
      '/home/alice/.ssh/ID_RSA',
      'C:\\Users\\alice\\.SSH\\config',
      'C:.env',
      'C:.ENV',
    ]) {
      const res = evaluateMetisPermission({
        role: permissiveRole,
        request: { capability: 'fs.read', path: secretPath, inWorkspace: true },
        caseInsensitive: false,
      })
      assert.equal(res.effectiveDecision, 'deny', `Expected deny for ${secretPath}`)
      assert.equal(res.source, 'global_baseline')
    }

    // Custom baseline using `~/.aws/**` matches `/home/alice/.aws/credentials` when `homeDir` is passed
    const awsBaseline: MetisGlobalPermissionBaseline = {
      schemaVersion: 1,
      rules: [
        ...DEFAULT_GLOBAL_PERMISSION_BASELINE.rules,
        {
          capability: 'fs.read',
          effect: 'deny',
          match: { paths: ['~/.aws/**'] },
          reason: 'Global redline: AWS credentials are denied',
        },
      ],
    }
    const awsDenied = evaluateMetisPermission({
      role: permissiveRole,
      request: { capability: 'fs.read', path: '/home/alice/.aws/credentials', inWorkspace: false },
      globalBaseline: awsBaseline,
      homeDir: '/home/alice',
    })
    assert.equal(awsDenied.effectiveDecision, 'deny')
    assert.equal(awsDenied.source, 'global_baseline')

    // Normal role rules honor explicit `caseInsensitive` option (default false)
    const caseSensitiveRes = evaluateMetisPermission({
      role: REVIEWER_ROLE,
      request: { capability: 'fs.write', path: '.METIS/REVIEWS/PR-1.MD', inWorkspace: true },
    })
    assert.equal(caseSensitiveRes.effectiveDecision, 'deny')

    const caseInsensitiveRes = evaluateMetisPermission({
      role: REVIEWER_ROLE,
      request: { capability: 'fs.write', path: '.METIS/REVIEWS/PR-1.MD', inWorkspace: true },
      caseInsensitive: true,
    })
    assert.equal(caseInsensitiveRes.effectiveDecision, 'allow')
    assert.equal(caseInsensitiveRes.source, 'role_rule')
  })
})
