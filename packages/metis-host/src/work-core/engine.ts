import { createHash, randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { FsArtifactStore } from "./artifact-store.js";
import { WorkError } from "./errors.js";
import { exportSpaceJson, exportSpaceMarkdown } from "./export.js";
import type { SpaceExportSnapshot } from "./export.js";
import { AsyncCommandExecutor, GitVcsProbe } from "./git-probe.js";
import { systemClock } from "./interfaces.js";
import type {
  ArtifactStore,
  Clock,
  ListBatchesFilter,
  ListItemsFilter,
  PutArtifactFromBufferInput,
  PutArtifactFromFileInput,
  VcsProbe,
  VerificationInput,
  Verifier,
  WorkStore,
} from "./interfaces.js";
import {
  assertHierarchyValid,
  assertNoDependencyCycle,
  assertNonEmptyText,
  assertTransitionAllowed,
  assertValidIntent,
  compareItemIds,
  computeBlockedBy,
  isLeaseActive,
  isTransitionAllowed,
  resolveChildTaskInitialState,
} from "./rules.js";
import { SqliteWorkStore } from "./sqlite-store.js";
import type { SqliteWorkStoreOptions } from "./sqlite-store.js";
import type {
  ArtifactRecord,
  BatchState,
  ChildSummary,
  DeliveryRecord,
  EstimatedSize,
  HandoffEntry,
  HandoffKind,
  ItemIntent,
  ItemKind,
  ItemPriority,
  ItemRef,
  ItemState,
  ItemView,
  NextActionHint,
  ReviewPolicy,
  SearchHit,
  SearchQuery,
  Space,
  StatusCounts,
  StatusOverview,
  VerificationResult,
  VerificationSpec,
  WorkBatch,
  WorkChangeEvent,
  WorkItem,
  WorkLease,
  WorkPlan,
  WorkPlanStep,
} from "./types.js";
import { DefaultVerifier } from "./verifier.js";
import type { DefaultVerifierOptions } from "./verifier.js";

export const GLOBAL_SPACE_ID = "global";
export const GLOBAL_SPACE_DEFAULT_NAME = "Personal";
export const DEFAULT_LEASE_TTL_MS = 30 * 60 * 1000;

const RECENT_DONE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_NEXT_ACTIONS = 5;
const ACTIVE_ITEM_STATES: readonly ItemState[] = [
  "inbox",
  "todo",
  "in_progress",
  "review",
];
const VALID_ESTIMATED_SIZES: ReadonlySet<EstimatedSize> = new Set([
  "small",
  "medium",
  "large",
]);
const VALID_HANDOFF_KINDS: ReadonlySet<HandoffKind> = new Set([
  "turn_trace",
  "handoff",
]);

export type Principal = "owner" | "agent";
export type ItemDecision = "approve" | "defer" | "drop";
export type BatchDecision = "accept" | "dismiss" | "complete";
export type DeliveryReviewDecision = "approve" | "reject";
export type SpaceExportFormat = "json" | "markdown";
export type WorkChangeListener = (event: WorkChangeEvent) => void;

export interface WorkEngineOptions {
  store: WorkStore;
  artifacts: ArtifactStore;
  vcs: VcsProbe;
  verifier: Verifier;
  clock?: Clock;
  defaultLeaseTtlMs?: number;
}

export interface OpenWorkEngineOptions {
  stateRoot: string;
  clock?: Clock;
  defaultLeaseTtlMs?: number;
  busyTimeoutMs?: number;
  defaultVerificationTimeoutSec?: number;
  vcs?: VcsProbe;
  verifier?: Verifier;
  artifacts?: ArtifactStore;
  store?: WorkStore;
}

export interface ResolveSpaceInput {
  path?: string;
  global?: boolean;
  name?: string;
}

export interface CreateItemInput {
  spaceId: string;
  kind?: ItemKind;
  parentId?: string | null;
  batchId?: string | null;
  title: string;
  why?: string;
  goal?: string;
  reviewPolicy?: ReviewPolicy;
  refs?: ItemRef[];
  tags?: string[];
  priority?: ItemPriority;
  verification?: VerificationSpec;
  dependsOn?: string[];
  relatedTo?: string[];
  createdBy?: string;
  actor?: string;
  principal?: Principal;
  approve?: boolean;
  inScope?: boolean;
}

export interface EditItemPatch {
  title?: string;
  why?: string;
  goal?: string;
  reviewPolicy?: ReviewPolicy;
  refs?: ItemRef[];
  tags?: string[];
  priority?: ItemPriority | null;
  verification?: VerificationSpec;
  dependsOn?: string[];
  relatedTo?: string[];
  batchId?: string | null;
  parentId?: string | null;
}

export interface DecideItemOptions {
  principal: Principal;
  reason?: string;
}

export interface SplitGoalTaskInput {
  title: string;
  why?: string;
  goal?: string;
  reviewPolicy?: ReviewPolicy;
  refs?: ItemRef[];
  tags?: string[];
  priority?: ItemPriority;
  verification?: VerificationSpec;
  dependsOn?: string[];
  dependsOnIndexes?: number[];
  relatedTo?: string[];
  batchId?: string | null;
  inScope?: boolean;
}

export interface SplitGoalInput {
  tasks: SplitGoalTaskInput[];
  actor: string;
  principal?: Principal;
}

export interface DeleteItemOptions {
  principal: Principal;
}

export interface DeleteItemResult {
  deleted: boolean;
  itemId: string;
  orphanArtifactSha256s: string[];
}

export interface SuggestBatchInput {
  spaceId: string;
  title: string;
  rationale: string;
  sharedApproach: string;
  itemIds?: string[];
  proposedBy: string;
}

export interface CreateBatchInput {
  spaceId: string;
  title: string;
  rationale?: string;
  sharedApproach?: string;
  itemIds?: string[];
  principal: Principal;
  createdBy?: string;
}

export interface DecideBatchOptions {
  principal: Principal;
  itemIds?: string[];
}

export interface StartItemInput {
  actor: string;
  sessionId?: string | null;
  ttlMs?: number;
  force?: boolean;
}

export interface HeartbeatInput {
  actor: string;
  sessionId?: string | null;
  ttlMs?: number;
}

export interface UpdatePlanInput {
  summary: string;
  steps: WorkPlanStep[];
  expectedScope: string[];
  estimatedSize?: EstimatedSize;
  verification?: VerificationSpec;
  updatedBy: string;
}

export interface RecordHandoffInput {
  kind: HandoffKind;
  actor: string;
  sessionId?: string | null;
  summary: string;
  decisions?: string[];
  pitfalls?: string[];
  nextStep?: string | null;
  changedPaths?: string[];
  releaseLease?: boolean;
}

export interface ReleaseItemOptions {
  actor?: string;
  force?: boolean;
}

export interface DeliverArtifactInput {
  name: string;
  filePath?: string;
  content?: Uint8Array | string;
  mimeType?: string;
}

export interface DeliverItemInput {
  actor: string;
  sessionId?: string | null;
  summary: string;
  howToExperience: string;
  artifacts?: DeliverArtifactInput[];
  verificationOverride?: VerificationSpec;
  signal?: AbortSignal;
}

export interface DeliverItemResult {
  item: WorkItem;
  delivery: DeliveryRecord;
  artifacts: ArtifactRecord[];
}

export interface ReviewDeliveryInput {
  decision: DeliveryReviewDecision;
  principal: Principal;
  note?: string;
  reviewer?: string;
}

export interface ReviewDeliveryResult {
  item: WorkItem;
  delivery: DeliveryRecord;
}

export interface ReopenItemInput {
  reason: string;
  principal: Principal;
  actor?: string;
}

export interface EngineListItemsFilter {
  spaceId?: string;
  states?: ItemState[];
  kind?: ItemKind;
  parentId?: string | null;
  batchId?: string | null;
  includeDone?: boolean;
  includeArchived?: boolean;
}

export interface ItemDetail {
  item: ItemView;
  handoffs: HandoffEntry[];
  deliveries: DeliveryRecord[];
  artifacts: ArtifactRecord[];
  children: ItemView[];
  batch: WorkBatch | null;
}

export interface ReadArtifactResult {
  record: ArtifactRecord;
  content: Uint8Array;
}

type EventEmitter = (event: Omit<WorkChangeEvent, "seq">) => WorkChangeEvent;

function makeRecordId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

function buildSpaceId(prefix: "git" | "dir", canonicalKey: string): string {
  const hash = createHash("sha256")
    .update(canonicalKey)
    .digest("hex")
    .slice(0, 12);
  return `${prefix}-${hash}`;
}

function deriveSpaceName(pathValue: string): string {
  const name = basename(pathValue).trim();
  return name.length > 0 ? name : pathValue;
}

async function canonicalizePath(targetPath: string): Promise<string> {
  try {
    return await realpath(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function assertOwnerPrincipal(principal: Principal, action: string): void {
  if (principal !== "owner") {
    throw new WorkError(
      "work/owner-required",
      `Action "${action}" requires owner principal (got "${principal}")`,
      { action, principal },
    );
  }
}

function normalizeStringList(
  values: readonly string[] | undefined,
  fieldName: string,
): string[] {
  if (values === undefined) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const raw = values[i];
    if (typeof raw !== "string") {
      throw new WorkError(
        "work/invalid-input",
        `${fieldName}[${i}] must be a string`,
        { field: `${fieldName}[${i}]` },
      );
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function normalizeOptionalReason(reason: string | undefined): string | null {
  if (reason === undefined) {
    return null;
  }
  const trimmed = reason.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validateTtlMs(ttlMs: number, fieldName: string): number {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new WorkError(
      "work/invalid-input",
      `${fieldName} must be a positive finite number (got ${String(ttlMs)})`,
      { field: fieldName, value: ttlMs },
    );
  }
  return Math.round(ttlMs);
}

function normalizeVerificationSpec(
  spec: VerificationSpec | undefined,
): VerificationSpec {
  if (spec === undefined) {
    return { kind: "none" };
  }

  switch (spec.kind) {
    case "none":
      return { kind: "none" };

    case "artifact": {
      const normalized: Extract<VerificationSpec, { kind: "artifact" }> = {
        kind: "artifact",
      };
      if (spec.requiredNames !== undefined) {
        normalized.requiredNames = normalizeStringList(
          spec.requiredNames,
          "verification.requiredNames",
        );
      }
      if (spec.minCount !== undefined) {
        if (!Number.isInteger(spec.minCount) || spec.minCount < 0) {
          throw new WorkError(
            "work/invalid-input",
            `verification.minCount must be a non-negative integer`,
            {
              field: "verification.minCount",
              value: spec.minCount,
            },
          );
        }
        normalized.minCount = spec.minCount;
      }
      return normalized;
    }

    case "command": {
      const run = assertNonEmptyText(spec.run, "verification.run");
      const normalized: Extract<VerificationSpec, { kind: "command" }> = {
        kind: "command",
        run,
      };
      if (spec.cwd !== undefined) {
        const cwd = assertNonEmptyText(spec.cwd, "verification.cwd");
        normalized.cwd = cwd;
      }
      if (spec.timeoutSec !== undefined) {
        if (!Number.isFinite(spec.timeoutSec) || spec.timeoutSec <= 0) {
          throw new WorkError(
            "work/invalid-input",
            `verification.timeoutSec must be a positive finite number`,
            {
              field: "verification.timeoutSec",
              value: spec.timeoutSec,
            },
          );
        }
        normalized.timeoutSec = spec.timeoutSec;
      }
      return normalized;
    }

    case "git": {
      const normalized: Extract<VerificationSpec, { kind: "git" }> = {
        kind: "git",
      };
      if (spec.command !== undefined) {
        normalized.command = assertNonEmptyText(
          spec.command,
          "verification.command",
        );
      }
      if (spec.timeoutSec !== undefined) {
        if (!Number.isFinite(spec.timeoutSec) || spec.timeoutSec <= 0) {
          throw new WorkError(
            "work/invalid-input",
            `verification.timeoutSec must be a positive finite number`,
            {
              field: "verification.timeoutSec",
              value: spec.timeoutSec,
            },
          );
        }
        normalized.timeoutSec = spec.timeoutSec;
      }
      if (spec.isolated !== undefined) {
        normalized.isolated = spec.isolated;
      }
      if (spec.allowDirty !== undefined) {
        normalized.allowDirty = spec.allowDirty;
      }
      return normalized;
    }

    default:
      throw new WorkError(
        "work/invalid-input",
        `Unsupported verification kind: ${String((spec as { kind?: unknown }).kind)}`,
        { field: "verification.kind" },
      );
  }
}

function normalizePlanSteps(steps: readonly WorkPlanStep[]): WorkPlanStep[] {
  return steps.map((step, index) => {
    const text = assertNonEmptyText(step.text, `plan.steps[${index}].text`);
    if (typeof step.done !== "boolean") {
      throw new WorkError(
        "work/invalid-input",
        `plan.steps[${index}].done must be a boolean`,
        { field: `plan.steps[${index}].done` },
      );
    }
    return { text, done: step.done };
  });
}

function extractCommandForError(spec: VerificationSpec): string | null {
  switch (spec.kind) {
    case "command":
      return spec.run;
    case "git":
      return spec.command ?? null;
    case "none":
    case "artifact":
      return null;
  }
}

function buildUnexpectedVerificationError(
  spec: VerificationSpec,
  startedAt: string,
  finishedAt: string,
  error: unknown,
): VerificationResult {
  const reason = error instanceof Error ? error.message || error.name : String(error);
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(finishedAt);
  const durationMs = !Number.isNaN(startMs) && !Number.isNaN(endMs)
    ? Math.max(0, endMs - startMs)
    : 0;
  return {
    status: "error",
    kind: spec.kind,
    command: extractCommandForError(spec),
    exitCode: null,
    durationMs,
    outputSummary: `Verification aborted with unexpected error: ${reason}`,
    outputSha256: null,
    gitDiffSummary: null,
    startedAt,
    finishedAt,
  };
}

export class WorkEngine {
  private readonly store: WorkStore;
  private readonly artifacts: ArtifactStore;
  private readonly vcs: VcsProbe;
  private readonly verifier: Verifier;
  private readonly clock: Clock;
  private readonly defaultLeaseTtlMs: number;
  private readonly listeners = new Set<WorkChangeListener>();
  private readonly activeVerifiers = new Map<
    string,
    { itemId: string; controller: AbortController; done: Promise<void> }
  >();
  private closing = false;
  private closed = false;

  constructor(options: WorkEngineOptions) {
    this.store = options.store;
    this.artifacts = options.artifacts;
    this.vcs = options.vcs;
    this.verifier = options.verifier;
    this.clock = options.clock ?? systemClock;
    this.defaultLeaseTtlMs = validateTtlMs(
      options.defaultLeaseTtlMs ?? DEFAULT_LEASE_TTL_MS,
      "defaultLeaseTtlMs",
    );
  }

  onChange(listener: WorkChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  listEventsAfter(
    afterSeq: number,
    spaceId?: string,
    limit?: number,
  ): WorkChangeEvent[] {
    return this.store.listEventsAfter(afterSeq, spaceId, limit);
  }

  latestEventSeq(): number {
    return this.store.latestEventSeq();
  }

  // ---------------------------------------------------------------------------
  // Spaces
  // ---------------------------------------------------------------------------

  async resolveSpace(input: ResolveSpaceInput = {}): Promise<Space> {
    const trimmedPath = input.path?.trim() ?? "";
    const customName = input.name?.trim() ?? "";

    if (input.global === true || trimmedPath.length === 0) {
      const existing = this.store.getSpace(GLOBAL_SPACE_ID);
      if (existing !== null) {
        return existing;
      }

      return this.runTx((emit) => {
        const again = this.store.getSpace(GLOBAL_SPACE_ID);
        if (again !== null) {
          return again;
        }
        const now = this.clock.nowIso();
        const created = this.store.upsertSpace({
          id: GLOBAL_SPACE_ID,
          kind: "global",
          name: customName.length > 0
            ? customName
            : GLOBAL_SPACE_DEFAULT_NAME,
          rootPath: null,
          gitCommonDir: null,
          integrationBranch: null,
          createdAt: now,
          updatedAt: now,
        });
        emit({
          spaceId: created.id,
          type: "space.created",
          at: now,
        });
        return created;
      });
    }

    const realPath = await canonicalizePath(trimmedPath);
    const gitInfo = await this.vcs.detectGitRepo(realPath);

    if (gitInfo !== null) {
      const integrationBranch = gitInfo.defaultBranch ?? gitInfo.currentBranch ?? null;
      const existing = this.store.findSpaceByGitCommonDir(
        gitInfo.gitCommonDir,
      );
      if (existing !== null) {
        if (
          existing.integrationBranch === null
          && integrationBranch !== null
        ) {
          return this.runTx((emit) => {
            const now = this.clock.nowIso();
            const updated = this.store.upsertSpace({
              ...existing,
              integrationBranch,
              updatedAt: now,
            });
            emit({
              spaceId: updated.id,
              type: "space.updated",
              at: now,
            });
            return updated;
          });
        }
        return existing;
      }

      return this.runTx((emit) => {
        const again = this.store.findSpaceByGitCommonDir(
          gitInfo.gitCommonDir,
        );
        if (again !== null) {
          return again;
        }
        const now = this.clock.nowIso();
        const created = this.store.upsertSpace({
          id: buildSpaceId("git", gitInfo.gitCommonDir),
          kind: "git",
          name: customName.length > 0
            ? customName
            : deriveSpaceName(gitInfo.rootPath),
          rootPath: gitInfo.rootPath,
          gitCommonDir: gitInfo.gitCommonDir,
          integrationBranch,
          createdAt: now,
          updatedAt: now,
        });
        emit({
          spaceId: created.id,
          type: "space.created",
          at: now,
        });
        return created;
      });
    }

    const existingDir = this.store.findSpaceByRootPath(realPath);
    if (existingDir !== null) {
      return existingDir;
    }

    return this.runTx((emit) => {
      const again = this.store.findSpaceByRootPath(realPath);
      if (again !== null) {
        return again;
      }
      const now = this.clock.nowIso();
      const created = this.store.upsertSpace({
        id: buildSpaceId("dir", realPath),
        kind: "directory",
        name: customName.length > 0
          ? customName
          : deriveSpaceName(realPath),
        rootPath: realPath,
        gitCommonDir: null,
        integrationBranch: null,
        createdAt: now,
        updatedAt: now,
      });
      emit({
        spaceId: created.id,
        type: "space.created",
        at: now,
      });
      return created;
    });
  }

  listSpaces(): Space[] {
    return this.store.listSpaces();
  }

  getSpace(id: string): Space | null {
    return this.store.getSpace(id);
  }

  // ---------------------------------------------------------------------------
  // Item lifecycle & editing
  // ---------------------------------------------------------------------------

  createItem(input: CreateItemInput): WorkItem {
    const kind: ItemKind = input.kind ?? "task";
    if (kind !== "goal" && kind !== "task") {
      throw new WorkError(
        "work/invalid-input",
        `Invalid item kind: ${String(kind)}`,
        { field: "kind", value: kind },
      );
    }

    const principal: Principal = input.principal ?? "agent";
    const createdBy = assertNonEmptyText(
      input.createdBy ?? input.actor ?? principal,
      "createdBy",
    );

    const rawIntent: ItemIntent = {
      title: input.title,
      why: input.why ?? "",
      goal: input.goal ?? "",
      reviewPolicy: input.reviewPolicy ?? "auto",
      refs: input.refs ?? [],
      tags: input.tags ?? [],
    };
    if (input.priority !== undefined) {
      rawIntent.priority = input.priority;
    }
    const intent = assertValidIntent(rawIntent);
    const verification = normalizeVerificationSpec(input.verification);
    const dependsOn = normalizeStringList(input.dependsOn, "dependsOn");
    const relatedTo = normalizeStringList(input.relatedTo, "relatedTo");
    const parentId = input.parentId ?? null;
    const batchId = input.batchId ?? null;

    return this.runTx((emit) => {
      this.requireSpace(input.spaceId);

      if (batchId !== null) {
        const batch = this.requireAssignableBatch(batchId);
        if (batch.spaceId !== input.spaceId) {
          throw new WorkError(
            "work/invalid-input",
            `Batch ${batchId} belongs to a different space (${batch.spaceId} != ${input.spaceId})`,
            {
              batchId,
              spaceId: input.spaceId,
              batchSpaceId: batch.spaceId,
            },
          );
        }
      }

      const spaceItems = this.loadSpaceItemsMap(input.spaceId);
      const id = this.store.nextItemId(input.spaceId, kind);

      assertHierarchyValid(spaceItems, id, kind, parentId, input.spaceId);
      assertNoDependencyCycle(spaceItems, id, dependsOn, input.spaceId);

      let initialState: ItemState = "inbox";
      if (input.approve === true && principal === "owner") {
        initialState = "todo";
      } else if (kind === "task" && parentId !== null) {
        const parent = spaceItems.get(parentId);
        if (parent !== undefined) {
          initialState = resolveChildTaskInitialState(
            parent,
            input.inScope === false,
          );
        }
      }

      const now = this.clock.nowIso();
      const item: WorkItem = {
        id,
        spaceId: input.spaceId,
        kind,
        parentId,
        batchId,
        state: initialState,
        intent,
        verification,
        dependsOn,
        relatedTo,
        plan: null,
        lease: null,
        stateReason: null,
        createdBy,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      };

      const saved = this.store.putItem(item);
      emit({
        spaceId: saved.spaceId,
        type: "item.created",
        itemId: saved.id,
        at: now,
      });
      return saved;
    });
  }

  editItem(id: string, patch: EditItemPatch): WorkItem {
    return this.runTx((emit) => {
      const existing = this.requireItem(id);

      const mergedIntentInput: ItemIntent = {
        title: patch.title ?? existing.intent.title,
        why: patch.why ?? existing.intent.why,
        goal: patch.goal ?? existing.intent.goal,
        reviewPolicy: patch.reviewPolicy ?? existing.intent.reviewPolicy,
        refs: patch.refs ?? existing.intent.refs,
        tags: patch.tags ?? existing.intent.tags,
      };
      if (patch.priority !== undefined) {
        if (patch.priority !== null) {
          mergedIntentInput.priority = patch.priority;
        }
      } else if (existing.intent.priority !== undefined) {
        mergedIntentInput.priority = existing.intent.priority;
      }

      const intent = assertValidIntent(mergedIntentInput);
      const verification = patch.verification !== undefined
        ? normalizeVerificationSpec(patch.verification)
        : existing.verification;
      const dependsOn = patch.dependsOn !== undefined
        ? normalizeStringList(patch.dependsOn, "dependsOn")
        : existing.dependsOn;
      const relatedTo = patch.relatedTo !== undefined
        ? normalizeStringList(patch.relatedTo, "relatedTo")
        : existing.relatedTo;
      const parentId = patch.parentId !== undefined
        ? patch.parentId
        : existing.parentId;
      const batchId = patch.batchId !== undefined ? patch.batchId : existing.batchId;

      if (batchId !== null && batchId !== existing.batchId) {
        const batch = this.requireAssignableBatch(batchId);
        if (batch.spaceId !== existing.spaceId) {
          throw new WorkError(
            "work/invalid-input",
            `Batch ${batchId} belongs to a different space (${batch.spaceId} != ${existing.spaceId})`,
            {
              itemId: id,
              batchId,
              itemSpaceId: existing.spaceId,
              batchSpaceId: batch.spaceId,
            },
          );
        }
      }

      const spaceItems = this.loadSpaceItemsMap(existing.spaceId);
      if (patch.parentId !== undefined) {
        assertHierarchyValid(
          spaceItems,
          existing.id,
          existing.kind,
          parentId,
          existing.spaceId,
        );
      }
      if (patch.dependsOn !== undefined) {
        assertNoDependencyCycle(
          spaceItems,
          existing.id,
          dependsOn,
          existing.spaceId,
        );
      }

      const now = this.clock.nowIso();
      const updated = this.store.putItem({
        ...existing,
        parentId,
        batchId,
        intent,
        verification,
        dependsOn,
        relatedTo,
        updatedAt: now,
      });

      emit({
        spaceId: updated.spaceId,
        type: "item.updated",
        itemId: updated.id,
        at: now,
      });
      return updated;
    });
  }

  decideItem(
    id: string,
    decision: ItemDecision,
    options: DecideItemOptions,
  ): WorkItem {
    assertOwnerPrincipal(options.principal, `decide:${decision}`);

    const targetState: ItemState = decision === "approve"
      ? "todo"
      : decision === "defer"
      ? "deferred"
      : "dropped";

    return this.runTx((emit) => {
      const existing = this.requireItem(id);
      assertTransitionAllowed(existing.state, targetState);

      const now = this.clock.nowIso();
      const reason = normalizeOptionalReason(options.reason);
      const releaseLease = decision === "defer" || decision === "drop";

      const updated = this.store.putItem({
        ...existing,
        state: targetState,
        lease: releaseLease ? null : existing.lease,
        stateReason: reason,
        updatedAt: now,
      });

      emit({
        spaceId: updated.spaceId,
        type: "item.decided",
        itemId: updated.id,
        at: now,
      });
      if (targetState === "dropped") {
        this.emitParentGoalReadyIfApplicable(updated, now, emit);
      }
      return updated;
    });
  }

  splitGoal(goalId: string, input: SplitGoalInput): WorkItem[] {
    if (input.tasks.length === 0) {
      throw new WorkError(
        "work/invalid-input",
        "splitGoal requires at least one task",
        { goalId },
      );
    }

    const actor = assertNonEmptyText(input.actor, "actor");

    return this.runTx((emit) => {
      const goal = this.requireItem(goalId);
      if (goal.kind !== "goal" || goal.parentId !== null) {
        throw new WorkError(
          "work/hierarchy-violation",
          `Item ${goalId} must be a top-level goal to split into child tasks`,
          { goalId, kind: goal.kind, parentId: goal.parentId },
        );
      }

      const spaceItems = this.loadSpaceItemsMap(goal.spaceId);
      const allocatedIds = input.tasks.map(() => this.store.nextItemId(goal.spaceId, "task"));
      const now = this.clock.nowIso();

      const preparedItems: WorkItem[] = [];
      for (let i = 0; i < input.tasks.length; i += 1) {
        const taskInput = input.tasks[i];
        const taskId = allocatedIds[i];
        if (taskInput === undefined || taskId === undefined) {
          continue;
        }

        const rawIntent: ItemIntent = {
          title: taskInput.title,
          why: taskInput.why ?? "",
          goal: taskInput.goal ?? "",
          reviewPolicy: taskInput.reviewPolicy ?? "auto",
          refs: taskInput.refs ?? [],
          tags: taskInput.tags ?? [],
        };
        if (taskInput.priority !== undefined) {
          rawIntent.priority = taskInput.priority;
        }
        const intent = assertValidIntent(rawIntent);
        const verification = normalizeVerificationSpec(
          taskInput.verification,
        );
        const relatedTo = normalizeStringList(
          taskInput.relatedTo,
          `tasks[${i}].relatedTo`,
        );

        const batchId = taskInput.batchId ?? null;
        if (batchId !== null) {
          const batch = this.requireBatch(batchId);
          if (batch.spaceId !== goal.spaceId) {
            throw new WorkError(
              "work/invalid-input",
              `Batch ${batchId} belongs to a different space (${batch.spaceId} != ${goal.spaceId})`,
              {
                batchId,
                spaceId: goal.spaceId,
                batchSpaceId: batch.spaceId,
              },
            );
          }
        }

        const rawDeps: string[] = [
          ...normalizeStringList(
            taskInput.dependsOn,
            `tasks[${i}].dependsOn`,
          ),
        ];
        if (taskInput.dependsOnIndexes !== undefined) {
          for (const depIndex of taskInput.dependsOnIndexes) {
            if (
              !Number.isInteger(depIndex)
              || depIndex < 0
              || depIndex >= allocatedIds.length
            ) {
              throw new WorkError(
                "work/invalid-input",
                `Invalid dependsOnIndexes entry ${String(depIndex)} in tasks[${i}]`,
                { taskIndex: i, depIndex },
              );
            }
            const siblingId = allocatedIds[depIndex];
            if (siblingId !== undefined) {
              rawDeps.push(siblingId);
            }
          }
        }
        const dependsOn = normalizeStringList(
          rawDeps,
          `tasks[${i}].dependsOn`,
        );
        const initialState = resolveChildTaskInitialState(
          goal,
          taskInput.inScope === false,
        );

        const child: WorkItem = {
          id: taskId,
          spaceId: goal.spaceId,
          kind: "task",
          parentId: goal.id,
          batchId,
          state: initialState,
          intent,
          verification,
          dependsOn,
          relatedTo,
          plan: null,
          lease: null,
          stateReason: null,
          createdBy: actor,
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        };
        preparedItems.push(child);
        spaceItems.set(child.id, child);
      }

      for (const child of preparedItems) {
        assertHierarchyValid(
          spaceItems,
          child.id,
          child.kind,
          child.parentId,
          child.spaceId,
        );
        assertNoDependencyCycle(
          spaceItems,
          child.id,
          child.dependsOn,
          child.spaceId,
        );
      }

      const savedChildren: WorkItem[] = [];
      for (const child of preparedItems) {
        const saved = this.store.putItem(child);
        savedChildren.push(saved);
        emit({
          spaceId: saved.spaceId,
          type: "item.created",
          itemId: saved.id,
          at: now,
        });
      }

      emit({
        spaceId: goal.spaceId,
        type: "goal.split",
        itemId: goal.id,
        at: now,
      });

      return savedChildren;
    });
  }

  deleteItem(id: string, options: DeleteItemOptions): DeleteItemResult {
    assertOwnerPrincipal(options.principal, "deleteItem");

    return this.runTx((emit) => {
      const existing = this.requireItem(id);
      if (existing.kind === "goal") {
        const children = this.store.listItems({
          spaceId: existing.spaceId,
          parentId: existing.id,
          includeArchived: true,
        });
        if (children.length > 0) {
          throw new WorkError(
            "work/hierarchy-violation",
            `Cannot delete goal ${id} while it still has ${children.length} child task(s): ${
              children
                .map((c) => c.id)
                .join(", ")
            }`,
            {
              itemId: id,
              childIds: children.map((c) => c.id),
            },
          );
        }
      }

      const candidateSha256s = new Set<string>();
      for (const artifact of this.store.listArtifacts({ itemId: id })) {
        candidateSha256s.add(artifact.sha256);
      }
      for (const delivery of this.store.listDeliveries(id)) {
        if (delivery.verification?.outputSha256) {
          candidateSha256s.add(delivery.verification.outputSha256);
        }
      }

      const deleted = this.store.deleteItem(id);
      const referencedAfter = this.store.listReferencedArtifactSha256s();
      const orphanArtifactSha256s = [...candidateSha256s].filter(
        (sha) => !referencedAfter.has(sha),
      );

      if (deleted) {
        emit({
          spaceId: existing.spaceId,
          type: "item.deleted",
          itemId: existing.id,
          at: this.clock.nowIso(),
        });
      }

      return {
        deleted,
        itemId: id,
        orphanArtifactSha256s,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Batches
  // ---------------------------------------------------------------------------

  suggestBatch(input: SuggestBatchInput): WorkBatch {
    const title = assertNonEmptyText(input.title, "title");
    const rationale = input.rationale.trim();
    const sharedApproach = input.sharedApproach.trim();
    const proposedBy = assertNonEmptyText(input.proposedBy, "proposedBy");
    const candidateItemIds = normalizeStringList(input.itemIds, "itemIds");

    const batch = this.runTx((emit) => {
      this.requireSpace(input.spaceId);
      for (const itemId of candidateItemIds) {
        const item = this.requireItem(itemId);
        if (item.spaceId !== input.spaceId) {
          throw new WorkError(
            "work/invalid-input",
            `Item ${itemId} belongs to a different space (${item.spaceId} != ${input.spaceId})`,
            {
              itemId,
              spaceId: input.spaceId,
              itemSpaceId: item.spaceId,
            },
          );
        }
      }

      const now = this.clock.nowIso();
      const batchRecord: WorkBatch = {
        id: this.store.nextBatchId(input.spaceId),
        spaceId: input.spaceId,
        title,
        rationale,
        sharedApproach,
        state: "suggested",
        proposedBy,
        createdAt: now,
        updatedAt: now,
      };
      if (candidateItemIds.length > 0) {
        batchRecord.suggestedItemIds = candidateItemIds;
      }
      const created = this.store.putBatch(batchRecord);

      emit({
        spaceId: created.spaceId,
        type: "batch.suggested",
        batchId: created.id,
        at: now,
      });
      return created;
    });

    return batch;
  }

  getSuggestedBatchItemIds(batchId: string): string[] {
    const batch = this.store.getBatch(batchId);
    return batch?.suggestedItemIds ? [...batch.suggestedItemIds] : [];
  }

  createBatch(input: CreateBatchInput): WorkBatch {
    assertOwnerPrincipal(input.principal, "createBatch");
    const title = assertNonEmptyText(input.title, "title");
    const rationale = input.rationale?.trim() ?? "";
    const sharedApproach = input.sharedApproach?.trim() ?? "";
    const createdBy = assertNonEmptyText(
      input.createdBy ?? input.principal,
      "createdBy",
    );
    const itemIds = normalizeStringList(input.itemIds, "itemIds");

    return this.runTx((emit) => {
      this.requireSpace(input.spaceId);
      const itemsToBind: WorkItem[] = [];
      for (const itemId of itemIds) {
        const item = this.requireItem(itemId);
        if (item.spaceId !== input.spaceId) {
          throw new WorkError(
            "work/invalid-input",
            `Item ${itemId} belongs to a different space (${item.spaceId} != ${input.spaceId})`,
            {
              itemId,
              spaceId: input.spaceId,
              itemSpaceId: item.spaceId,
            },
          );
        }
        itemsToBind.push(item);
      }

      const now = this.clock.nowIso();
      const created = this.store.putBatch({
        id: this.store.nextBatchId(input.spaceId),
        spaceId: input.spaceId,
        title,
        rationale,
        sharedApproach,
        state: "active",
        proposedBy: createdBy,
        createdAt: now,
        updatedAt: now,
      });

      for (const item of itemsToBind) {
        this.store.putItem({
          ...item,
          batchId: created.id,
          updatedAt: now,
        });
        emit({
          spaceId: created.spaceId,
          type: "item.updated",
          itemId: item.id,
          batchId: created.id,
          at: now,
        });
      }

      emit({
        spaceId: created.spaceId,
        type: "batch.created",
        batchId: created.id,
        at: now,
      });
      return created;
    });
  }

  decideBatch(
    batchId: string,
    decision: BatchDecision,
    options: DecideBatchOptions,
  ): WorkBatch {
    assertOwnerPrincipal(options.principal, `decideBatch:${decision}`);

    const updated = this.runTx((emit) => {
      const existing = this.requireBatch(batchId);
      let nextState: BatchState;

      if (decision === "accept") {
        if (existing.state !== "suggested") {
          throw new WorkError(
            "work/invalid-transition",
            `Cannot accept batch ${batchId} in state "${existing.state}"`,
            { batchId, from: existing.state, decision },
          );
        }
        nextState = "active";
      } else if (decision === "dismiss") {
        if (
          existing.state !== "suggested"
          && existing.state !== "active"
        ) {
          throw new WorkError(
            "work/invalid-transition",
            `Cannot dismiss batch ${batchId} in state "${existing.state}"`,
            { batchId, from: existing.state, decision },
          );
        }
        nextState = "dismissed";
      } else {
        if (existing.state !== "active") {
          throw new WorkError(
            "work/invalid-transition",
            `Cannot complete batch ${batchId} in state "${existing.state}"`,
            { batchId, from: existing.state, decision },
          );
        }
        nextState = "completed";
      }

      const now = this.clock.nowIso();

      if (decision === "accept") {
        const rawIds = options.itemIds ?? existing.suggestedItemIds ?? [];
        const bindIds = normalizeStringList(rawIds, "itemIds");
        for (const itemId of bindIds) {
          const item = this.requireItem(itemId);
          if (item.spaceId !== existing.spaceId) {
            throw new WorkError(
              "work/invalid-input",
              `Item ${itemId} belongs to a different space (${item.spaceId} != ${existing.spaceId})`,
              {
                batchId,
                itemId,
                batchSpaceId: existing.spaceId,
                itemSpaceId: item.spaceId,
              },
            );
          }
          this.store.putItem({
            ...item,
            batchId: existing.id,
            updatedAt: now,
          });
          emit({
            spaceId: existing.spaceId,
            type: "item.updated",
            itemId: item.id,
            batchId: existing.id,
            at: now,
          });
        }
      } else if (decision === "dismiss" && existing.state === "active") {
        const boundItems = this.store.listItems({
          spaceId: existing.spaceId,
          batchId: existing.id,
          includeArchived: true,
        });
        for (const item of boundItems) {
          this.store.putItem({
            ...item,
            batchId: null,
            updatedAt: now,
          });
          emit({
            spaceId: existing.spaceId,
            type: "item.updated",
            itemId: item.id,
            at: now,
          });
        }
      }

      const {
        suggestedItemIds: _clearedSuggestedIds,
        ...batchWithoutSuggested
      } = existing;
      const saved = this.store.putBatch({
        ...batchWithoutSuggested,
        state: nextState,
        updatedAt: now,
      });

      emit({
        spaceId: saved.spaceId,
        type: "batch.decided",
        batchId: saved.id,
        at: now,
      });
      return saved;
    });

    return updated;
  }

  assignBatch(
    itemIds: readonly string[],
    batchId: string | null,
  ): WorkItem[] {
    const normalizedIds = normalizeStringList(itemIds, "itemIds");
    if (normalizedIds.length === 0) {
      return [];
    }

    return this.runTx((emit) => {
      const targetBatch = batchId !== null ? this.requireAssignableBatch(batchId) : null;
      const now = this.clock.nowIso();
      const updatedItems: WorkItem[] = [];

      for (const itemId of normalizedIds) {
        const item = this.requireItem(itemId);
        if (
          targetBatch !== null
          && item.spaceId !== targetBatch.spaceId
        ) {
          throw new WorkError(
            "work/invalid-input",
            `Item ${itemId} belongs to a different space (${item.spaceId} != ${targetBatch.spaceId})`,
            {
              itemId,
              batchId: targetBatch.id,
              itemSpaceId: item.spaceId,
              batchSpaceId: targetBatch.spaceId,
            },
          );
        }

        const saved = this.store.putItem({
          ...item,
          batchId,
          updatedAt: now,
        });
        updatedItems.push(saved);

        const event: Omit<WorkChangeEvent, "seq"> = {
          spaceId: saved.spaceId,
          type: "item.updated",
          itemId: saved.id,
          at: now,
        };
        if (batchId !== null) {
          event.batchId = batchId;
        }
        emit(event);
      }

      return updatedItems;
    });
  }

  listBatches(spaceId?: string, states?: BatchState[]): WorkBatch[] {
    const filter: ListBatchesFilter = {};
    if (spaceId !== undefined) {
      filter.spaceId = spaceId;
    }
    if (states !== undefined) {
      filter.states = states;
    }
    return this.store.listBatches(filter);
  }

  getBatch(batchId: string): WorkBatch | null {
    return this.store.getBatch(batchId);
  }

  // ---------------------------------------------------------------------------
  // Execution: start / heartbeat / plan / handoff / release
  // ---------------------------------------------------------------------------

  startItem(id: string, input: StartItemInput): WorkItem {
    const actor = assertNonEmptyText(input.actor, "actor");
    const ttlMs = validateTtlMs(
      input.ttlMs ?? this.defaultLeaseTtlMs,
      "ttlMs",
    );

    return this.runTx((emit) => {
      const item = this.requireItem(id);
      if (item.state !== "todo" && item.state !== "in_progress") {
        throw new WorkError(
          "work/invalid-transition",
          `Cannot start item ${id} from state "${item.state}" (expected "todo" or "in_progress")`,
          { itemId: id, state: item.state },
        );
      }

      const spaceItems = this.loadSpaceItemsMap(item.spaceId);
      const blockedBy = computeBlockedBy(spaceItems, item);
      if (blockedBy.length > 0) {
        throw new WorkError(
          "work/blocked",
          `Item ${id} is blocked by unfinished dependencies: ${blockedBy.join(", ")}`,
          { itemId: id, blockedBy },
        );
      }

      const nowDate = this.clock.now();
      const nowIso = nowDate.toISOString();
      const leaseActive = isLeaseActive(item.lease, nowIso);
      if (
        leaseActive
        && item.lease !== null
        && item.lease.actor !== actor
        && input.force !== true
      ) {
        throw new WorkError(
          "work/leased",
          `Item ${id} is currently leased by "${item.lease.actor}" until ${item.lease.expiresAt}`,
          { itemId: id, lease: item.lease },
        );
      }

      const existingLease = item.lease;
      const sameActorActive = leaseActive
        && existingLease !== null
        && existingLease.actor === actor;
      const lease: WorkLease = {
        actor,
        sessionId: input.sessionId !== undefined
          ? input.sessionId
          : sameActorActive
          ? existingLease.sessionId
          : null,
        acquiredAt: sameActorActive ? existingLease.acquiredAt : nowIso,
        heartbeatAt: nowIso,
        expiresAt: new Date(nowDate.getTime() + ttlMs).toISOString(),
      };

      const saved = this.store.putItem({
        ...item,
        state: "in_progress",
        lease,
        updatedAt: nowIso,
      });

      emit({
        spaceId: saved.spaceId,
        type: "item.started",
        itemId: saved.id,
        at: nowIso,
      });
      return saved;
    });
  }

  heartbeat(id: string, input: HeartbeatInput): WorkItem {
    const actor = assertNonEmptyText(input.actor, "actor");
    const ttlMs = validateTtlMs(
      input.ttlMs ?? this.defaultLeaseTtlMs,
      "ttlMs",
    );

    return this.runTx((emit) => {
      const item = this.requireItem(id);
      if (item.state !== "in_progress" || item.lease === null) {
        throw new WorkError(
          "work/not-leased",
          `Item ${id} does not hold an active lease`,
          { itemId: id, state: item.state },
        );
      }

      const nowDate = this.clock.now();
      const nowIso = nowDate.toISOString();
      if (item.lease.actor !== actor) {
        if (isLeaseActive(item.lease, nowIso)) {
          throw new WorkError(
            "work/leased",
            `Item ${id} is leased by "${item.lease.actor}", not "${actor}"`,
            { itemId: id, lease: item.lease },
          );
        }
        throw new WorkError(
          "work/not-leased",
          `Item ${id} lease for "${item.lease.actor}" has expired`,
          { itemId: id, lease: item.lease },
        );
      }

      const lease: WorkLease = {
        actor,
        sessionId: input.sessionId !== undefined
          ? input.sessionId
          : item.lease.sessionId,
        acquiredAt: item.lease.acquiredAt,
        heartbeatAt: nowIso,
        expiresAt: new Date(nowDate.getTime() + ttlMs).toISOString(),
      };

      const saved = this.store.putItem({
        ...item,
        lease,
        updatedAt: nowIso,
      });

      emit({
        spaceId: saved.spaceId,
        type: "item.heartbeat",
        itemId: saved.id,
        at: nowIso,
      });
      return saved;
    });
  }

  updatePlan(id: string, input: UpdatePlanInput): WorkItem {
    const summary = assertNonEmptyText(input.summary, "plan.summary");
    const updatedBy = assertNonEmptyText(input.updatedBy, "plan.updatedBy");
    const steps = normalizePlanSteps(input.steps);
    const expectedScope = normalizeStringList(
      input.expectedScope,
      "plan.expectedScope",
    );

    if (
      input.estimatedSize !== undefined
      && !VALID_ESTIMATED_SIZES.has(input.estimatedSize)
    ) {
      throw new WorkError(
        "work/invalid-input",
        `Invalid estimatedSize: ${String(input.estimatedSize)}`,
        { field: "plan.estimatedSize", value: input.estimatedSize },
      );
    }

    const planVerification = input.verification !== undefined
      ? normalizeVerificationSpec(input.verification)
      : undefined;

    return this.runTx((emit) => {
      const item = this.requireItem(id);
      const now = this.clock.nowIso();

      const plan: WorkPlan = {
        summary,
        steps,
        expectedScope,
        updatedAt: now,
        updatedBy,
      };
      if (input.estimatedSize !== undefined) {
        plan.estimatedSize = input.estimatedSize;
      }
      if (planVerification !== undefined) {
        plan.verification = planVerification;
      }

      const saved = this.store.putItem({
        ...item,
        plan,
        verification: planVerification ?? item.verification,
        updatedAt: now,
      });

      emit({
        spaceId: saved.spaceId,
        type: "item.plan_updated",
        itemId: saved.id,
        at: now,
      });
      return saved;
    });
  }

  recordHandoff(id: string, input: RecordHandoffInput): HandoffEntry {
    if (!VALID_HANDOFF_KINDS.has(input.kind)) {
      throw new WorkError(
        "work/invalid-input",
        `Invalid handoff kind: ${String(input.kind)}`,
        { field: "kind", value: input.kind },
      );
    }

    const actor = assertNonEmptyText(input.actor, "actor");
    const summary = assertNonEmptyText(input.summary, "summary");
    const decisions = normalizeStringList(input.decisions, "decisions");
    const pitfalls = normalizeStringList(input.pitfalls, "pitfalls");
    const changedPaths = normalizeStringList(
      input.changedPaths,
      "changedPaths",
    );
    const nextStep = input.nextStep !== undefined && input.nextStep !== null
      ? input.nextStep.trim() || null
      : null;

    return this.runTx((emit) => {
      const item = this.requireItem(id);
      const nowDate = this.clock.now();
      const nowIso = nowDate.toISOString();

      const entry: HandoffEntry = {
        id: makeRecordId("ho"),
        itemId: item.id,
        kind: input.kind,
        actor,
        sessionId: input.sessionId ?? null,
        summary,
        decisions,
        pitfalls,
        nextStep,
        changedPaths,
        createdAt: nowIso,
      };
      const savedEntry = this.store.appendHandoff(entry);

      let nextState = item.state;
      let nextLease = item.lease;

      if (input.releaseLease === true) {
        nextLease = null;
        if (nextState === "in_progress") {
          nextState = "todo";
        }
      } else if (
        nextState === "in_progress"
        && nextLease !== null
        && nextLease.actor === actor
      ) {
        nextLease = {
          ...nextLease,
          sessionId: input.sessionId !== undefined
            ? input.sessionId
            : nextLease.sessionId,
          heartbeatAt: nowIso,
          expiresAt: new Date(
            nowDate.getTime() + this.defaultLeaseTtlMs,
          ).toISOString(),
        };
      }

      this.store.putItem({
        ...item,
        state: nextState,
        lease: nextLease,
        updatedAt: nowIso,
      });

      emit({
        spaceId: item.spaceId,
        type: "item.handoff",
        itemId: item.id,
        at: nowIso,
      });
      return savedEntry;
    });
  }

  releaseItem(id: string, options: ReleaseItemOptions = {}): WorkItem {
    return this.runTx((emit) => {
      const item = this.requireItem(id);
      const nowIso = this.clock.nowIso();

      if (
        item.lease !== null
        && isLeaseActive(item.lease, nowIso)
        && options.force !== true
        && options.actor !== undefined
        && item.lease.actor !== options.actor
      ) {
        throw new WorkError(
          "work/leased",
          `Item ${id} is leased by "${item.lease.actor}", not "${options.actor}"`,
          { itemId: id, lease: item.lease },
        );
      }

      const nextState: ItemState = item.state === "in_progress" ? "todo" : item.state;
      const saved = this.store.putItem({
        ...item,
        state: nextState,
        lease: null,
        updatedAt: nowIso,
      });

      emit({
        spaceId: saved.spaceId,
        type: "item.released",
        itemId: saved.id,
        at: nowIso,
      });
      return saved;
    });
  }

  // ---------------------------------------------------------------------------
  // Delivery, async verification, review & reopen
  // ---------------------------------------------------------------------------

  async deliverItem(
    id: string,
    input: DeliverItemInput,
  ): Promise<DeliverItemResult> {
    if (this.closing || this.closed) {
      throw new WorkError(
        "work/invalid-transition",
        "WorkEngine is shutting down and cannot accept new deliveries",
        { itemId: id, closing: this.closing, closed: this.closed },
      );
    }
    const actor = assertNonEmptyText(input.actor, "actor");
    const summary = assertNonEmptyText(input.summary, "summary");
    if (typeof input.howToExperience !== "string") {
      throw new WorkError(
        "work/invalid-input",
        "howToExperience must be a string",
        { field: "howToExperience" },
      );
    }
    const howToExperience = input.howToExperience.trim();
    const overrideSpec = input.verificationOverride !== undefined
      ? normalizeVerificationSpec(input.verificationOverride)
      : undefined;

    const artifactInputs = input.artifacts ?? [];
    for (let i = 0; i < artifactInputs.length; i += 1) {
      const art = artifactInputs[i];
      if (art === undefined) {
        continue;
      }
      assertNonEmptyText(art.name, `artifacts[${i}].name`);
      const hasFile = art.filePath !== undefined && art.filePath.trim().length > 0;
      const hasContent = art.content !== undefined;
      if (!hasFile && !hasContent) {
        throw new WorkError(
          "work/invalid-input",
          `artifacts[${i}] must specify either filePath or content`,
          { field: `artifacts[${i}]` },
        );
      }
      if (hasFile && hasContent) {
        throw new WorkError(
          "work/invalid-input",
          `artifacts[${i}] must not specify both filePath and content`,
          { field: `artifacts[${i}]` },
        );
      }
    }

    const preflightItem = this.requireItem(id);
    const space = this.requireSpace(preflightItem.spaceId);
    this.assertDeliverable(preflightItem, actor, this.clock.nowIso());

    const deliveryId = makeRecordId("dlv");
    const persistedArtifacts: ArtifactRecord[] = [];
    const encoder = new TextEncoder();

    for (const art of artifactInputs) {
      const artifactCreatedAt = this.clock.nowIso();
      const name = art.name.trim();
      const artifactId = makeRecordId("art");

      if (art.filePath !== undefined && art.filePath.trim().length > 0) {
        const putInput: PutArtifactFromFileInput = {
          id: artifactId,
          itemId: id,
          deliveryId,
          name,
          sourcePath: art.filePath.trim(),
          createdAt: artifactCreatedAt,
        };
        if (art.mimeType !== undefined) {
          putInput.mimeType = art.mimeType;
        }
        persistedArtifacts.push(
          await this.artifacts.putFromFile(putInput),
        );
      } else {
        const rawContent = art.content ?? new Uint8Array();
        const bytes = typeof rawContent === "string"
          ? encoder.encode(rawContent)
          : rawContent;
        const putInput: PutArtifactFromBufferInput = {
          id: artifactId,
          itemId: id,
          deliveryId,
          name,
          content: bytes,
          createdAt: artifactCreatedAt,
        };
        if (art.mimeType !== undefined) {
          putInput.mimeType = art.mimeType;
        }
        persistedArtifacts.push(
          await this.artifacts.putFromBuffer(putInput),
        );
      }
    }

    const started = this.runTx((emit) => {
      if (this.closing || this.closed) {
        throw new WorkError(
          "work/invalid-transition",
          "WorkEngine is shutting down and cannot accept new deliveries",
          { itemId: id, closing: this.closing, closed: this.closed },
        );
      }
      const current = this.requireItem(id);
      const nowDate = this.clock.now();
      const nowIso = nowDate.toISOString();
      this.assertDeliverable(current, actor, nowIso);

      const previousDeliveries = this.store.listDeliveries(id);
      const maxAttempt = previousDeliveries.reduce(
        (max, rec) => Math.max(max, rec.attempt),
        0,
      );
      const attempt = maxAttempt + 1;
      const effectiveSpec = overrideSpec ?? current.verification;

      const deliveryRecord: DeliveryRecord = {
        id: deliveryId,
        itemId: id,
        attempt,
        actor,
        sessionId: input.sessionId !== undefined
          ? input.sessionId
          : (current.lease?.sessionId ?? null),
        summary,
        howToExperience,
        artifactIds: persistedArtifacts.map((record) => record.id),
        verification: null,
        status: "verifying",
        reviewNote: null,
        reviewedBy: null,
        createdAt: nowIso,
        finalizedAt: null,
      };
      const savedDelivery = this.store.createDelivery(deliveryRecord);

      for (const record of persistedArtifacts) {
        this.store.recordArtifact(record);
      }

      const refreshedLease = current.lease !== null && current.lease.actor === actor
        ? {
          ...current.lease,
          heartbeatAt: nowIso,
          expiresAt: new Date(
            nowDate.getTime() + this.defaultLeaseTtlMs,
          ).toISOString(),
        }
        : current.lease;

      const updatedItem = this.store.putItem({
        ...current,
        lease: refreshedLease,
        updatedAt: nowIso,
      });

      emit({
        spaceId: updatedItem.spaceId,
        type: "delivery.started",
        itemId: updatedItem.id,
        at: nowIso,
      });

      return {
        item: updatedItem,
        delivery: savedDelivery,
        effectiveSpec,
      };
    });

    // Run verification asynchronously outside any SQLite transaction.
    // A try/finally guard guarantees the delivery never remains stuck in "verifying".
    const verifyStartedAt = this.clock.nowIso();
    let verificationResult: VerificationResult | null = null;
    let verificationError: unknown = null;
    let finalizedResult: DeliverItemResult | null = null;

    const controller = new AbortController();
    let unlinkSignal: (() => void) | undefined;
    if (input.signal !== undefined) {
      if (input.signal.aborted) {
        controller.abort(input.signal.reason);
      } else {
        const callerSignal = input.signal;
        const onAbort = (): void => {
          controller.abort(callerSignal.reason);
        };
        callerSignal.addEventListener("abort", onAbort, { once: true });
        unlinkSignal = () => {
          callerSignal.removeEventListener("abort", onAbort);
        };
      }
    }

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.activeVerifiers.set(started.delivery.id, {
      itemId: started.item.id,
      controller,
      done,
    });

    try {
      try {
        const verifyInput: VerificationInput = {
          item: started.item,
          space,
          spec: started.effectiveSpec,
          artifacts: persistedArtifacts,
          deliveryId: started.delivery.id,
          signal: controller.signal,
        };
        verificationResult = await this.verifier.verify(verifyInput);
      } catch (error: unknown) {
        verificationError = error;
      } finally {
        const finalVerification = verificationResult
          ?? buildUnexpectedVerificationError(
            started.effectiveSpec,
            verifyStartedAt,
            this.clock.nowIso(),
            verificationError
              ?? new Error("Verification did not return a result"),
          );

        finalizedResult = this.finalizeDelivery(
          started.item,
          started.delivery.id,
          finalVerification,
          persistedArtifacts,
        );
      }
    } finally {
      unlinkSignal?.();
      this.activeVerifiers.delete(started.delivery.id);
      resolveDone();
    }

    return finalizedResult;
  }

  reviewDelivery(
    itemId: string,
    input: ReviewDeliveryInput,
  ): ReviewDeliveryResult {
    assertOwnerPrincipal(
      input.principal,
      `reviewDelivery:${input.decision}`,
    );

    return this.runTx((emit) => {
      const item = this.requireItem(itemId);
      if (item.state !== "review") {
        throw new WorkError(
          "work/invalid-transition",
          `Item ${itemId} is in state "${item.state}", not "review"`,
          { itemId, state: item.state },
        );
      }

      const delivery = this.store.getLatestDelivery(itemId);
      if (delivery === null) {
        throw new WorkError(
          "work/not-found",
          `No delivery found for item ${itemId}`,
          { itemId },
        );
      }

      const now = this.clock.nowIso();
      const reviewNote = normalizeOptionalReason(input.note);
      const reviewedBy = input.reviewer?.trim() || "owner";

      if (input.decision === "approve") {
        assertTransitionAllowed(item.state, "done");
        this.assertNoIncompleteChildren(item, "approve");
        const updatedDelivery = this.store.updateDelivery({
          ...delivery,
          status: "accepted",
          reviewNote,
          reviewedBy,
          finalizedAt: now,
        });
        const updatedItem = this.store.putItem({
          ...item,
          state: "done",
          lease: null,
          stateReason: null,
          completedAt: now,
          updatedAt: now,
        });

        emit({
          spaceId: updatedItem.spaceId,
          type: "delivery.approved",
          itemId: updatedItem.id,
          at: now,
        });
        this.emitParentGoalReadyIfApplicable(updatedItem, now, emit);

        return { item: updatedItem, delivery: updatedDelivery };
      }

      assertTransitionAllowed(item.state, "todo");
      const updatedDelivery = this.store.updateDelivery({
        ...delivery,
        status: "rejected",
        reviewNote,
        reviewedBy,
        finalizedAt: now,
      });
      const updatedItem = this.store.putItem({
        ...item,
        state: "todo",
        lease: null,
        stateReason: reviewNote,
        updatedAt: now,
      });

      emit({
        spaceId: updatedItem.spaceId,
        type: "delivery.rejected",
        itemId: updatedItem.id,
        at: now,
      });
      return { item: updatedItem, delivery: updatedDelivery };
    });
  }

  reopenItem(id: string, input: ReopenItemInput): WorkItem {
    assertOwnerPrincipal(input.principal, "reopenItem");
    const reason = assertNonEmptyText(input.reason, "reason");

    return this.runTx((emit) => {
      const item = this.requireItem(id);
      if (
        item.state !== "done"
        && item.state !== "deferred"
        && item.state !== "dropped"
      ) {
        throw new WorkError(
          "work/invalid-transition",
          `Only done, deferred, or dropped items can be reopened (got "${item.state}")`,
          { itemId: id, state: item.state },
        );
      }
      assertTransitionAllowed(item.state, "todo");

      const now = this.clock.nowIso();
      const updated = this.store.putItem({
        ...item,
        state: "todo",
        lease: null,
        stateReason: reason,
        completedAt: null,
        updatedAt: now,
      });

      emit({
        spaceId: updated.spaceId,
        type: "item.reopened",
        itemId: updated.id,
        at: now,
      });
      return updated;
    });
  }

  // ---------------------------------------------------------------------------
  // Views, queries, search, export & artifacts
  // ---------------------------------------------------------------------------

  getItem(id: string): WorkItem | null {
    return this.store.getItem(id);
  }

  getItemView(id: string): ItemView {
    const item = this.requireItem(id);
    const spaceItems = this.loadSpaceItemsMap(item.spaceId);
    return this.buildItemView(item, spaceItems);
  }

  getItemDetail(id: string): ItemDetail {
    const item = this.requireItem(id);
    const spaceItems = this.loadSpaceItemsMap(item.spaceId);
    const view = this.buildItemView(item, spaceItems);
    const handoffs = this.store.listHandoffs(item.id);
    const deliveries = this.store.listDeliveries(item.id);
    const artifacts = this.store.listArtifacts({ itemId: item.id });

    const children: ItemView[] = [];
    if (item.kind === "goal") {
      const childItems = [...spaceItems.values()]
        .filter((candidate) => candidate.parentId === item.id)
        .sort((a, b) => compareItemIds(a.id, b.id));
      for (const child of childItems) {
        children.push(this.buildItemView(child, spaceItems));
      }
    }

    const batch = item.batchId !== null ? this.store.getBatch(item.batchId) : null;

    return {
      item: view,
      handoffs,
      deliveries,
      artifacts,
      children,
      batch,
    };
  }

  listItems(filter: EngineListItemsFilter = {}): ItemView[] {
    const storeFilter: ListItemsFilter = {};
    if (filter.spaceId !== undefined) {
      storeFilter.spaceId = filter.spaceId;
    }
    if (filter.kind !== undefined) {
      storeFilter.kind = filter.kind;
    }
    if (filter.parentId !== undefined) {
      storeFilter.parentId = filter.parentId;
    }
    if (filter.batchId !== undefined) {
      storeFilter.batchId = filter.batchId;
    }

    if (filter.states !== undefined) {
      storeFilter.states = filter.states;
    } else {
      const states: ItemState[] = [...ACTIVE_ITEM_STATES];
      if (filter.includeDone === true) {
        states.push("done");
      }
      if (filter.includeArchived === true) {
        states.push("deferred", "dropped");
      }
      storeFilter.states = states;
    }

    const items = this.store.listItems(storeFilter);
    items.sort((a, b) => compareItemIds(a.id, b.id));

    const spaceItemsCache = new Map<string, Map<string, WorkItem>>();
    return items.map((item) => {
      let spaceItems = spaceItemsCache.get(item.spaceId);
      if (spaceItems === undefined) {
        spaceItems = this.loadSpaceItemsMap(item.spaceId);
        spaceItemsCache.set(item.spaceId, spaceItems);
      }
      return this.buildItemView(item, spaceItems);
    });
  }

  listRecentDone(spaceId?: string, limit = 10): ItemView[] {
    if (!Number.isInteger(limit) || limit <= 0) {
      return [];
    }

    const storeFilter: ListItemsFilter = { states: ["done"] };
    if (spaceId !== undefined) {
      storeFilter.spaceId = spaceId;
    }
    const doneItems = this.store.listItems(storeFilter);
    doneItems.sort((a, b) => {
      const timeA = a.completedAt ?? a.updatedAt;
      const timeB = b.completedAt ?? b.updatedAt;
      if (timeA !== timeB) {
        return timeA > timeB ? -1 : 1;
      }
      return compareItemIds(b.id, a.id);
    });

    const sliced = doneItems.slice(0, limit);
    const spaceItemsCache = new Map<string, Map<string, WorkItem>>();
    return sliced.map((item) => {
      let spaceItems = spaceItemsCache.get(item.spaceId);
      if (spaceItems === undefined) {
        spaceItems = this.loadSpaceItemsMap(item.spaceId);
        spaceItemsCache.set(item.spaceId, spaceItems);
      }
      return this.buildItemView(item, spaceItems);
    });
  }

  statusOverview(spaceId: string): StatusOverview {
    const space = this.requireSpace(spaceId);
    const allItems = this.store.listItems({
      spaceId,
      includeArchived: true,
    });
    allItems.sort((a, b) => compareItemIds(a.id, b.id));

    const spaceItems = new Map<string, WorkItem>();
    for (const item of allItems) {
      spaceItems.set(item.id, item);
    }

    const needsReview: ItemView[] = [];
    const inbox: ItemView[] = [];
    const inProgress: ItemView[] = [];
    const readyTodo: ItemView[] = [];
    const blockedTodo: ItemView[] = [];
    const doneItems: WorkItem[] = [];
    let deferredCount = 0;
    let droppedCount = 0;
    const completableGoals: ItemView[] = [];

    const nowDate = this.clock.now();
    const nowIso = nowDate.toISOString();
    const recentCutoffMs = nowDate.getTime() - RECENT_DONE_WINDOW_MS;
    let recentDoneCount = 0;

    for (const item of allItems) {
      switch (item.state) {
        case "review": {
          const view = this.buildItemView(item, spaceItems);
          needsReview.push(view);
          if (this.isGoalReadyToComplete(view)) {
            completableGoals.push(view);
          }
          break;
        }
        case "inbox":
          inbox.push(this.buildItemView(item, spaceItems));
          break;
        case "in_progress": {
          const view = this.buildItemView(item, spaceItems);
          inProgress.push(view);
          if (this.isGoalReadyToComplete(view)) {
            completableGoals.push(view);
          }
          break;
        }
        case "todo": {
          const view = this.buildItemView(item, spaceItems);
          if (view.blocked) {
            blockedTodo.push(view);
          } else {
            readyTodo.push(view);
          }
          if (this.isGoalReadyToComplete(view)) {
            completableGoals.push(view);
          }
          break;
        }
        case "done": {
          doneItems.push(item);
          const completedMs = Date.parse(
            item.completedAt ?? item.updatedAt,
          );
          if (
            !Number.isNaN(completedMs)
            && completedMs >= recentCutoffMs
          ) {
            recentDoneCount += 1;
          }
          break;
        }
        case "deferred":
          deferredCount += 1;
          break;
        case "dropped":
          droppedCount += 1;
          break;
      }
    }

    const suggestedBatches = this.store.listBatches({
      spaceId,
      states: ["suggested"],
    });

    const counts: StatusCounts = {
      inbox: inbox.length,
      todo: readyTodo.length + blockedTodo.length,
      readyTodo: readyTodo.length,
      blockedTodo: blockedTodo.length,
      inProgress: inProgress.length,
      review: needsReview.length,
      done: doneItems.length,
      deferred: deferredCount,
      dropped: droppedCount,
    };

    const nextActions = this.buildNextActions({
      needsReview,
      suggestedBatches,
      completableGoals,
      inbox,
      inProgress,
      readyTodo,
      blockedTodo,
      nowIso,
    });

    return {
      space,
      counts,
      needsReview,
      inbox,
      inProgress,
      readyTodo,
      blockedTodo,
      recentDoneCount,
      suggestedBatches,
      nextActions,
    };
  }

  search(query: SearchQuery): SearchHit[] {
    return this.store.search(query);
  }

  exportSpace(spaceId: string, format: SpaceExportFormat): string {
    const space = this.requireSpace(spaceId);
    const batches = this.store.listBatches({ spaceId });
    const items = this.store.listItems({ spaceId, includeArchived: true });

    const handoffs: HandoffEntry[] = [];
    const deliveries: DeliveryRecord[] = [];
    const artifacts: ArtifactRecord[] = [];

    for (const item of items) {
      handoffs.push(...this.store.listHandoffs(item.id));
      deliveries.push(...this.store.listDeliveries(item.id));
      artifacts.push(...this.store.listArtifacts({ itemId: item.id }));
    }

    const snapshot: SpaceExportSnapshot = {
      exportedAt: this.clock.nowIso(),
      space,
      batches,
      items,
      handoffs,
      deliveries,
      artifacts,
    };

    if (format === "json") {
      return exportSpaceJson(snapshot);
    }
    if (format === "markdown") {
      return exportSpaceMarkdown(snapshot);
    }
    throw new WorkError(
      "work/invalid-input",
      `Unsupported export format: ${String(format)}`,
      { format },
    );
  }

  getArtifact(artifactId: string): ArtifactRecord | null {
    return this.store.getArtifact(artifactId);
  }

  async readArtifact(artifactId: string): Promise<ReadArtifactResult> {
    const record = this.store.getArtifact(artifactId);
    if (record === null) {
      throw new WorkError(
        "work/artifact-not-found",
        `Artifact ${artifactId} not found`,
        { artifactId },
      );
    }
    const content = await this.artifacts.readContent(record.sha256);
    return { record, content };
  }

  async exportArtifact(
    artifactId: string,
    destPath: string,
  ): Promise<ArtifactRecord> {
    const targetPath = assertNonEmptyText(destPath, "destPath");
    const record = this.store.getArtifact(artifactId);
    if (record === null) {
      throw new WorkError(
        "work/artifact-not-found",
        `Artifact ${artifactId} not found`,
        { artifactId },
      );
    }
    await this.artifacts.exportToFile(record.sha256, targetPath);
    return record;
  }

  async gcArtifacts(): Promise<number> {
    const referenced = this.store.listReferencedArtifactSha256s();
    return await this.artifacts.deleteUnreferenced(referenced);
  }

  listActiveVerifications(): readonly {
    deliveryId: string;
    itemId: string;
  }[] {
    const active: { deliveryId: string; itemId: string }[] = [];
    for (const [deliveryId, entry] of this.activeVerifiers) {
      active.push({ deliveryId, itemId: entry.itemId });
    }
    return active;
  }

  recoverStaleVerifyingDeliveries(): number {
    if (this.closed) return 0;
    return this.runTx((emit) => {
      const stale = this.store.listDeliveriesByStatus("verifying");
      if (stale.length === 0) return 0;
      const nowIso = this.clock.nowIso();
      const summary = "Verification interrupted by Metis Host restart before completion.";
      for (const delivery of stale) {
        const item = this.store.getItem(delivery.itemId);
        const existing = delivery.verification;
        const startedAt = existing?.startedAt ?? delivery.createdAt;
        const elapsedMs = Date.parse(nowIso) - Date.parse(startedAt);
        const durationMs = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
        const verification: VerificationResult = {
          status: "error",
          kind: existing?.kind ?? item?.verification.kind ?? "none",
          command: existing?.command ?? null,
          exitCode: existing?.exitCode ?? null,
          durationMs,
          outputSummary: summary,
          outputSha256: existing?.outputSha256 ?? null,
          gitDiffSummary: existing?.gitDiffSummary ?? null,
          startedAt,
          finishedAt: nowIso,
        };
        this.store.updateDelivery({
          ...delivery,
          status: "verification_failed",
          verification,
          finalizedAt: nowIso,
        });
        if (item !== null) {
          this.store.putItem({
            ...item,
            updatedAt: nowIso,
          });
          emit({
            spaceId: item.spaceId,
            type: "delivery.failed",
            itemId: item.id,
            at: nowIso,
          });
        }
      }
      return stale.length;
    });
  }

  async shutdown(timeoutMs = 5_000): Promise<void> {
    this.closing = true;
    if (this.closed) return;
    const pending: Promise<void>[] = [];
    const abortReason = new Error(
      "Verification aborted because Metis Host is shutting down.",
    );
    for (const entry of this.activeVerifiers.values()) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(abortReason);
      }
      pending.push(entry.done);
    }
    if (pending.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs));
        timer.unref?.();
      });
      try {
        await Promise.race([
          Promise.allSettled(pending).then(() => undefined),
          timeoutPromise,
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    this.close();
  }

  close(): void {
    if (this.closed) return;
    this.closing = true;
    this.closed = true;
    this.listeners.clear();
    this.store.close();
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private runTx<T>(fn: (emit: EventEmitter) => T): T {
    const staged: WorkChangeEvent[] = [];
    const result = this.store.transaction(() =>
      fn((event) => {
        const recorded = this.store.appendEvent(event);
        staged.push(recorded);
        return recorded;
      })
    );
    this.notifyListeners(staged);
    return result;
  }

  private notifyListeners(events: readonly WorkChangeEvent[]): void {
    if (events.length === 0 || this.listeners.size === 0) {
      return;
    }
    const snapshot = [...this.listeners];
    for (const event of events) {
      for (const listener of snapshot) {
        try {
          listener(event);
        } catch {
          // Listener failures must never break committed engine mutations.
        }
      }
    }
  }

  private requireSpace(spaceId: string): Space {
    const space = this.store.getSpace(spaceId);
    if (space === null) {
      throw new WorkError(
        "work/space-not-found",
        `Space "${spaceId}" not found`,
        { spaceId },
      );
    }
    return space;
  }

  private requireItem(itemId: string): WorkItem {
    const item = this.store.getItem(itemId);
    if (item === null) {
      throw new WorkError(
        "work/not-found",
        `Work item "${itemId}" not found`,
        { itemId },
      );
    }
    return item;
  }

  private requireBatch(batchId: string): WorkBatch {
    const batch = this.store.getBatch(batchId);
    if (batch === null) {
      throw new WorkError(
        "work/not-found",
        `Batch "${batchId}" not found`,
        { batchId },
      );
    }
    return batch;
  }

  private requireAssignableBatch(batchId: string): WorkBatch {
    const batch = this.requireBatch(batchId);
    if (batch.state !== "active") {
      throw new WorkError(
        "work/invalid-input",
        `Cannot link items to batch ${batchId} in state "${batch.state}" (must be "active")`,
        { batchId, state: batch.state },
      );
    }
    return batch;
  }

  private loadSpaceItemsMap(spaceId: string): Map<string, WorkItem> {
    const items = this.store.listItems({ spaceId, includeArchived: true });
    const map = new Map<string, WorkItem>();
    for (const item of items) {
      map.set(item.id, item);
    }
    return map;
  }

  private listIncompleteChildren(goal: WorkItem): WorkItem[] {
    if (goal.kind !== "goal") {
      return [];
    }
    const children = this.store.listItems({
      spaceId: goal.spaceId,
      parentId: goal.id,
      includeArchived: true,
    });
    // Dropped children were intentionally abandoned and must not block goal completion;
    // deferred/inbox/todo/in_progress/review children remain unresolved.
    return children
      .filter(
        (child) => child.state !== "done" && child.state !== "dropped",
      )
      .sort((a, b) => compareItemIds(a.id, b.id));
  }

  private assertNoIncompleteChildren(
    item: WorkItem,
    action: "deliver" | "approve",
  ): void {
    const incompleteChildren = this.listIncompleteChildren(item);
    if (incompleteChildren.length > 0) {
      const summary = incompleteChildren
        .map((child) => `${child.id} (${child.state})`)
        .join(", ");
      const verb = action === "deliver" ? "deliver" : "approve delivery for";
      throw new WorkError(
        "work/blocked",
        `Cannot ${verb} goal ${item.id} while child task(s) are not done: ${summary}`,
        {
          itemId: item.id,
          incompleteChildIds: incompleteChildren.map(
            (child) => child.id,
          ),
          incompleteChildren: incompleteChildren.map((child) => ({
            id: child.id,
            state: child.state,
          })),
        },
      );
    }
  }

  private assertDeliverable(
    item: WorkItem,
    actor: string,
    nowIso: string,
  ): void {
    if (item.state !== "in_progress") {
      throw new WorkError(
        "work/invalid-transition",
        `Cannot deliver item ${item.id} from state "${item.state}" (expected "in_progress")`,
        { itemId: item.id, state: item.state },
      );
    }
    if (
      item.lease !== null
      && isLeaseActive(item.lease, nowIso)
      && item.lease.actor !== actor
    ) {
      throw new WorkError(
        "work/leased",
        `Item ${item.id} is currently leased by "${item.lease.actor}"`,
        { itemId: item.id, lease: item.lease },
      );
    }
    this.assertNoIncompleteChildren(item, "deliver");
  }

  private finalizeDelivery(
    startedItem: WorkItem,
    deliveryId: string,
    verification: VerificationResult,
    persistedArtifacts: ArtifactRecord[],
  ): DeliverItemResult {
    if (this.closed) {
      const finalizedAt = this.clock.nowIso();
      const annotatedVerification: VerificationResult = {
        ...verification,
        status: verification.status === "passed"
          ? "error"
          : verification.status,
        outputSummary: verification.outputSummary.length > 0
          ? verification.outputSummary
          : "Verification finalized after WorkEngine closed.",
        finishedAt: verification.finishedAt ?? finalizedAt,
      };
      return {
        item: startedItem,
        delivery: {
          id: deliveryId,
          itemId: startedItem.id,
          attempt: 0,
          actor: startedItem.lease?.actor ?? startedItem.createdBy,
          sessionId: startedItem.lease?.sessionId ?? null,
          summary: "",
          howToExperience: "",
          artifactIds: persistedArtifacts.map((record) => record.id),
          verification: annotatedVerification,
          status: "verification_failed",
          reviewNote: null,
          reviewedBy: null,
          createdAt: finalizedAt,
          finalizedAt,
        },
        artifacts: persistedArtifacts,
      };
    }
    return this.runTx((emit) => {
      const itemId = startedItem.id;
      const item = this.store.getItem(itemId);
      const delivery = this.store.getDelivery(deliveryId);
      const finalizedAt = this.clock.nowIso();

      if (delivery === null) {
        // Item deletion cascades to deliveries; avoid throwing inside deliverItem's finally block.
        const note = item === null
          ? `Delivery aborted because item ${itemId} was deleted during verification.`
          : `Delivery ${deliveryId} disappeared during verification.`;
        const annotatedVerification: VerificationResult = {
          ...verification,
          status: verification.status === "passed"
            ? "error"
            : verification.status,
          outputSummary: verification.outputSummary.length > 0
            ? `${verification.outputSummary}\n${note}`
            : note,
          finishedAt: verification.finishedAt ?? finalizedAt,
        };
        return {
          item: item ?? startedItem,
          delivery: {
            id: deliveryId,
            itemId,
            attempt: 0,
            actor: startedItem.lease?.actor ?? startedItem.createdBy,
            sessionId: startedItem.lease?.sessionId ?? null,
            summary: "",
            howToExperience: "",
            artifactIds: persistedArtifacts.map(
              (record) => record.id,
            ),
            verification: annotatedVerification,
            status: "verification_failed",
            reviewNote: null,
            reviewedBy: null,
            createdAt: finalizedAt,
            finalizedAt,
          },
          artifacts: persistedArtifacts,
        };
      }

      const targetState: ItemState = item?.intent.reviewPolicy === "human" ? "review" : "done";
      const incompleteChildren = item !== null ? this.listIncompleteChildren(item) : [];
      const itemChangedConcurrently = item === null
        || item.state !== "in_progress"
        || !isTransitionAllowed(item.state, targetState)
        || incompleteChildren.length > 0;

      if (itemChangedConcurrently) {
        const note = item === null
          ? `Concurrent state change during verification: item ${itemId} was deleted; delivery not applied.`
          : incompleteChildren.length > 0
          ? `Concurrent child task change during verification: goal ${itemId} has incomplete child task(s): ${
            incompleteChildren
              .map((child) => `${child.id} (${child.state})`)
              .join(", ")
          }; delivery not applied.`
          : `Concurrent state change during verification: item ${itemId} is now "${item.state}" (expected "in_progress"); delivery not applied.`;
        const annotatedVerification: VerificationResult = {
          ...verification,
          outputSummary: verification.outputSummary.length > 0
            ? `${verification.outputSummary}\n${note}`
            : note,
          finishedAt: verification.finishedAt ?? finalizedAt,
        };
        const updatedDelivery = this.store.updateDelivery({
          ...delivery,
          verification: annotatedVerification,
          status: "verification_failed",
          finalizedAt,
        });
        emit({
          spaceId: item?.spaceId ?? startedItem.spaceId,
          type: "delivery.failed",
          itemId,
          at: finalizedAt,
        });
        return {
          item: item ?? startedItem,
          delivery: updatedDelivery,
          artifacts: persistedArtifacts,
        };
      }

      if (verification.status !== "passed") {
        const updatedDelivery = this.store.updateDelivery({
          ...delivery,
          verification,
          status: "verification_failed",
          finalizedAt,
        });
        const updatedItem = this.store.putItem({
          ...item,
          updatedAt: finalizedAt,
        });
        emit({
          spaceId: updatedItem.spaceId,
          type: "delivery.failed",
          itemId: updatedItem.id,
          at: finalizedAt,
        });
        return {
          item: updatedItem,
          delivery: updatedDelivery,
          artifacts: persistedArtifacts,
        };
      }

      if (item.intent.reviewPolicy === "human") {
        assertTransitionAllowed(item.state, "review");
        const updatedDelivery = this.store.updateDelivery({
          ...delivery,
          verification,
          status: "needs_review",
          finalizedAt,
        });
        const updatedItem = this.store.putItem({
          ...item,
          state: "review",
          lease: null,
          updatedAt: finalizedAt,
        });
        emit({
          spaceId: updatedItem.spaceId,
          type: "delivery.needs_review",
          itemId: updatedItem.id,
          at: finalizedAt,
        });
        return {
          item: updatedItem,
          delivery: updatedDelivery,
          artifacts: persistedArtifacts,
        };
      }

      assertTransitionAllowed(item.state, "done");
      const updatedDelivery = this.store.updateDelivery({
        ...delivery,
        verification,
        status: "accepted",
        finalizedAt,
      });
      const updatedItem = this.store.putItem({
        ...item,
        state: "done",
        lease: null,
        stateReason: null,
        completedAt: finalizedAt,
        updatedAt: finalizedAt,
      });

      emit({
        spaceId: updatedItem.spaceId,
        type: "item.completed",
        itemId: updatedItem.id,
        at: finalizedAt,
      });
      this.emitParentGoalReadyIfApplicable(
        updatedItem,
        finalizedAt,
        emit,
      );

      return {
        item: updatedItem,
        delivery: updatedDelivery,
        artifacts: persistedArtifacts,
      };
    });
  }

  private emitParentGoalReadyIfApplicable(
    completedItem: WorkItem,
    at: string,
    emit: EventEmitter,
  ): void {
    if (completedItem.parentId === null) {
      return;
    }
    const parent = this.store.getItem(completedItem.parentId);
    if (
      parent === null
      || parent.kind !== "goal"
      || parent.state === "done"
      || parent.state === "deferred"
      || parent.state === "dropped"
    ) {
      return;
    }
    const children = this.store.listItems({
      spaceId: parent.spaceId,
      parentId: parent.id,
      includeArchived: true,
    });
    const activeChildren = children.filter(
      (child) => child.state !== "dropped",
    );
    if (activeChildren.length === 0) {
      return;
    }
    const allDone = activeChildren.every((child) => child.state === "done");
    if (!allDone) {
      return;
    }
    // Emit an explicit readiness hint rather than silently closing the goal so
    // goal-level verification or human review policy is never bypassed.
    if (
      parent.intent.reviewPolicy === "auto"
      && parent.verification.kind === "none"
    ) {
      emit({
        spaceId: parent.spaceId,
        type: "goal.ready_to_complete",
        itemId: parent.id,
        at,
      });
    }
  }

  private isGoalReadyToComplete(view: ItemView): boolean {
    return (
      view.kind === "goal"
      && view.childSummary !== null
      && view.childSummary.total > 0
      && view.childSummary.done === view.childSummary.total
    );
  }

  private buildItemView(
    item: WorkItem,
    spaceItems: ReadonlyMap<string, WorkItem>,
  ): ItemView {
    const blockedBy = computeBlockedBy(spaceItems, item);
    let childSummary: ChildSummary | null = null;

    if (item.kind === "goal") {
      let total = 0;
      let done = 0;
      for (const candidate of spaceItems.values()) {
        if (
          candidate.parentId === item.id
          && candidate.state !== "dropped"
        ) {
          total += 1;
          if (candidate.state === "done") {
            done += 1;
          }
        }
      }
      childSummary = { total, done };
    }

    return {
      ...item,
      blocked: blockedBy.length > 0,
      blockedBy,
      childSummary,
      latestHandoff: this.store.getLatestHandoff(item.id),
      latestDelivery: this.store.getLatestDelivery(item.id),
    };
  }

  private buildNextActions(context: {
    needsReview: ItemView[];
    suggestedBatches: WorkBatch[];
    completableGoals: ItemView[];
    inbox: ItemView[];
    inProgress: ItemView[];
    readyTodo: ItemView[];
    blockedTodo: ItemView[];
    nowIso: string;
  }): NextActionHint[] {
    const hints: NextActionHint[] = [];
    const push = (hint: NextActionHint): void => {
      if (hints.length < MAX_NEXT_ACTIONS) {
        hints.push(hint);
      }
    };

    for (const item of context.needsReview) {
      push({
        action: "review",
        itemId: item.id,
        summary: `Review ${item.id}: ${item.intent.title}`,
      });
    }

    for (const batch of context.suggestedBatches) {
      push({
        action: "decide_batch",
        batchId: batch.id,
        summary: `Decide suggested batch ${batch.id}: ${batch.title}`,
      });
    }

    for (const goal of context.completableGoals) {
      push({
        action: "complete_goal",
        itemId: goal.id,
        summary: `All child tasks of ${goal.id} are done; ready to verify or close`,
      });
    }

    for (const item of context.inbox) {
      push({
        action: "decide",
        itemId: item.id,
        summary: `Triage inbox item ${item.id}: ${item.intent.title}`,
      });
    }

    for (const item of context.inProgress) {
      if (!isLeaseActive(item.lease, context.nowIso)) {
        push({
          action: "resume",
          itemId: item.id,
          summary: `Resume ${item.id} (lease expired): ${item.intent.title}`,
        });
      }
    }

    for (const item of context.readyTodo) {
      push({
        action: "start",
        itemId: item.id,
        summary: `Start ready item ${item.id}: ${item.intent.title}`,
      });
    }

    if (hints.length === 0 && context.blockedTodo.length > 0) {
      const first = context.blockedTodo[0];
      if (first !== undefined) {
        push({
          action: "unblock",
          itemId: first.id,
          summary: `${first.id} is blocked by ${first.blockedBy.join(", ")}`,
        });
      }
    }

    return hints;
  }
}

export function openWorkEngine(options: OpenWorkEngineOptions): WorkEngine {
  const stateRoot = assertNonEmptyText(options.stateRoot, "stateRoot");
  const clock = options.clock ?? systemClock;
  const workDir = join(stateRoot, "work");
  const dbPath = join(workDir, "ledger.db");
  const artifactsDir = join(workDir, "artifacts");

  const storeOptions: SqliteWorkStoreOptions = {};
  if (options.busyTimeoutMs !== undefined) {
    storeOptions.busyTimeoutMs = options.busyTimeoutMs;
  }
  const store = options.store ?? new SqliteWorkStore(dbPath, storeOptions);
  const artifacts = options.artifacts ?? new FsArtifactStore(artifactsDir);
  const vcs = options.vcs ?? new GitVcsProbe();

  let verifier = options.verifier;
  if (verifier === undefined) {
    const verifierOptions: DefaultVerifierOptions = {
      clock,
      vcs,
      executor: new AsyncCommandExecutor({ clock }),
    };
    if (options.defaultVerificationTimeoutSec !== undefined) {
      verifierOptions.defaultTimeoutSec = options.defaultVerificationTimeoutSec;
    }
    verifier = new DefaultVerifier(verifierOptions);
  }

  const engineOptions: WorkEngineOptions = {
    store,
    artifacts,
    vcs,
    verifier,
    clock,
  };
  if (options.defaultLeaseTtlMs !== undefined) {
    engineOptions.defaultLeaseTtlMs = options.defaultLeaseTtlMs;
  }
  return new WorkEngine(engineOptions);
}
