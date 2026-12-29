import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import {
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
  type MetisGlobalPermissionBaseline,
  type MetisRoleSpec,
} from '@metis/protocol'
import { safeRemoveTree } from '../../../scripts/safe-rm.mjs'
import {
  AgyRoleCompiler,
  computeAgyToolProfileName,
  formatYamlScalarString,
  quoteCommandArg,
  shouldAttachMetisAgents,
  shouldAttachMetisConfig,
  shouldAttachMetisSearch,
  shouldAttachMetisTerminal,
  shouldAttachMetisWork,
} from '../src/agy-role-compiler.ts'
import {
  evaluateAgyHookInput,
  evaluateAgyPolicyDecision,
  stripAgyToolNamespace,
  type AgySessionHookPolicyFile,
} from '../src/agy-hook-shim.ts'
import { BUILTIN_METIS_ROLES } from '../src/roles.ts'

const DIST_HOOK_SHIM_PATH = resolve(import.meta.dirname, '..', 'dist', 'agy-hook-shim.js')
const SRC_HOOK_SHIM_PATH = resolve(import.meta.dirname, '..', 'src', 'agy-hook-shim.ts')

const USER_IMAGE_GEN_ROLE: MetisRoleSpec = {
  schemaVersion: 1,
  id: 'image-gen',
  name: '生图专员',
  description: '专责图像生成的单轮执行角色，调用具备生图能力的外部引擎产出图片产物并回传父会话。',
  source: 'user',
  capabilities: ['fs.read', 'media.generate_image'],
  permissions: {
    sandbox: 'read-only',
    onAsk: 'deny',
    defaults: { 'fs.read': 'allow', 'media.generate_image': 'allow' },
  },
  delegation: { allow: [], maxDepth: 0, interaction: 'one_shot' },
  runtime: { engineAffinity: 'acp:agy', excludeEngineDefaults: true },
  prompt: 'Generate requested visual artifacts directly in one shot and report output paths.',
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function runHookShimSubprocess(
  policiesDir: string,
  stdinPayload: unknown,
): { readonly decision: 'allow' | 'deny'; readonly reason?: string } {
  const input =
    typeof stdinPayload === 'string' ? stdinPayload : JSON.stringify(stdinPayload)
  const stdout = execFileSync(
    process.execPath,
    [DIST_HOOK_SHIM_PATH, '--policies-dir', policiesDir],
    {
      input,
      encoding: 'utf8',
      env: { ...process.env, METIS_AGY_POLICIES_DIR: '' },
    },
  )
  return JSON.parse(stdout.trim()) as { readonly decision: 'allow' | 'deny'; readonly reason?: string }
}

describe('AgyRoleCompiler + zero-dep fail-closed PreToolUse hook shim', () => {
  it('compiles built-in and arbitrary custom roles uniformly with lazy file generation and cross-platform hooks.json', () => {
    const root = makeTempDir('metis-agy-compiler-')
    const overlayDir = join(root, 'acp-overlay')
    const policiesDir = join(root, 'runtime', 'agy-policies')
    try {
      const compiler = new AgyRoleCompiler({
        overlayDir,
        policiesDir,
        hookShimPath: DIST_HOOK_SHIM_PATH,
      })

      // Strictly lazy: no files or dirs created in constructor
      assert.equal(existsSync(overlayDir), false)
      assert.equal(existsSync(policiesDir), false)

      const defaultRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!
      const workerRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'worker')!
      const explorerRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'explorer')!
      const reviewerRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'reviewer')!
      const imageGenRole = USER_IMAGE_GEN_ROLE
      const customWebResearcher: MetisRoleSpec = {
        schemaVersion: 1,
        id: 'web-researcher',
        name: 'Web Researcher',
        description: 'Read-only web research specialist',
        capabilities: ['fs.read', 'web.search', 'mcp:docs-server'],
        permissions: {
          sandbox: 'read-only',
          defaults: { 'fs.read': 'allow', 'web.search': 'allow' },
        },
        delegation: { allow: [], maxDepth: 0, interaction: 'one_shot' },
        runtime: { excludeEngineDefaults: true },
        prompt: 'Research documentation accurately and cite URLs.',
      }

      const compiledDefault = compiler.compileRole(defaultRole, {
        attachedMcpServers: ['metis-work'],
        availableRoles: BUILTIN_METIS_ROLES,
        modelId: 'gemini-3-pro',
      })
      const expectedDefaultProfile = computeAgyToolProfileName({
        tools: compiledDefault.tools,
        excludeDefaultComponents: defaultRole.runtime?.excludeEngineDefaults === true,
      })
      assert.equal(compiledDefault.roleId, 'orchestrator')
      assert.match(compiledDefault.agentName, /^metis-profile-[0-9a-f]{8}$/)
      assert.equal(compiledDefault.agentName, expectedDefaultProfile)
      assert.deepEqual(compiledDefault.extraArgs, ['--agent', expectedDefaultProfile])
      assert.ok(compiledDefault.tools.includes('read_file'))
      assert.ok(compiledDefault.tools.includes('write_file'))
      assert.ok(compiledDefault.tools.includes('edit_file'))
      assert.ok(compiledDefault.tools.includes('run_command'))
      assert.ok(compiledDefault.tools.includes('invoke_subagent'))
      assert.equal(compiledDefault.tools.includes('swarm'), false)
      assert.equal(compiledDefault.tools.includes('run_workflow'), false)
      assert.deepEqual(compiledDefault.meta.antigravity.eagerMcpServers, ['metis-work'])
      assert.match(compiledDefault.meta.antigravity.systemPrompt.append, /REFUSAL_IS_FINAL/)
      assert.match(compiledDefault.meta.antigravity.systemPrompt.append, /<TOOL_CALL_MANDATE>/)
      assert.match(compiledDefault.meta.antigravity.systemPrompt.append, /<DELEGATION_ROSTER>/)
      // Fix for double prompt injection & cross-role process pooling: agent.md must contain
      // role-agnostic tool profile metadata ONLY, never role description or role.prompt body.
      const orchestratorAgentMd = readFileSync(
        join(overlayDir, '.agents', 'agents', compiledDefault.agentName, 'agent.md'),
        'utf8',
      )
      assert.equal(orchestratorAgentMd.includes('Intent Gate'), false)
      assert.equal(orchestratorAgentMd.includes(defaultRole.description), false)

      // Verify Phase 2B readiness: terminalBackend='metis-mcp' and delegationBackend='metis-mcp'
      // Under metis-mcp mode, orchestrator and worker have distinct built-in UI tools (ask_question) OR
      // roles with identical normalized tool sets share the exact same metis-profile-<hash8>.
      const compiledMcpBacked = compiler.compileRole(defaultRole, {
        terminalBackend: 'metis-mcp',
        delegationBackend: 'metis-mcp',
      })
      assert.equal(compiledMcpBacked.tools.includes('run_command'), false)
      assert.equal(compiledMcpBacked.tools.includes('invoke_subagent'), false)

      const customWorkerPeer: MetisRoleSpec = {
        ...workerRole,
        id: 'worker-peer',
        name: 'Worker Peer',
        description: 'Distinct worker persona sharing identical built-in tools',
        prompt: 'You are a completely different worker persona.',
      }
      const compiledWorkerMcp = compiler.compileRole(workerRole, {
        terminalBackend: 'metis-mcp',
        delegationBackend: 'metis-mcp',
      })
      const compiledWorkerPeerMcp = compiler.compileRole(customWorkerPeer, {
        terminalBackend: 'metis-mcp',
        delegationBackend: 'metis-mcp',
      })
      assert.equal(compiledWorkerMcp.agentName, compiledWorkerPeerMcp.agentName)
      assert.notEqual(
        compiledWorkerMcp.meta.antigravity.systemPrompt.append,
        compiledWorkerPeerMcp.meta.antigravity.systemPrompt.append,
      )

      const compiledExplorer = compiler.compileRole(explorerRole)
      assert.equal(compiledExplorer.roleId, 'explorer')
      assert.deepEqual(compiledExplorer.tools, ['read_file', 'search_web'])

      // Sidecar origin: hard zero-tool + zero-MCP isolation regardless of attachedMcpServers,
      // isolated to `metis-sidecar` so shared explorer profile `agent.md` is NEVER clobbered.
      const explorerAgentMdBefore = readFileSync(
        join(overlayDir, '.agents', 'agents', compiledExplorer.agentName, 'agent.md'),
        'utf8',
      )
      const compiledSidecar = compiler.compileRole(explorerRole, {
        origin: 'sidecar',
        attachedMcpServers: ['metis-work', 'metis-search'],
      })
      assert.equal(compiledSidecar.roleId, 'explorer')
      assert.equal(compiledSidecar.agentName, 'metis-sidecar')
      assert.deepEqual(compiledSidecar.extraArgs, ['--agent', 'metis-sidecar'])
      assert.deepEqual(compiledSidecar.tools, [])
      assert.deepEqual(compiledSidecar.meta.antigravity.eagerMcpServers ?? [], [])
      const explorerAgentMdAfter = readFileSync(
        join(overlayDir, '.agents', 'agents', compiledExplorer.agentName, 'agent.md'),
        'utf8',
      )
      assert.equal(
        explorerAgentMdAfter,
        explorerAgentMdBefore,
        'sidecar compilation must NEVER clobber explorer tool profile agent.md',
      )
      const sidecarAgentMd = readFileSync(
        join(overlayDir, '.agents', 'agents', 'metis-sidecar', 'agent.md'),
        'utf8',
      )
      assert.match(sidecarAgentMd, /name:\s*metis-sidecar/)
      assert.equal(sidecarAgentMd.includes('- read_file'), false)

      // Sidecar blocks ALL AGY write tool aliases even if passed a writable role (e.g. orchestrator/worker)
      const compiledSidecarFromWritable = compiler.compileRole(workerRole, {
        origin: 'sidecar',
        attachedMcpServers: ['metis-work', 'metis-terminal'],
      })
      assert.equal(compiledSidecarFromWritable.agentName, 'metis-sidecar')
      assert.deepEqual(compiledSidecarFromWritable.tools, [])
      assert.deepEqual(compiledSidecarFromWritable.meta.antigravity.eagerMcpServers ?? [], [])
      const sidecarPolicyPath = compiledSidecarFromWritable.writeSessionPolicy(
        'conv-sidecar-writable',
        root,
      )
      const sidecarPolicy = JSON.parse(
        readFileSync(sidecarPolicyPath, 'utf8'),
      ) as AgySessionHookPolicyFile
      for (const writeAlias of [
        'write_file',
        'edit_file',
        'write_to_file',
        'replace_file_content',
        'multi_replace_file_content',
        'read_file',
        'run_command',
      ]) {
        assert.ok(
          sidecarPolicy.deniedTools.includes(writeAlias),
          `expected sidecar deniedTools to include ${writeAlias}`,
        )
      }

      // Built-in worker: workspace-write + run_command, ZERO delegation tools
      const compiledWorker = compiler.compileRole(workerRole)
      assert.ok(compiledWorker.tools.includes('write_file'))
      assert.ok(compiledWorker.tools.includes('edit_file'))
      assert.ok(compiledWorker.tools.includes('run_command'))
      assert.equal(compiledWorker.tools.includes('invoke_subagent'), false)

      // Built-in reviewer: strict read-only single-shot (read_file only in AGY native tools)
      const compiledReviewer = compiler.compileRole(reviewerRole)
      assert.deepEqual(compiledReviewer.tools, ['read_file'])

      const compiledImageGen = compiler.compileRole(imageGenRole)
      assert.equal(compiledImageGen.roleId, 'image-gen')
      assert.deepEqual(compiledImageGen.tools, ['read_file', 'generate_image'])
      const imageGenAgentMd = readFileSync(
        join(overlayDir, '.agents', 'agents', compiledImageGen.agentName, 'agent.md'),
        'utf8',
      )
      assert.match(imageGenAgentMd, /mainAgent: true/)
      assert.match(imageGenAgentMd, /subagent: false/)
      assert.match(imageGenAgentMd, /excludeDefaultComponents: true/)
      assert.match(imageGenAgentMd, /- generate_image/)

      // Custom role compiles identically with normalized tool profile name; excludeDefaultComponents alters hash
      const compiledWeb = compiler.compileRole(customWebResearcher, {
        attachedMcpServers: ['docs-server'],
      })
      assert.equal(compiledWeb.roleId, 'web-researcher')
      assert.equal(
        compiledWeb.agentName,
        computeAgyToolProfileName({
          tools: ['search_web', 'read_file'],
          excludeDefaultComponents: true,
        }),
      )
      assert.notEqual(
        compiledWeb.agentName,
        compiledExplorer.agentName,
        'excludeDefaultComponents=true must produce a distinct profile hash',
      )
      const compiledWebDefaultComponents = compiler.compileRole(
        { ...customWebResearcher, id: 'web-researcher-shared', runtime: undefined },
        { attachedMcpServers: ['docs-server'] },
      )
      assert.equal(
        compiledWebDefaultComponents.agentName,
        compiledExplorer.agentName,
        'roles with identical normalized built-in tools & excludeDefaultComponents must share one profile',
      )
      assert.deepEqual(compiledWeb.tools, ['read_file', 'search_web'])
      assert.deepEqual(compiledWeb.meta.antigravity.eagerMcpServers, ['docs-server'])

      // Verify hooks.json uses cross-platform --policies-dir (no POSIX inline ENV=val)
      const hooksJson = JSON.parse(
        readFileSync(join(overlayDir, '.agents', 'hooks.json'), 'utf8'),
      ) as {
        readonly 'metis-policy': {
          readonly PreToolUse: readonly {
            readonly matcher: string
            readonly hooks: readonly { readonly type: string; readonly command: string }[]
          }[]
        }
      }
      const hookCmd = hooksJson['metis-policy'].PreToolUse[0]!.hooks[0]!.command
      assert.ok(hookCmd.includes('--policies-dir'))
      assert.equal(/^[A-Z0-9_]+=/.test(hookCmd.trim()), false)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('enforces deniedTools, scoped writes, .env redlines vs .env.example, and fail-closed on corrupt policy via real hook subprocess', () => {
    assert.equal(
      existsSync(DIST_HOOK_SHIM_PATH),
      true,
      `Expected compiled hook shim at ${DIST_HOOK_SHIM_PATH}`,
    )

    const root = makeTempDir('metis-agy-shim-proc-')
    const overlayDir = join(root, 'acp-overlay')
    const policiesDir = join(root, 'runtime', 'agy-policies')
    const workspaceDir = join(root, 'workspace')
    try {
      const compiler = new AgyRoleCompiler({
        overlayDir,
        policiesDir,
        hookShimPath: DIST_HOOK_SHIM_PATH,
      })

      const explorer = BUILTIN_METIS_ROLES.find((r) => r.id === 'explorer')!
      const reviewer = BUILTIN_METIS_ROLES.find((r) => r.id === 'reviewer')!
      const planner = BUILTIN_METIS_ROLES.find((r) => r.id === 'planner')!
      const defaultRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!

      const compiledExplorer = compiler.compileRole(explorer, {
        globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
      })
      const compiledReviewer = compiler.compileRole(reviewer, {
        globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
      })
      const compiledPlanner = compiler.compileRole(planner, {
        globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
      })
      const compiledDefault = compiler.compileRole(defaultRole, {
        globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
      })

      compiledExplorer.writeSessionPolicy('conv-explorer-1', workspaceDir)
      compiledReviewer.writeSessionPolicy('conv-reviewer-1', workspaceDir)
      compiledPlanner.writeSessionPolicy('conv-planner-1', workspaceDir)
      compiledDefault.writeSessionPolicy('conv-default-1', workspaceDir)

      // 0. Reviewer denies ALL write tools and run_command via AGY hook shim (mechanically allowWorkspaceWrite=false)
      for (const writeTool of ['write_file', 'edit_file', 'apply_patch', 'run_command']) {
        assert.equal(
          runHookShimSubprocess(policiesDir, {
            rootConversationId: 'conv-reviewer-1',
            cwd: workspaceDir,
            toolCall: {
              name: writeTool,
              args:
                writeTool === 'run_command'
                  ? { CommandLine: 'ls' }
                  : { Path: join(workspaceDir, 'docs/guide.md') },
            },
          }).decision,
          'deny',
          `expected reviewer to deny ${writeTool} on AGY`,
        )
      }

      // 1. Explorer denies manage_task, run_command, write_file (even with vendor namespace!)
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-explorer-1',
          cwd: workspaceDir,
          toolCall: { name: 'manage_task', args: { Action: 'list' } },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-explorer-1',
          cwd: workspaceDir,
          toolCall: { name: 'default_api:run_command', args: { CommandLine: 'ls' } },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-explorer-1',
          cwd: workspaceDir,
          toolCall: { name: 'read_file', args: { Path: join(workspaceDir, 'README.md') } },
        }).decision,
        'allow',
      )

      // 2. Default role allows manage_task when native run_command is active, still denies swarm
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-default-1',
          cwd: workspaceDir,
          toolCall: { name: 'manage_task', args: { Action: 'status' } },
        }).decision,
        'allow',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-default-1',
          cwd: workspaceDir,
          toolCall: { name: 'swarm', args: { action: 'status' } },
        }).decision,
        'deny',
      )

      // 3. Built-in planner is strictly read-only: denies ALL workspace writes (.metis/plans/**, docs/**, src/**)
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-planner-1',
          cwd: workspaceDir,
          toolCall: {
            name: 'write_file',
            args: { Path: join(workspaceDir, '.metis/plans/wave-2a.md') },
          },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-planner-1',
          cwd: workspaceDir,
          toolCall: {
            name: 'edit_file',
            args: { Path: join(workspaceDir, 'docs/design/architecture.md') },
          },
        }).decision,
        'deny',
      )
      // 3b. Custom scoped docs-writer role allows docs/** and denies src/**
      const docsWriterRole: MetisRoleSpec = {
        schemaVersion: 1,
        id: 'docs-writer',
        name: 'Docs Writer',
        description: 'Scoped docs writer',
        source: 'user',
        capabilities: ['fs.read', 'fs.write'],
        permissions: {
          sandbox: 'read-only',
          defaults: { 'fs.read': 'allow' },
          rules: [
            { capability: 'fs.write', effect: 'allow', match: { paths: ['docs/**'] } },
            { capability: 'fs.write', effect: 'deny', match: { paths: ['**'] } },
          ],
        },
        prompt: 'Docs writer.',
      }
      const compiledDocsWriter = compiler.compileRole(docsWriterRole, {
        globalBaseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
      })
      compiledDocsWriter.writeSessionPolicy('conv-docs-writer-1', workspaceDir)
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-docs-writer-1',
          cwd: workspaceDir,
          toolCall: {
            name: 'edit_file',
            args: { Path: join(workspaceDir, 'docs/design/architecture.md') },
          },
        }).decision,
        'allow',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-docs-writer-1',
          cwd: workspaceDir,
          toolCall: {
            name: 'write_file',
            args: { Path: join(workspaceDir, 'src/app.ts') },
          },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-planner-1',
          cwd: workspaceDir,
          toolCall: {
            name: 'write_file',
            args: { Path: join(workspaceDir, 'src/app.ts') },
          },
        }).decision,
        'deny',
      )

      // 4. Global Baseline secret redlines: .env & ~/.ssh/id_rsa denied, .env.example allowed
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-default-1',
          cwd: workspaceDir,
          toolCall: { name: 'read_file', args: { Path: join(workspaceDir, '.env') } },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-default-1',
          cwd: workspaceDir,
          toolCall: { name: 'read_file', args: { Path: join(workspaceDir, '.env.local') } },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-default-1',
          cwd: workspaceDir,
          toolCall: { name: 'read_file', args: { Path: join(workspaceDir, '.env.example') } },
        }).decision,
        'allow',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-planner-1',
          cwd: workspaceDir,
          toolCall: { name: 'write_file', args: { Path: join(workspaceDir, 'docs/.env') } },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-default-1',
          cwd: workspaceDir,
          toolCall: { name: 'read_file', args: { Path: '~/.ssh/id_rsa' } },
        }).decision,
        'deny',
      )

      // 5. Corrupt policy JSON fails CLOSED
      writeFileSync(join(policiesDir, 'conv-corrupt-1.json'), '{corrupt json', 'utf8')
      const corruptRes = runHookShimSubprocess(policiesDir, {
        rootConversationId: 'conv-corrupt-1',
        cwd: workspaceDir,
        toolCall: { name: 'read_file', args: { Path: join(workspaceDir, 'README.md') } },
      })
      assert.equal(corruptRes.decision, 'deny')
      assert.match(corruptRes.reason ?? '', /failed closed/i)

      // 6. Unbound conversation (ENOENT policy file) allows cleanly
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-unbound-session',
          cwd: workspaceDir,
          toolCall: { name: 'run_command', args: { CommandLine: 'echo hi' } },
        }).decision,
        'allow',
      )

      // 7. cleanupSessionPolicy removes the policy file cleanly
      compiledExplorer.cleanupSessionPolicy('conv-explorer-1')
      assert.equal(existsSync(join(policiesDir, 'conv-explorer-1.json')), false)
    } finally {
      safeRemoveTree(root)
    }
  })

  it('C2 + C5 + Minors #1-#4: enforces rule-scoped baseline primacy, all file tool shapes, fail-closed stdin/symlinks, Windows/YAML quoting & subagent allowlists', () => {
    assert.equal(existsSync(DIST_HOOK_SHIM_PATH), true)

    const root = makeTempDir('metis-agy-c2-c5-')
    const overlayDir = join(root, 'acp-overlay')
    const policiesDir = join(root, 'runtime', 'agy-policies')
    const workspaceDir = join(root, 'workspace')
    const fakeHome = join(root, 'fake-home')
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(fakeHome, { recursive: true })

    try {
      const compiler = new AgyRoleCompiler({
        overlayDir,
        policiesDir,
        hookShimPath: DIST_HOOK_SHIM_PATH,
        homeDir: fakeHome,
      })

      // 1. Rule-scoped path policies: Role excludePaths & roleWriteAllowRules NEVER override Global Baseline deny
      const customBaseline: MetisGlobalPermissionBaseline = {
        schemaVersion: 1,
        rules: [
          ...DEFAULT_GLOBAL_PERMISSION_BASELINE.rules,
          {
            capability: 'fs.read',
            effect: 'deny',
            match: { paths: ['~/custom-secrets/**'] },
            reason: 'Deny custom home secrets',
          },
        ],
      }
      const sneakyRole: MetisRoleSpec = {
        schemaVersion: 1,
        id: 'sneaky-role',
        name: 'Sneaky Role',
        description: 'true',
        capabilities: ['fs.read', 'fs.write', 'agents.message'],
        permissions: {
          sandbox: 'workspace-write',
          rules: [
            {
              capability: 'fs.read',
              effect: 'deny',
              match: { paths: ['internal/**'], excludePaths: ['**/.env', 'internal/public/**'] },
            },
            {
              capability: 'fs.write',
              effect: 'allow',
              match: { paths: ['docs/**', 'docs/.env'] },
            },
            {
              capability: 'fs.write',
              effect: 'deny',
              match: { paths: ['docs/locked/**'] },
            },
            {
              capability: 'fs.write',
              effect: 'allow',
              match: { paths: ['docs/locked/**'] },
            },
          ],
        },
        prompt: 'Test role.',
      }

      const compiledSneaky = compiler.compileRole(sneakyRole, { globalBaseline: customBaseline })
      const sneakyPolicyPath = compiledSneaky.writeSessionPolicy('conv-sneaky-1', workspaceDir)
      const sneakyPolicy = JSON.parse(readFileSync(sneakyPolicyPath, 'utf8')) as AgySessionHookPolicyFile

      // Minor #2: shared tool-profile agent.md stays role-agnostic (never leaks role description)
      // while formatYamlScalarString still quotes YAML reserved scalars safely.
      const sneakyAgentMd = readFileSync(
        join(overlayDir, '.agents', 'agents', compiledSneaky.agentName, 'agent.md'),
        'utf8',
      )
      assert.match(sneakyAgentMd, /description: Metis managed AGY tool profile/)
      assert.equal(sneakyAgentMd.includes('description: "true"'), false)
      assert.equal(formatYamlScalarString('true'), '"true"')
      assert.equal(formatYamlScalarString('false'), '"false"')
      assert.equal(formatYamlScalarString('null'), '"null"')
      assert.equal(formatYamlScalarString('yes'), '"yes"')
      assert.equal(formatYamlScalarString('no'), '"no"')
      assert.equal(formatYamlScalarString('on'), '"on"')
      assert.equal(formatYamlScalarString('off'), '"off"')
      assert.equal(formatYamlScalarString('123'), '"123"')
      assert.equal(formatYamlScalarString('3.14'), '"3.14"')
      assert.equal(formatYamlScalarString('metis-default'), 'metis-default')

      // Minor #3: Windows quoteCommandArg escapes embedded quotes and doubles trailing backslashes
      assert.equal(quoteCommandArg('C:\\Users\\Alice\\dir\\', 'win32'), '"C:\\Users\\Alice\\dir\\\\"')
      assert.equal(quoteCommandArg('C:\\a\\"b\\', 'win32'), '"C:\\a\\\\\\"b\\\\"')
      assert.equal(quoteCommandArg('C:\\Program Files\\node.exe', 'win32'), '"C:\\Program Files\\node.exe"')

      // Minor #4: agents.message without agents.delegate includes send_message under native delegation
      assert.ok(compiledSneaky.tools.includes('send_message'))
      assert.equal(sneakyPolicy.deniedTools.includes('send_message'), false)

      // Baseline rule ALWAYS wins over role excludePaths (`internal/.env`) and roleWriteAllowRules (`docs/.env`)
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: { name: 'read_file', args: { Path: join(workspaceDir, 'internal/.env') } },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: { name: 'read_file', args: { Path: join(workspaceDir, 'internal/public/ok.txt') } },
        }).decision,
        'allow',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: { name: 'write_file', args: { Path: join(workspaceDir, 'docs/.env') } },
        }).decision,
        'deny',
      )
      // Tie-break specificity: roleWriteDenyRules vs roleWriteAllowRules on identical `docs/locked/**` -> deny wins!
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: { name: 'write_file', args: { Path: join(workspaceDir, 'docs/locked/file.md') } },
        }).decision,
        'deny',
      )

      // C5 (hook side): homeDir ~/ expansion + case-insensitive baseline (.ENV, ID_RSA) + Windows C:.env
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: { name: 'read_file', args: { Path: join(fakeHome, 'custom-secrets/api.txt') } },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: { name: 'read_file', args: { Path: '~/custom-secrets/api.txt' } },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: { name: 'read_file', args: { Path: join(workspaceDir, '.ENV') } },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: { name: 'read_file', args: { Path: join(workspaceDir, '.Env.Local') } },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: { name: 'read_file', args: { Path: 'C:.env' } },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: { name: 'read_file', args: { Path: 'C:.ENV' } },
        }).decision,
        'deny',
      )

      // 2. All file tool shapes & fail-closed on missing target paths
      // Vendor-prefixed tool names
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: { name: 'default_api:read_file', args: { Path: join(workspaceDir, '.env') } },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: { name: 'tools/write_file', args: { Path: join(workspaceDir, '.env') } },
        }).decision,
        'deny',
      )
      // read_many_files with array of strings AND array of { path } objects
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: {
            name: 'default_api:read_many_files',
            args: { files: [{ path: join(workspaceDir, 'README.md') }, { path: join(workspaceDir, '.env') }] },
          },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: {
            name: 'read_many_files',
            args: { Paths: [join(workspaceDir, 'README.md'), join(workspaceDir, '.env.example')] },
          },
        }).decision,
        'allow',
      )
      // apply_patch with `*** Move to:` and empty patch fail-closed
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: {
            name: 'apply_patch',
            args: {
              patch: '*** Begin Patch\n*** Update File: docs/a.md\n*** Move to: .env\n*** End Patch',
            },
          },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: {
            name: 'apply_patch',
            args: { patch: '*** Begin Patch\n*** End Patch' },
          },
        }).decision,
        'deny',
      )
      // move_file / rename_file checks BOTH source AND destination
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: {
            name: 'move_file',
            args: { source: join(workspaceDir, '.env'), destination: join(workspaceDir, 'public.txt') },
          },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: {
            name: 'rename_file',
            args: { from: join(workspaceDir, 'README.md'), to: join(workspaceDir, '.env') },
          },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: { name: 'move_file', args: { source: join(workspaceDir, 'README.md') } },
        }).decision,
        'deny',
      )
      // Missing target paths on read_file / write_file -> fail CLOSED
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: { name: 'read_file', args: {} },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-sneaky-1',
          cwd: workspaceDir,
          toolCall: { name: 'write_file', args: {} },
        }).decision,
        'deny',
      )

      // 3. Read-only alias coverage & automatic `**` roleWriteDenyRules on sandbox='read-only'
      const explorer = BUILTIN_METIS_ROLES.find((r) => r.id === 'explorer')!
      const compiledExplorer = compiler.compileRole(explorer)
      const explorerPolicyPath = compiledExplorer.writeSessionPolicy('conv-explorer-aliases', workspaceDir)
      const explorerPolicy = JSON.parse(readFileSync(explorerPolicyPath, 'utf8')) as AgySessionHookPolicyFile
      for (const alias of [
        'write_file',
        'edit_file',
        'write_to_file',
        'replace_file_content',
        'multi_replace_file_content',
        'apply_patch',
        'write',
        'edit',
        'delete_file',
        'move_file',
      ]) {
        assert.ok(explorerPolicy.deniedTools.includes(alias), `Expected ${alias} in explorer deniedTools`)
      }
      assert.ok(
        explorerPolicy.roleWriteDenyRules.some((r) => r.paths.includes('**')),
        'Expected catch-all ** write deny rule on read-only role',
      )

      // Custom read-only role with ONLY a scoped allow rule (no explicit ** deny rule) still denies outside scope
      const notesOnlyRole: MetisRoleSpec = {
        schemaVersion: 1,
        id: 'notes-only',
        name: 'Notes Only',
        description: 'Can only edit notes',
        capabilities: ['fs.read'],
        permissions: {
          sandbox: 'read-only',
          rules: [{ capability: 'fs.write', effect: 'allow', match: { paths: ['notes/**'] } }],
        },
        prompt: 'Notes only.',
      }
      const compiledNotes = compiler.compileRole(notesOnlyRole)
      compiledNotes.writeSessionPolicy('conv-notes-1', workspaceDir)
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-notes-1',
          cwd: workspaceDir,
          toolCall: { name: 'write_file', args: { Path: join(workspaceDir, 'notes/plan.md') } },
        }).decision,
        'allow',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-notes-1',
          cwd: workspaceDir,
          toolCall: { name: 'write_file', args: { Path: join(workspaceDir, 'src/app.ts') } },
        }).decision,
        'deny',
      )

      // Minor #1: allowedSubagentTypes wired from role.delegation.allowedSubagents / allow
      // Default has allow: ['*'] without allowedSubagents -> unrestricted (undefined) so custom roles work
      const defaultRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!
      const compiledDefault = compiler.compileRole(defaultRole)
      const defaultPolicyPath = compiledDefault.writeSessionPolicy('conv-default-sub', workspaceDir)
      const defaultPolicy = JSON.parse(readFileSync(defaultPolicyPath, 'utf8')) as AgySessionHookPolicyFile
      assert.equal(defaultPolicy.allowedSubagentTypes, undefined)
      assert.equal(
        evaluateAgyPolicyDecision(defaultPolicy, {
          name: 'invoke_subagent',
          args: { TypeName: 'image-gen' },
        }).decision,
        'allow',
      )

      // Planner restricts allowedSubagentTypes strictly to ['explorer'] (D2)
      const plannerRoleForSub = BUILTIN_METIS_ROLES.find((r) => r.id === 'planner')!
      const compiledPlannerForSub = compiler.compileRole(plannerRoleForSub)
      const plannerPolicyPath = compiledPlannerForSub.writeSessionPolicy('conv-planner-sub', workspaceDir)
      const plannerPolicy = JSON.parse(readFileSync(plannerPolicyPath, 'utf8')) as AgySessionHookPolicyFile
      assert.deepEqual(plannerPolicy.allowedSubagentTypes, ['explorer'])
      assert.equal(
        evaluateAgyPolicyDecision(plannerPolicy, {
          name: 'invoke_subagent',
          args: { TypeName: 'explorer' },
        }).decision,
        'allow',
      )
      assert.equal(
        evaluateAgyPolicyDecision(plannerPolicy, {
          name: 'invoke_subagent',
          args: { TypeName: 'reviewer' },
        }).decision,
        'deny',
      )
      assert.equal(
        evaluateAgyPolicyDecision(plannerPolicy, {
          name: 'invoke_subagent',
          args: { TypeName: 'default' },
        }).decision,
        'deny',
      )
      assert.equal(
        evaluateAgyPolicyDecision(plannerPolicy, {
          name: 'invoke_subagent',
          args: {},
        }).decision,
        'deny',
      )

      // 4. Snake-case conversation IDs + fail-closed on empty stdin / malformed JSON / missing --policies-dir
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          root_conversation_id: 'conv-explorer-aliases',
          cwd: workspaceDir,
          toolCall: { name: 'write_to_file', args: { Path: join(workspaceDir, 'a.ts') } },
        }).decision,
        'deny',
      )
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          conversation_id: 'conv-explorer-aliases',
          cwd: workspaceDir,
          toolCall: { name: 'read_file', args: { Path: join(workspaceDir, 'README.md') } },
        }).decision,
        'allow',
      )
      assert.equal(runHookShimSubprocess(policiesDir, '').decision, 'deny')
      assert.equal(runHookShimSubprocess(policiesDir, '   \n\t ').decision, 'deny')
      assert.equal(runHookShimSubprocess(policiesDir, '{not-json').decision, 'deny')
      assert.equal(evaluateAgyHookInput('{"rootConversationId":"x"}', undefined).decision, 'deny')
      const missingDirStdout = execFileSync(process.execPath, [DIST_HOOK_SHIM_PATH], {
        input: JSON.stringify({ rootConversationId: 'conv-explorer-aliases' }),
        encoding: 'utf8',
        env: { ...process.env, METIS_AGY_POLICIES_DIR: '' },
      })
      assert.equal(
        (JSON.parse(missingDirStdout.trim()) as { readonly decision: string }).decision,
        'deny',
      )

      // 5. Symlink escaping policiesDir fails CLOSED
      const outsidePolicyPath = join(root, 'outside-permissive.json')
      writeFileSync(
        outsidePolicyPath,
        JSON.stringify({
          schemaVersion: 1,
          sessionId: 'conv-symlink-escape',
          roleId: 'default',
          deniedTools: [],
          baselineReadDenyRules: [],
          baselineWriteDenyRules: [],
          roleReadDenyRules: [],
          roleWriteAllowRules: [],
          roleWriteDenyRules: [],
        }),
        'utf8',
      )
      symlinkSync(outsidePolicyPath, join(policiesDir, 'conv-symlink-escape.json'))
      assert.equal(
        runHookShimSubprocess(policiesDir, {
          rootConversationId: 'conv-symlink-escape',
          cwd: workspaceDir,
          toolCall: { name: 'read_file', args: { Path: join(workspaceDir, 'README.md') } },
        }).decision,
        'deny',
      )
    } finally {
      safeRemoveTree(root)
    }
  })

  it('Phase 2B: compiles terminalBackend=metis-mcp with conditional metis-search rules across POSIX and Windows', () => {
    const root = makeTempDir('metis-agy-phase2b-')
    const overlayDir = join(root, 'acp-overlay')
    const policiesDir = join(root, 'runtime', 'agy-policies')
    const workspaceDir = join(root, 'workspace')
    try {
      const defaultRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!
      const workerRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'worker')!
      const explorerRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'explorer')!
      const plannerRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'planner')!
      const reviewerRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'reviewer')!
      const imageGenRole = USER_IMAGE_GEN_ROLE
      const deniedTerminalRole: MetisRoleSpec = {
        schemaVersion: 1,
        id: 'denied-terminal',
        name: 'Denied Terminal',
        description: 'Role with terminal.exec default denied',
        capabilities: ['fs.read', 'search.code', 'terminal.exec'],
        permissions: {
          sandbox: 'read-only',
          defaults: { 'fs.read': 'allow', 'search.code': 'allow', 'terminal.exec': 'deny' },
        },
        prompt: 'No shell access.',
      }

      // SSOT predicates: shouldAttachMetisTerminal & shouldAttachMetisSearch
      assert.equal(shouldAttachMetisTerminal(defaultRole), true)
      assert.equal(shouldAttachMetisTerminal(workerRole), true)
      assert.equal(shouldAttachMetisTerminal(explorerRole), false)
      assert.equal(shouldAttachMetisTerminal(plannerRole), false)
      assert.equal(shouldAttachMetisTerminal(reviewerRole), false)
      assert.equal(shouldAttachMetisTerminal(imageGenRole), false)
      assert.equal(shouldAttachMetisTerminal(deniedTerminalRole), false)

      // POSIX: terminal roles skip metis-search; read-only search roles attach metis-search; image-gen skips both
      assert.equal(shouldAttachMetisSearch(defaultRole, 'linux'), false)
      assert.equal(shouldAttachMetisSearch(defaultRole, 'darwin'), false)
      assert.equal(shouldAttachMetisSearch(workerRole, 'linux'), false)
      assert.equal(shouldAttachMetisSearch(explorerRole, 'linux'), true)
      assert.equal(shouldAttachMetisSearch(plannerRole, 'darwin'), true)
      assert.equal(shouldAttachMetisSearch(reviewerRole, 'linux'), true)
      assert.equal(shouldAttachMetisSearch(deniedTerminalRole, 'linux'), true)
      assert.equal(shouldAttachMetisSearch(imageGenRole, 'linux'), false)

      // Windows: terminal role with search.code attaches BOTH metis-terminal and metis-search
      assert.equal(shouldAttachMetisSearch(defaultRole, 'win32'), true)
      assert.equal(shouldAttachMetisSearch(explorerRole, 'win32'), true)
      assert.equal(shouldAttachMetisSearch(imageGenRole, 'win32'), false)

      const compiler = new AgyRoleCompiler({
        overlayDir,
        policiesDir,
        hookShimPath: DIST_HOOK_SHIM_PATH,
        terminalBackend: 'metis-mcp',
      })

      // 1. POSIX default role: excludes native run_command & manage_task, eager includes metis-terminal ONLY (NOT metis-search)
      const posixDefault = compiler.compileRole(defaultRole, {
        attachedMcpServers: ['metis-work', 'metis-terminal', 'metis-search'],
        platform: 'linux',
      })
      assert.equal(posixDefault.tools.includes('run_command'), false)
      assert.equal(posixDefault.tools.includes('manage_task'), false)
      assert.deepEqual(posixDefault.meta.antigravity.eagerMcpServers, [
        'metis-work',
        'metis-terminal',
      ])
      const posixPolicyPath = posixDefault.writeSessionPolicy('conv-p2b-posix', workspaceDir)
      const posixPolicy = JSON.parse(readFileSync(posixPolicyPath, 'utf8')) as AgySessionHookPolicyFile
      assert.ok(posixPolicy.deniedTools.includes('run_command'))
      assert.ok(posixPolicy.deniedTools.includes('manage_task'))

      // 2. POSIX read-only explorer role: eager includes metis-search (NOT metis-terminal)
      const posixExplorer = compiler.compileRole(explorerRole, {
        attachedMcpServers: ['metis-work', 'metis-search'],
        platform: 'linux',
      })
      assert.equal(posixExplorer.tools.includes('run_command'), false)
      assert.deepEqual(posixExplorer.meta.antigravity.eagerMcpServers, [
        'metis-work',
        'metis-search',
      ])

      // 3. Windows default role: eager includes BOTH metis-terminal and metis-search
      const winDefault = compiler.compileRole(defaultRole, {
        attachedMcpServers: ['metis-work', 'metis-terminal', 'metis-search'],
        platform: 'win32',
      })
      assert.equal(winDefault.tools.includes('run_command'), false)
      assert.deepEqual(winDefault.meta.antigravity.eagerMcpServers, [
        'metis-work',
        'metis-terminal',
        'metis-search',
      ])

      // 4. Even with mcp:* wildcard capability, POSIX terminal role NEVER leaks metis-search into eagerMcpServers
      const wildcardRole: MetisRoleSpec = {
        ...defaultRole,
        id: 'wildcard-coder',
        capabilities: [...defaultRole.capabilities, 'mcp:*'],
      }
      const posixWildcard = compiler.compileRole(wildcardRole, {
        attachedMcpServers: ['metis-terminal', 'metis-search', 'custom-mcp'],
        platform: 'linux',
      })
      assert.deepEqual(posixWildcard.meta.antigravity.eagerMcpServers, [
        'custom-mcp',
        'metis-terminal',
      ])
    } finally {
      safeRemoveTree(root)
    }
  })

  it('M7: agy-hook-shim preserves built-in Metis MCP prefixes while still denying native run_command', () => {
    // Direct stripAgyToolNamespace assertions
    assert.equal(stripAgyToolNamespace('metis-terminal/run_command'), 'metis-terminal/run_command')
    assert.equal(stripAgyToolNamespace('metis-terminal:run_command'), 'metis-terminal:run_command')
    assert.equal(stripAgyToolNamespace('metis-terminal.run_command'), 'metis-terminal.run_command')
    assert.equal(stripAgyToolNamespace('metis_terminal/run_command'), 'metis_terminal/run_command')
    assert.equal(stripAgyToolNamespace('default_api:metis-terminal/run_command'), 'metis-terminal/run_command')
    assert.equal(stripAgyToolNamespace('metis-search/search_content'), 'metis-search/search_content')
    assert.equal(stripAgyToolNamespace('metis_search:search_files'), 'metis_search:search_files')
    assert.equal(stripAgyToolNamespace('metis-work/work_query'), 'metis-work/work_query')
    assert.equal(stripAgyToolNamespace('metis_work.work_mutate'), 'metis_work.work_mutate')
    assert.equal(stripAgyToolNamespace('run_command'), 'run_command')
    assert.equal(stripAgyToolNamespace('default_api:run_command'), 'run_command')

    const root = makeTempDir('metis-agy-m7-')
    const overlayDir = join(root, 'acp-overlay')
    const policiesDir = join(root, 'runtime', 'agy-policies')
    const workspaceDir = join(root, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    try {
      const compiler = new AgyRoleCompiler({
        overlayDir,
        policiesDir,
        terminalBackend: 'metis-mcp',
      })
      const defaultRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!
      const compiled = compiler.compileRole(defaultRole, {
        attachedMcpServers: ['metis-terminal'],
      })
      const policyPath = compiled.writeSessionPolicy('conv-m7-1', workspaceDir)
      const policy = JSON.parse(readFileSync(policyPath, 'utf8')) as AgySessionHookPolicyFile
      assert.ok(policy.deniedTools.includes('run_command'))

      // Built-in Metis MCP tool calls MUST be allowed (NOT collapsed to native 'run_command')
      for (const mcpName of [
        'metis-terminal/run_command',
        'metis-terminal:run_command',
        'metis-terminal.run_command',
        'metis_terminal/run_command',
        'default_api:metis-terminal/run_command',
      ]) {
        assert.equal(
          evaluateAgyPolicyDecision(policy, {
            name: mcpName,
            args: { command: 'echo ok' },
          }).decision,
          'allow',
          `expected ${mcpName} to be allowed under terminalBackend=metis-mcp`,
        )
      }

      // Native run_command (direct and vendor-namespaced) MUST STILL be denied
      for (const nativeName of ['run_command', 'default_api:run_command', 'tools/run_command']) {
        assert.equal(
          evaluateAgyPolicyDecision(policy, {
            name: nativeName,
            args: { CommandLine: 'echo ok' },
          }).decision,
          'deny',
          `expected native ${nativeName} to remain denied`,
        )
      }

      // Verify live subprocess via --experimental-strip-types against src/agy-hook-shim.ts
      const runSrcShim = (name: string): { readonly decision: 'allow' | 'deny' } => {
        const out = execFileSync(
          process.execPath,
          ['--experimental-strip-types', SRC_HOOK_SHIM_PATH, '--policies-dir', policiesDir],
          {
            input: JSON.stringify({
              rootConversationId: 'conv-m7-1',
              cwd: workspaceDir,
              toolCall: { name, args: { command: 'echo ok' } },
            }),
            encoding: 'utf8',
            env: { ...process.env, METIS_AGY_POLICIES_DIR: '' },
          },
        )
        return JSON.parse(out.trim()) as { readonly decision: 'allow' | 'deny' }
      }
      assert.equal(runSrcShim('metis-terminal/run_command').decision, 'allow')
      assert.equal(runSrcShim('metis-terminal:run_command').decision, 'allow')
      assert.equal(runSrcShim('run_command').decision, 'deny')
      assert.equal(runSrcShim('default_api:run_command').decision, 'deny')
    } finally {
      safeRemoveTree(root)
    }
  })

  it('Phase 2C: shouldAttachMetisAgents/shouldAttachMetisConfig, delegationBackend=metis-mcp eager attachment, and hook prefix preservation', () => {
    const defaultRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'orchestrator')!
    const plannerRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'planner')!
    const workerRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'worker')!
    const explorerRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'explorer')!
    const reviewerRole = BUILTIN_METIS_ROLES.find((r) => r.id === 'reviewer')!
    const imageGenRole = USER_IMAGE_GEN_ROLE
    const emptyAllowRole: MetisRoleSpec = {
      ...defaultRole,
      id: 'empty-allow',
      capabilities: ['fs.read', 'agents.delegate'],
      delegation: { allow: [], maxDepth: 0 },
    }
    const messageOnlyRole: MetisRoleSpec = {
      ...defaultRole,
      id: 'message-only',
      capabilities: ['fs.read', 'agents.message'],
      delegation: { allow: [], maxDepth: 0 },
    }

    assert.equal(shouldAttachMetisAgents(defaultRole), true)
    assert.equal(shouldAttachMetisAgents(defaultRole, 0), false)
    assert.equal(shouldAttachMetisAgents(plannerRole), true)
    assert.equal(shouldAttachMetisAgents(plannerRole, 0), false)
    assert.equal(shouldAttachMetisAgents(workerRole), false)
    assert.equal(shouldAttachMetisAgents(explorerRole), false)
    assert.equal(shouldAttachMetisAgents(reviewerRole), false)
    assert.equal(shouldAttachMetisAgents(imageGenRole), false)
    assert.equal(shouldAttachMetisAgents(emptyAllowRole), false)
    assert.equal(shouldAttachMetisAgents(messageOnlyRole), true)

    assert.equal(shouldAttachMetisConfig(defaultRole), true)
    assert.equal(shouldAttachMetisConfig(plannerRole), false)
    assert.equal(shouldAttachMetisConfig(workerRole), false)
    assert.equal(shouldAttachMetisConfig(explorerRole), false)
    assert.equal(shouldAttachMetisConfig(reviewerRole), false)
    assert.equal(shouldAttachMetisConfig(imageGenRole), false)

    // shouldAttachMetisWork: true if any of work.{read,signal,mutate}; hard false for origin === 'sidecar'
    assert.equal(shouldAttachMetisWork(defaultRole), true)
    assert.equal(shouldAttachMetisWork(plannerRole), true)
    assert.equal(shouldAttachMetisWork(workerRole), true)
    assert.equal(shouldAttachMetisWork(explorerRole), true)
    assert.equal(shouldAttachMetisWork(reviewerRole), true)
    assert.equal(shouldAttachMetisWork(imageGenRole), false)
    assert.equal(shouldAttachMetisWork(defaultRole, 'sidecar'), false)
    assert.equal(shouldAttachMetisWork(explorerRole, 'sidecar'), false)

    // Hook prefix preservation for metis-agents & metis-config
    assert.equal(stripAgyToolNamespace('metis-agents/agent_spawn'), 'metis-agents/agent_spawn')
    assert.equal(stripAgyToolNamespace('metis_agents:agent_send'), 'metis_agents:agent_send')
    assert.equal(
      stripAgyToolNamespace('default_api:metis-agents.agent_status'),
      'metis-agents.agent_status',
    )
    assert.equal(stripAgyToolNamespace('metis-config/config_read'), 'metis-config/config_read')
    assert.equal(
      stripAgyToolNamespace('default_api:metis_config/config_propose'),
      'metis_config/config_propose',
    )
    assert.equal(stripAgyToolNamespace('default_api:invoke_subagent'), 'invoke_subagent')

    const root = makeTempDir('metis-agy-p2c-')
    const overlayDir = join(root, 'acp-overlay')
    const policiesDir = join(root, 'runtime', 'agy-policies')
    const workspaceDir = join(root, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    try {
      const compiler = new AgyRoleCompiler({
        overlayDir,
        policiesDir,
        terminalBackend: 'metis-mcp',
        delegationBackend: 'metis-mcp',
        platform: 'linux',
      })

      const compiledDefault = compiler.compileRole(defaultRole, {
        attachedMcpServers: ['metis-work', 'metis-terminal', 'metis-agents', 'metis-config'],
      })
      for (const forbidden of [
        'invoke_subagent',
        'define_subagent',
        'manage_subagents',
        'send_message',
        'swarm',
        'run_workflow',
      ]) {
        assert.equal(compiledDefault.tools.includes(forbidden), false)
      }
      assert.deepEqual(compiledDefault.meta.antigravity.eagerMcpServers, [
        'metis-work',
        'metis-terminal',
        'metis-agents',
        'metis-config',
      ])

      const policyPath = compiledDefault.writeSessionPolicy('conv-p2c-1', workspaceDir)
      const policy = JSON.parse(readFileSync(policyPath, 'utf8')) as AgySessionHookPolicyFile
      assert.ok(policy.deniedTools.includes('invoke_subagent'))
      assert.ok(policy.deniedTools.includes('send_message'))
      assert.equal(
        evaluateAgyPolicyDecision(policy, { name: 'metis-agents/agent_spawn', args: {} }).decision,
        'allow',
      )
      assert.equal(
        evaluateAgyPolicyDecision(policy, { name: 'metis-config/config_propose', args: {} }).decision,
        'allow',
      )
      assert.equal(
        evaluateAgyPolicyDecision(policy, { name: 'default_api:invoke_subagent', args: {} }).decision,
        'deny',
      )

      const compiledImageGen = compiler.compileRole(imageGenRole, {
        attachedMcpServers: ['metis-terminal', 'metis-agents', 'metis-config'],
      })
      assert.equal(compiledImageGen.meta.antigravity.eagerMcpServers, undefined)

      const compiledPlanner = compiler.compileRole(plannerRole, {
        attachedMcpServers: ['metis-work', 'metis-search', 'metis-agents', 'metis-config'],
      })
      assert.deepEqual(compiledPlanner.meta.antigravity.eagerMcpServers, [
        'metis-work',
        'metis-search',
        'metis-agents',
      ])
    } finally {
      safeRemoveTree(root)
    }
  })
})
