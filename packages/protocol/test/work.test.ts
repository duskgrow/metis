import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  extractAttributedPathsFromArtifactL2,
  extractMarkdownMermaidBlocks,
  formatSessionArtifactUri,
  formatWorkArtifactUri,
  isDecisionBriefEnvelope,
  isDeliveryBriefEnvelope,
  isForbiddenWorkspaceMetisPath,
  isResearchBriefEnvelope,
  isReviewBriefEnvelope,
  isSpecBriefEnvelope,
  METIS_WORK_ROUTES,
  normalizeMetisLogicalSlot,
  normalizeWorkL1Summary,
  parseMetisArtifactUri,
  parseWorkAcceptanceCheckVerdict,
  parseWorkActionType,
  parseWorkArtifactKind,
  parseWorkArtifactL2Envelope,
  parseWorkAwaitingLandingTrait,
  parseWorkDecompositionBoundaryReason,
  parseWorkDispatchIsolationMode,
  parseWorkEdgeSource,
  parseWorkIsolationKind,
  parseWorkLeaseAccess,
  parseWorkLeaseStatus,
  parseWorkLiveExecutionState,
  parseWorkSizingTier,
  parseWorkStopReason,
  validateConventionalCommitSubject,
  validateMarkdownRenderability,
  validateWorkArtifactL2EnvelopeStrict,
  WORK_ACCEPTANCE_CHECK_VERDICTS,
  WORK_ACTION_TYPES,
  WORK_ARTIFACT_KINDS,
  WORK_ARTIFACT_L2_ENVELOPE_KINDS,
  type WorkAcceptanceCheckDto,
  type WorkActionRequest,
  type WorkActionResponse,
  type WorkDetailResponse,
  type WorkGlassBoxCardDto,
  type WorkIntegrationOutcomeDto,
} from '../src/work.ts'

describe('Work OS v2 M1 Protocol Contracts', () => {
  it('exposes exact static autopilot route and v2 enum parsers', () => {
    assert.equal(METIS_WORK_ROUTES.autopilot, '/api/metis/work/autopilot')
    for (const path of Object.values(METIS_WORK_ROUTES)) {
      assert.equal(path.includes(':'), false, `route must be exact static path: ${path}`)
    }

    assert.ok(WORK_ARTIFACT_KINDS.includes('review'))
    assert.ok(WORK_ARTIFACT_KINDS.includes('media'))
    assert.equal(parseWorkArtifactKind('REVIEW'), 'review')
    assert.equal(parseWorkArtifactKind('media'), 'media')

    assert.ok(WORK_ACTION_TYPES.includes('override_block'))
    assert.ok(WORK_ACTION_TYPES.includes('materialize_split'))
    assert.ok(WORK_ACTION_TYPES.includes('reawaken'))
    assert.equal(parseWorkActionType('override_block'), 'override_block')
    assert.equal(parseWorkActionType('materialize_split'), 'materialize_split')
    assert.equal(parseWorkActionType('reawaken'), 'reawaken')

    assert.equal(parseWorkIsolationKind('git_worktree'), 'git_worktree')
    assert.equal(parseWorkIsolationKind('copy_on_write'), 'copy_on_write')
    assert.equal(parseWorkIsolationKind('invalid'), undefined)

    assert.equal(parseWorkLeaseAccess('read_only'), 'read_only')
    assert.equal(parseWorkLeaseAccess('read_write'), 'read_write')
    assert.equal(parseWorkLeaseStatus('orphaned'), 'orphaned')

    assert.equal(parseWorkLiveExecutionState('discussing'), 'discussing')
    assert.equal(parseWorkLiveExecutionState('awaiting_human'), 'awaiting_human')
    assert.equal(parseWorkStopReason('ready_for_review'), 'ready_for_review')
    assert.equal(parseWorkStopReason('blocked_external'), 'blocked_external')
    assert.equal(parseWorkStopReason('host_draining_parked'), 'host_draining_parked')
    assert.equal(parseWorkStopReason('HOST_RESTART_INTERRUPTED'), 'host_restart_interrupted')

    assert.equal(parseWorkSizingTier('milestone'), 'milestone')
    assert.equal(parseWorkEdgeSource('hotspot'), 'hotspot')
    assert.equal(parseWorkEdgeSource('supersede'), 'supersede')
    assert.equal(parseWorkDecompositionBoundaryReason('independent_deliverable'), 'independent_deliverable')
    assert.equal(parseWorkDispatchIsolationMode('in_place'), 'in_place')
  })

  it('supports v2.1 acceptance checks and two-way redirect action contracts', () => {
    assert.deepEqual(WORK_ACCEPTANCE_CHECK_VERDICTS, ['verified', 'attention', 'pending'])
    assert.equal(parseWorkAcceptanceCheckVerdict('VERIFIED'), 'verified')
    assert.equal(parseWorkAcceptanceCheckVerdict('attention'), 'attention')
    assert.equal(parseWorkAcceptanceCheckVerdict('pending'), 'pending')
    assert.equal(parseWorkAcceptanceCheckVerdict('bogus'), undefined)

    const check: WorkAcceptanceCheckDto = {
      text: '单测与契约门禁通过',
      verdict: 'verified',
      evidence: 'CI Proof',
      artifactId: 'art_001',
      verifiedBy: 'ci',
    }
    const cardL2: Pick<WorkGlassBoxCardDto['l2'], 'acceptanceChecks'> = {
      acceptanceChecks: [check],
    }
    const detailChecks: Pick<WorkDetailResponse, 'acceptanceChecks'> = {
      acceptanceChecks: [check],
    }
    const redirectReq: WorkActionRequest = {
      workId: 'wrk_1',
      action: 'redirect',
      toStatus: 'shaping',
      note: '重新确认隔离边界',
      criterion: '单测与契约门禁通过',
      dispatchFollowup: true,
    }
    const redirectRes: Pick<WorkActionResponse, 'deliveredToSessionId' | 'followupError'> = {
      deliveredToSessionId: 'sess_main_1',
      followupError: null,
    }
    assert.equal(cardL2.acceptanceChecks?.[0]?.verdict, 'verified')
    assert.equal(detailChecks.acceptanceChecks?.[0]?.artifactId, 'art_001')
    assert.equal(redirectReq.criterion, '单测与契约门禁通过')
    assert.equal(redirectReq.dispatchFollowup, true)
    assert.equal(redirectRes.deliveredToSessionId, 'sess_main_1')
    assert.equal(redirectRes.followupError, null)
  })

  it('parses spec_brief_v1, delivery_brief_v1, and review_brief_v1 L2 envelopes safely and normalizes L1 summaries', () => {
    const spec = parseWorkArtifactL2Envelope({
      envelopeKind: 'spec_brief_v1',
      goal: '统一角色原型与渐进交付视图',
      sizingTier: 'milestone',
      affectedModules: ['packages/protocol', 'apps/desktop'],
      mermaidDiagram: 'flowchart LR\n  A --> B',
      keyDecisions: [{ topic: '角色模型', decision: '5原型', tradeoff: '隐藏 legacy workRole' }],
      nonGoals: ['不引入新依赖'],
    })
    assert.equal(spec?.envelopeKind, 'spec_brief_v1')
    assert.equal(spec?.keyDecisions.length, 1)

    const delivery = parseWorkArtifactL2Envelope({
      envelopeKind: 'delivery_brief_v1',
      filesChanged: 4,
      insertions: 120,
      deletions: 18,
      cohorts: [
        {
          title: 'packages/protocol',
          intent: '更新契约类型',
          paths: ['packages/protocol/src/work.ts'],
          risk: 'high',
        },
      ],
      verifications: [{ command: 'pnpm test', passed: true, summary: 'all passed' }],
    })
    assert.equal(delivery?.envelopeKind, 'delivery_brief_v1')
    assert.equal(delivery?.cohorts[0]?.risk, 'high')

    const review = parseWorkArtifactL2Envelope({
      envelopeKind: 'review_brief_v1',
      verdict: 'changes_requested',
      criteriaMatrix: [{ criterion: '测试通过', status: 'verified', evidence: 'proof' }],
      findings: [
        {
          severity: 'major',
          title: '边界未检查',
          location: 'packages/work-core/src/mcp/server.ts:1500',
          scenario: '传入超长 l2',
          fix: '增加 32 KiB 校验',
        },
      ],
      round: 1,
      maxRounds: 3,
    })
    assert.equal(review?.envelopeKind, 'review_brief_v1')
    assert.equal(review?.counts.major, 1)
    assert.equal(review?.counts.critical, 0)

    // Legacy/malformed objects fail safely to null without throwing
    assert.equal(parseWorkArtifactL2Envelope(null), null)
    assert.equal(parseWorkArtifactL2Envelope({ summary: 'legacy artifact' }), null)
    assert.equal(parseWorkArtifactL2Envelope({ envelopeKind: 'spec_brief_v1' }), null)
    assert.equal(
      parseWorkArtifactL2Envelope({ envelopeKind: 'review_brief_v1', verdict: 'bogus' }),
      null,
    )

    // /unslop L1 normalization
    assert.equal(
      normalizeWorkL1Summary('总结：\n  完成了 M2 渐进交付   卡片与契约  '),
      '完成了 M2 渐进交付 卡片与契约',
    )
    const longLine = 'A'.repeat(140)
    const clipped = normalizeWorkL1Summary(longLine, 100)
    assert.equal(Array.from(clipped).length, 100)
    assert.ok(clipped.endsWith('…'))
  })

  it('parses delivery_brief_v1 aliases, extracts attributed paths SSOT, and parses discriminated awaitingLanding traits', () => {
    const manyFiles = Array.from({ length: 50 }, (_, idx) => `src/mod-${idx}.ts`)
    const aliased = parseWorkArtifactL2Envelope({
      schema: 'delivery_brief_v1',
      cohorts: [
        {
          name: 'Core Refactor',
          summary: 'Split landing gate',
          files: manyFiles,
        },
        {
          paths: ['./docs\\work-system.md'],
        },
      ],
      verifications: [
        { command: 'pnpm run test', outcome: 'pass', detail: '42 passed' },
        { command: 'pnpm run lint', status: 'failed', summary: '1 error' },
      ],
    })
    assert.equal(aliased?.envelopeKind, 'delivery_brief_v1')
    assert.equal(aliased?.filesChanged, 51)
    assert.equal(aliased?.cohorts.length, 2)
    assert.equal(aliased?.cohorts[0]?.title, 'Core Refactor')
    assert.equal(aliased?.cohorts[0]?.intent, 'Split landing gate')
    assert.equal(aliased?.cohorts[0]?.paths.length, 50)
    assert.equal(aliased?.cohorts[1]?.title, '代码变更')
    assert.equal(aliased?.cohorts[1]?.intent, '代码变更')
    assert.equal(aliased?.verifications.length, 2)
    assert.equal(aliased?.verifications[0]?.passed, true)
    assert.equal(aliased?.verifications[0]?.summary, '42 passed')
    assert.equal(aliased?.verifications[1]?.passed, false)

    const extracted = extractAttributedPathsFromArtifactL2({
      schema: 'delivery_brief_v1',
      attributedPaths: ['./packages/a.ts', 'packages\\b.ts', '../escape.ts', '/abs/bad.ts'],
      cohorts: [
        { name: 'c1', files: ['packages/b.ts', 'packages/c.ts'] },
      ],
      files: [{ path: 'packages/d.ts' }, 'packages/a.ts'],
    })
    assert.deepEqual(extracted, ['packages/a.ts', 'packages/b.ts', 'packages/c.ts', 'packages/d.ts'])

    // Legacy worktree_overlap without mode
    const legacyOverlap = parseWorkAwaitingLandingTrait({
      targetBranch: 'main',
      overlappingPaths: ['./src/a.ts', 'src\\b.ts'],
      updatedAt: '2026-12-28T00:00:00.000Z',
    })
    assert.equal(legacyOverlap?.mode, 'worktree_overlap')
    assert.equal(legacyOverlap?.targetBranch, 'main')
    assert.deepEqual(legacyOverlap?.overlappingPaths, ['src/a.ts', 'src/b.ts'])

    // New discriminated in_place_commit with preselectedPaths and disputedFiles
    const inPlaceTrait = parseWorkAwaitingLandingTrait({
      mode: 'in_place_commit',
      reason: 'post_run_drift',
      candidatePaths: manyFiles,
      preselectedPaths: manyFiles.slice(0, 48),
      disputedFiles: [
        { path: 'src/mod-48.ts', reason: 'post_run_drift', detail: '审阅期间发生改动' },
        { path: 'src/mod-49.ts', reason: 'peer_work_overlap' },
        { path: '../bad.ts', reason: 'pre_existing_dirty' },
      ],
      overlappingPaths: ['src/mod-49.ts'],
      attributionSource: 'verified_execution',
      dirtyCount: 50,
      autoPassedByReview: true,
      blockDetail: '检测到 1 个文件在审阅期间发生改动',
    })
    assert.equal(inPlaceTrait?.mode, 'in_place_commit')
    assert.equal(inPlaceTrait?.reason, 'post_run_drift')
    assert.equal(inPlaceTrait?.candidatePaths.length, 50)
    assert.equal(inPlaceTrait?.preselectedPaths.length, 48)
    assert.equal(inPlaceTrait?.disputedFiles.length, 2)
    assert.equal(inPlaceTrait?.disputedFiles[0]?.reason, 'post_run_drift')
    assert.equal(inPlaceTrait?.autoPassedByReview, true)
    assert.equal(parseWorkAwaitingLandingTrait({}), null)
    assert.equal(parseWorkAwaitingLandingTrait(null), null)

    const actionReq: WorkActionRequest = {
      workId: 'wrk_1',
      action: 'approve',
      commitInPlace: true,
      commitPaths: ['src/mod-0.ts'],
    }
    const outcome: WorkIntegrationOutcomeDto = {
      outcome: 'attribution_triggered',
      attempts: 1,
    }
    assert.deepEqual(actionReq.commitPaths, ['src/mod-0.ts'])
    assert.equal(outcome.outcome, 'attribution_triggered')
  })

  it('parses and formats metis:// virtual URIs and detects forbidden workspace .metis paths', () => {
    assert.ok(WORK_ACTION_TYPES.includes('promote_artifact'))
    assert.equal(parseWorkActionType('PROMOTE_ARTIFACT'), 'promote_artifact')

    const workUri = formatWorkArtifactUri('wrk_abc123', 'art_xyz789', 'sec-2')
    assert.equal(workUri, 'metis://work/wrk_abc123/artifact/art_xyz789#sec-2')
    assert.deepEqual(parseMetisArtifactUri(workUri), {
      kind: 'work_artifact',
      workId: 'wrk_abc123',
      artifactId: 'art_xyz789',
      anchor: 'sec-2',
    })
    assert.deepEqual(parseMetisArtifactUri('metis://work/wrk_1/artifact/art_2'), {
      kind: 'work_artifact',
      workId: 'wrk_1',
      artifactId: 'art_2',
    })

    const sessionUri = formatSessionArtifactUri('./specs\\my-plan.md', 'L12')
    assert.equal(sessionUri, 'metis://session/artifacts/specs/my-plan.md#L12')
    assert.deepEqual(parseMetisArtifactUri(sessionUri), {
      kind: 'session_artifact',
      slot: 'specs/my-plan.md',
      anchor: 'L12',
    })

    // Malformed / hostile URIs rejected safely
    assert.equal(parseMetisArtifactUri(''), null)
    assert.equal(parseMetisArtifactUri('https://example.com'), null)
    assert.equal(parseMetisArtifactUri('metis://work/bad/artifact/art_1'), null)
    assert.equal(parseMetisArtifactUri('metis://work/wrk_1/artifact/bad'), null)
    assert.equal(parseMetisArtifactUri('metis://work/wrk_1/artifact/art_1/extra'), null)
    assert.equal(parseMetisArtifactUri('metis://session/artifacts/'), null)
    assert.equal(parseMetisArtifactUri('metis://session/artifacts/../escape.md'), null)
    assert.equal(parseMetisArtifactUri('metis://session/artifacts/%2e%2e/escape.md'), null)
    assert.equal(parseMetisArtifactUri('metis://session/artifacts/.metis/plans/x.md'), null)
    assert.equal(parseMetisArtifactUri('metis://session/artifacts/bad%ZZ.md'), null)

    assert.equal(normalizeMetisLogicalSlot('digests/research.md'), 'digests/research.md')
    assert.equal(normalizeMetisLogicalSlot('/etc/passwd'), null)
    assert.equal(normalizeMetisLogicalSlot('C:\\temp\\a.md'), null)
    assert.equal(normalizeMetisLogicalSlot('.metis/plans/a.md'), null)

    // Forbidden workspace .metis path guard
    assert.equal(isForbiddenWorkspaceMetisPath('.metis'), true)
    assert.equal(isForbiddenWorkspaceMetisPath('.metis/plans/spec.md'), true)
    assert.equal(isForbiddenWorkspaceMetisPath('./.metis/plans/spec.md'), true)
    assert.equal(isForbiddenWorkspaceMetisPath('sub/.METIS/plans/spec.md'), true)
    assert.equal(isForbiddenWorkspaceMetisPath('/repo/.metis/plans/spec.md'), true)
    assert.equal(isForbiddenWorkspaceMetisPath('C:\\repo\\.metis\\plans\\spec.md'), true)
    // Safe non-.metis paths and virtual URIs must NOT be falsely flagged
    assert.equal(isForbiddenWorkspaceMetisPath('.metis-dev/desktop/state.json'), false)
    assert.equal(isForbiddenWorkspaceMetisPath('docs/metis-guide.md'), false)
    assert.equal(isForbiddenWorkspaceMetisPath('specs/plan.md'), false)
    assert.equal(isForbiddenWorkspaceMetisPath('metis://work/wrk_1/artifact/art_1'), false)
  })

  it('parses all five four-layer L2 envelopes (v1 & v2) tolerantly on read', () => {
    assert.deepEqual(WORK_ARTIFACT_L2_ENVELOPE_KINDS, [
      'spec_brief_v1',
      'spec_brief_v2',
      'delivery_brief_v1',
      'delivery_brief_v2',
      'review_brief_v1',
      'review_brief_v2',
      'research_brief_v1',
      'decision_brief_v1',
    ])

    const specV2 = parseWorkArtifactL2Envelope({
      envelopeKind: 'spec_brief_v2',
      goal: 'Zero workspace pollution via METIS_HOME virtual artifacts',
      sizingTier: 'milestone',
      affectedModules: ['packages/protocol', 'packages/work-core'],
      mermaidDiagram: 'flowchart TB\n  A --> B',
      algedonicAlerts: ['Revokes planner workspace fs.write'],
      keyDecisions: [
        { id: 'D1', topic: 'Storage', decision: 'METIS_HOME CAS', tradeoff: 'Promote explicitly', rejected: '.metis/plans' },
      ],
      invariants: ['I-1 zero .metis writes'],
      slices: [
        { id: 'S1', title: 'Protocol', archetype: 'orchestrator', paths: ['packages/protocol/src/work.ts'], intent: 'Contracts', verification: 'pnpm --filter @metis/protocol test' },
      ],
      catastropheTriggers: ['SQLite schema > 4'],
    })
    assert.ok(isSpecBriefEnvelope(specV2))
    assert.equal(specV2.envelopeKind, 'spec_brief_v2')
    assert.equal(specV2.invariants?.length, 1)
    assert.equal(specV2.slices?.[0]?.id, 'S1')
    assert.equal(specV2.keyDecisions[0]?.rejected, '.metis/plans')
    assert.equal(specV2.algedonicAlerts?.[0], 'Revokes planner workspace fs.write')

    const deliveryV2 = parseWorkArtifactL2Envelope({
      envelopeKind: 'delivery_brief_v2',
      filesChanged: 2,
      insertions: 80,
      deletions: 10,
      algedonicAlerts: ['Unverified command detected'],
      cohorts: [
        { sliceId: 'S1', title: 'Protocol', intent: 'Add envelopes', paths: ['packages/protocol/src/work.ts'], insertions: 80, deletions: 10, risk: 'medium' },
      ],
      verifications: [
        { command: 'pnpm --filter @metis/protocol test', passed: true, durationMs: 420, summary: 'passed', criterionIds: ['AC-1'], proofArtifactId: 'art_p1', unverifiedClaim: false },
      ],
      commitDraft: { subject: 'feat(protocol): add four-layer artifact envelopes', body: '中文说明' },
    })
    assert.ok(isDeliveryBriefEnvelope(deliveryV2))
    assert.equal(deliveryV2.envelopeKind, 'delivery_brief_v2')
    assert.equal(deliveryV2.cohorts[0]?.sliceId, 'S1')
    assert.equal(deliveryV2.verifications[0]?.proofArtifactId, 'art_p1')
    assert.equal(deliveryV2.commitDraft?.subject, 'feat(protocol): add four-layer artifact envelopes')
    assert.deepEqual(extractAttributedPathsFromArtifactL2(deliveryV2), ['packages/protocol/src/work.ts'])

    const reviewV2 = parseWorkArtifactL2Envelope({
      envelopeKind: 'review_brief_v2',
      verdict: 'changes_requested',
      algedonicAlerts: ['Touches permission boundaries'],
      criteriaMatrix: [
        { criterionId: 'AC-1', criterion: 'Zero .metis writes', kind: 'invariant', status: 'failed', evidence: 'Still allowed', proofLocation: 'packages/agent-server/src/roles.ts:165', artifactId: 'art_r1' },
      ],
      findings: [
        { findingId: 'F-1', severity: 'critical', title: 'Planner still writes workspace', location: 'packages/agent-server/src/roles.ts:165', violatedRef: 'AC-1', scenario: 'Calling write_file', fix: 'Remove fs.write' },
      ],
      blindspots: ['Visual contrast in light theme'],
    })
    assert.ok(isReviewBriefEnvelope(reviewV2))
    assert.equal(reviewV2.envelopeKind, 'review_brief_v2')
    assert.equal(reviewV2.criteriaMatrix[0]?.criterionId, 'AC-1')
    assert.equal(reviewV2.criteriaMatrix[0]?.proofLocation, 'packages/agent-server/src/roles.ts:165')
    assert.equal(reviewV2.findings[0]?.violatedRef, 'AC-1')

    const research = parseWorkArtifactL2Envelope({
      envelopeKind: 'research_brief_v1',
      question: 'Where do .metis/plans files originate?',
      conclusion: 'Built-in planner role rules + prompt directives',
      findings: [{ claim: 'roles.ts allows .metis/plans/**', source: 'packages/agent-server/src/roles.ts:162', confidence: 'high', impact: 'pollutes repo' }],
      blindspots: ['User custom overrides'],
    })
    assert.ok(isResearchBriefEnvelope(research))
    assert.equal(research.findings.length, 1)

    const decision = parseWorkArtifactL2Envelope({
      envelopeKind: 'decision_brief_v1',
      context: 'Need zero-entropy repo storage',
      decision: 'Store all process artifacts under METIS_HOME with metis:// URIs',
      consequences: ['Clean git worktree', 'Explicit promote_artifact to docs/'],
      alternatives: [{ option: 'Keep .metis/plans', reasonRejected: 'Pollutes user git status' }],
    })
    assert.ok(isDecisionBriefEnvelope(decision))
    assert.equal(decision.alternatives?.length, 1)
  })

  it('enforces write-side strict L2 envelope, commit subject, Mermaid extraction, and Markdown renderability rules', () => {
    // Conventional Commit subject check
    assert.equal(validateConventionalCommitSubject('feat(protocol): add virtual artifact URIs').ok, true)
    assert.equal(validateConventionalCommitSubject('feat(protocol): add virtual artifact URIs.').ok, false)
    assert.equal(validateConventionalCommitSubject('feat(protocol): 中文标题不允许').ok, false)
    assert.equal(validateConventionalCommitSubject('bogus(protocol): bad type').ok, false)
    assert.equal(validateConventionalCommitSubject(`feat(scope): ${'a'.repeat(100)}`).ok, false)

    // Unknown envelopeKind rejected strictly
    const unknownViolations = validateWorkArtifactL2EnvelopeStrict({ envelopeKind: 'spec_brief' })
    assert.equal(unknownViolations[0]?.code, 'UNKNOWN_ENVELOPE_KIND')

    // Non-atomic spec_brief_v2 missing mermaid / invariants / duplicate slice id / .metis path
    const badSpec = validateWorkArtifactL2EnvelopeStrict(
      {
        envelopeKind: 'spec_brief_v2',
        goal: 'Test',
        keyDecisions: [{ topic: 't', decision: 'd' }],
        slices: [
          { id: 'S1', title: 'A', paths: ['.metis/plans/a.md'], intent: 'bad' },
          { id: 'S1', title: 'B', paths: [], intent: 'dup' },
        ],
      },
      { artifactKind: 'spec', sizingTier: 'milestone' },
    )
    assert.ok(badSpec.some((v) => v.field === 'l2.mermaidDiagram'))
    assert.ok(badSpec.some((v) => v.code === 'FORBIDDEN_METIS_PATH'))
    assert.ok(badSpec.some((v) => v.message.includes('Duplicate slice id')))

    // Atomic spec_brief_v2 does NOT require mermaidDiagram
    const okAtomicSpec = validateWorkArtifactL2EnvelopeStrict(
      {
        envelopeKind: 'spec_brief_v2',
        goal: 'Fix typo',
        sizingTier: 'atomic',
        keyDecisions: [{ topic: 'Scope', decision: 'Single file' }],
        invariants: ['No behavior change'],
      },
      { artifactKind: 'spec', sizingTier: 'atomic' },
    )
    assert.deepEqual(okAtomicSpec, [])

    // delivery_brief_v2 commitDraft validation
    const badDelivery = validateWorkArtifactL2EnvelopeStrict(
      {
        envelopeKind: 'delivery_brief_v2',
        cohorts: [{ title: 'Core', intent: 'Update', paths: ['src/a.ts'] }],
        verifications: [{ command: 'pnpm test', passed: true, summary: 'ok' }],
        commitDraft: { subject: 'fix: 中文提交说明.' },
      },
      { artifactKind: 'proof' },
    )
    assert.ok(badDelivery.some((v) => v.code === 'INVALID_COMMIT_SUBJECT'))

    // review_brief_v2 changes_requested MUST include findings
    const emptyRejectReview = validateWorkArtifactL2EnvelopeStrict(
      {
        envelopeKind: 'review_brief_v2',
        verdict: 'changes_requested',
        criteriaMatrix: [{ criterion: 'AC-1', status: 'failed' }],
        findings: [],
      },
      { artifactKind: 'review' },
    )
    assert.ok(emptyRejectReview.some((v) => v.field === 'l2.findings'))

    // Markdown renderability checks: unclosed fence, GFM table mismatch, protocol leak
    const badMd = [
      '# Title',
      '| Col A | Col B |',
      '| --- | --- | --- |',
      '| 1 | 2 |',
      'Raw <METIS_EXECUTION_CONTEXT kind="x"> leak',
      'Safe inline `<METIS_EXECUTION_CONTEXT>` mention',
      '```ts',
      'const x = 1',
    ].join('\n')
    const mdViolations = validateMarkdownRenderability(badMd)
    assert.ok(mdViolations.some((v) => v.code === 'MALFORMED_GFM_TABLE' && v.line === 3))
    assert.ok(mdViolations.some((v) => v.code === 'INTERNAL_PROTOCOL_LEAK' && v.line === 5))
    assert.equal(
      mdViolations.some((v) => v.code === 'INTERNAL_PROTOCOL_LEAK' && v.line === 6),
      false,
      'inline code backticks must not falsely trigger INTERNAL_PROTOCOL_LEAK',
    )
    assert.ok(mdViolations.some((v) => v.code === 'UNCLOSED_CODE_FENCE' && v.line === 7))

    // Fence-length-aware Mermaid extraction ignores nested examples inside ````markdown
    const mdWithNested = [
      '````markdown',
      '```mermaid',
      'flowchart LR',
      '  NESTED --> IGNORED',
      '```',
      '````',
      '',
      '```mermaid',
      'flowchart TB',
      '  REAL --> EXTRACTED',
      '```',
    ].join('\n')
    const blocks = extractMarkdownMermaidBlocks(mdWithNested)
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0]?.fenceLine, 8)
    assert.equal(blocks[0]?.codeStartLine, 9)
    assert.equal(blocks[0]?.code, 'flowchart TB\n  REAL --> EXTRACTED')
  })
})
