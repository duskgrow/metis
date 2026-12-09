/**
 * Work Host service: exposes the SQLite-backed `WorkEngine` over the `work/*`
 * Typert RPC namespace and shares the live engine instance on `ctx.metisWork`
 * for in-process Host plugins.
 */

import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import { Remote, RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";

import { contained, projectRoot } from "./project.js";
import {
  type ArtifactRecord,
  type BatchDecision,
  type BatchState,
  type CreateItemInput,
  type DeleteItemResult,
  type DeliverArtifactInput,
  type DeliverItemInput,
  type DeliverItemResult,
  type DeliveryReviewDecision,
  type EditItemPatch,
  type EngineListItemsFilter,
  type EstimatedSize,
  FsArtifactStore,
  type HandoffEntry,
  type HandoffKind,
  isLeaseActive,
  type ItemDecision,
  type ItemDetail,
  type ItemKind,
  type ItemPriority,
  type ItemRef,
  type ItemState,
  type ItemView,
  openWorkEngine,
  type Principal,
  type ReviewDeliveryResult,
  type ReviewPolicy,
  type SearchHit,
  type SearchQuery,
  type Space,
  type SpaceExportFormat,
  type SplitGoalTaskInput,
  SqliteWorkStore,
  type StatusOverview,
  type VerificationSpec,
  type WorkBatch,
  type WorkChangeEvent,
  type WorkEngine,
  WorkError,
  type WorkErrorCode,
  type WorkItem,
  type WorkPlanStep,
} from "./work-core/index.js";

declare module "@deepseek-ai/cordis" {
  interface Context {
    metisWork: WorkService;
  }
}

declare module "@deepseek-ai/dsh-typert-protocol" {
  interface RemoteErrorDetailsMap {
    "work/not-found": Record<string, unknown>;
    "work/space-not-found": Record<string, unknown>;
    "work/invalid-input": Record<string, unknown>;
    "work/invalid-transition": Record<string, unknown>;
    "work/hierarchy-violation": Record<string, unknown>;
    "work/dependency-cycle": Record<string, unknown>;
    "work/blocked": Record<string, unknown>;
    "work/leased": Record<string, unknown>;
    "work/not-leased": Record<string, unknown>;
    "work/owner-required": Record<string, unknown>;
    "work/verification-failed": Record<string, unknown>;
    "work/artifact-not-found": Record<string, unknown>;
    "work/git-failed": Record<string, unknown>;
    "work/storage-error": Record<string, unknown>;
  }
}

export interface WorkServiceConfig {
  readonly stateRoot?: string;
}

export interface WorkSpaceSelector {
  readonly spaceId?: string;
  readonly projectId?: string;
  readonly cwd?: string;
  readonly global?: boolean;
  readonly name?: string;
}

export interface WorkSpaceRequest extends WorkSpaceSelector {
  readonly action?: "resolve" | "list" | "get";
}

export type WorkSpaceResponse =
  | { readonly action: "resolve"; readonly space: Space }
  | { readonly action: "list"; readonly spaces: readonly Space[] }
  | { readonly action: "get"; readonly space: Space | null };

export interface WorkStatusRequest extends WorkSpaceSelector {
  readonly recentDoneLimit?: number;
}

export interface WorkStatusResponse extends StatusOverview {
  readonly recentDone?: readonly ItemView[];
}

export interface WorkListRequest extends WorkSpaceSelector {
  readonly states?: readonly ItemState[];
  readonly includeDone?: boolean;
  readonly includeArchived?: boolean;
  readonly parentId?: string | null;
  readonly batchId?: string | null;
  readonly kind?: ItemKind;
  readonly limit?: number;
}

export interface WorkShowRequest {
  readonly itemId: string;
}

export interface WorkAddRequest extends WorkSpaceSelector {
  readonly kind?: ItemKind;
  readonly parentId?: string | null;
  readonly batchId?: string | null;
  readonly title: string;
  readonly why?: string;
  readonly goal?: string;
  readonly reviewPolicy?: ReviewPolicy;
  readonly refs?: readonly ItemRef[];
  readonly tags?: readonly string[];
  readonly priority?: ItemPriority;
  readonly verification?: VerificationSpec;
  readonly dependsOn?: readonly string[];
  readonly relatedTo?: readonly string[];
  readonly createdBy?: string;
  readonly actor?: string;
  readonly approve?: boolean;
  readonly inScope?: boolean;
  readonly initialState?: ItemState;
}

export interface WorkEditRequest {
  readonly itemId: string;
  readonly title?: string;
  readonly why?: string;
  readonly goal?: string;
  readonly reviewPolicy?: ReviewPolicy;
  readonly refs?: readonly ItemRef[];
  readonly tags?: readonly string[];
  readonly priority?: ItemPriority | null;
  readonly verification?: VerificationSpec;
  readonly dependsOn?: readonly string[];
  readonly relatedTo?: readonly string[];
  readonly batchId?: string | null;
  readonly parentId?: string | null;
}

export interface WorkApproveRequest {
  readonly itemId: string;
  readonly reason?: string;
}

export interface WorkDeferRequest {
  readonly itemId: string;
  readonly reason?: string;
}

export interface WorkDropRequest {
  readonly itemId: string;
  readonly reason?: string;
}

export interface WorkDecideRequest {
  readonly itemId: string;
  readonly decision: ItemDecision;
  readonly reason?: string;
}

export interface WorkDeleteRequest {
  readonly itemId: string;
}

export interface WorkReopenRequest {
  readonly itemId: string;
  readonly reason: string;
  readonly actor?: string;
}

export interface WorkReviewRequest {
  readonly itemId: string;
  readonly decision: DeliveryReviewDecision | "request_changes";
  readonly note?: string;
  readonly reviewer?: string;
}

export interface WorkStartRequest {
  readonly itemId: string;
  readonly actor?: string;
  readonly sessionId?: string | null;
  readonly ttlMs?: number;
  readonly force?: boolean;
}

export interface WorkHeartbeatRequest {
  readonly itemId: string;
  readonly actor?: string;
  readonly sessionId?: string | null;
  readonly ttlMs?: number;
}

export interface WorkReleaseRequest {
  readonly itemId: string;
  readonly actor?: string;
  readonly force?: boolean;
}

export interface WorkHandoffRequest {
  readonly itemId: string;
  readonly kind?: HandoffKind;
  readonly actor?: string;
  readonly sessionId?: string | null;
  readonly summary: string;
  readonly decisions?: readonly string[];
  readonly pitfalls?: readonly string[];
  readonly nextStep?: string | null;
  readonly changedPaths?: readonly string[];
  readonly releaseLease?: boolean;
}

export interface WorkPlanRequest {
  readonly itemId: string;
  readonly summary: string;
  readonly steps: readonly WorkPlanStep[];
  readonly expectedScope: readonly string[];
  readonly estimatedSize?: EstimatedSize;
  readonly verification?: VerificationSpec;
  readonly updatedBy?: string;
}

export interface WorkDeliverArtifactWire {
  readonly name: string;
  readonly filePath?: string;
  readonly content?: string;
  readonly contentBase64?: string;
  readonly mimeType?: string;
}

export interface WorkDeliverRequest {
  readonly itemId: string;
  readonly actor?: string;
  readonly sessionId?: string | null;
  readonly summary: string;
  readonly howToExperience?: string;
  readonly artifacts?: readonly WorkDeliverArtifactWire[];
  readonly verificationOverride?: VerificationSpec;
}

export interface WorkSplitRequest {
  readonly goalId: string;
  readonly tasks: readonly SplitGoalTaskInput[];
  readonly actor?: string;
}

export type WorkBatchRequest =
  | (WorkSpaceSelector & {
    readonly action: "create";
    readonly title: string;
    readonly rationale?: string;
    readonly sharedApproach?: string;
    readonly itemIds?: readonly string[];
    readonly createdBy?: string;
  })
  | (WorkSpaceSelector & {
    readonly action: "suggest";
    readonly title: string;
    readonly rationale?: string;
    readonly sharedApproach?: string;
    readonly itemIds?: readonly string[];
    readonly proposedBy?: string;
  })
  | {
    readonly action: "decide";
    readonly batchId: string;
    readonly decision: BatchDecision;
    readonly itemIds?: readonly string[];
  }
  | {
    readonly action: "assign";
    readonly batchId: string | null;
    readonly itemIds: readonly string[];
  }
  | (WorkSpaceSelector & {
    readonly action: "list";
    readonly states?: readonly BatchState[];
  })
  | {
    readonly action: "get";
    readonly batchId: string;
  };

export type WorkBatchResponse =
  | { readonly action: "create"; readonly batch: WorkBatch }
  | { readonly action: "suggest"; readonly batch: WorkBatch }
  | { readonly action: "decide"; readonly batch: WorkBatch }
  | { readonly action: "assign"; readonly items: readonly WorkItem[] }
  | { readonly action: "list"; readonly batches: readonly WorkBatch[] }
  | { readonly action: "get"; readonly batch: WorkBatch | null };

export interface WorkSearchRequest extends WorkSpaceSelector {
  readonly query: string;
  readonly states?: readonly ItemState[];
  readonly tags?: readonly string[];
  readonly createdAfter?: string;
  readonly createdBefore?: string;
  readonly limit?: number;
}

export interface WorkExportRequest extends WorkSpaceSelector {
  readonly format?: SpaceExportFormat;
}

export interface WorkExportResponse {
  readonly spaceId: string;
  readonly format: SpaceExportFormat;
  readonly content: string;
}

export type WorkArtifactRequest =
  | {
    readonly action: "put";
    readonly itemId: string;
    readonly deliveryId?: string | null;
    readonly name: string;
    readonly filePath?: string;
    readonly contentBase64?: string;
    readonly contentText?: string;
    readonly mimeType?: string;
  }
  | {
    readonly action: "read";
    readonly artifactId: string;
  }
  | {
    readonly action: "list";
    readonly itemId?: string;
    readonly deliveryId?: string;
  };

export type WorkArtifactResponse =
  | { readonly action: "put"; readonly artifact: ArtifactRecord }
  | {
    readonly action: "read";
    readonly artifact: ArtifactRecord;
    readonly contentBase64: string;
  }
  | {
    readonly action: "list";
    readonly artifacts: readonly ArtifactRecord[];
  };

export interface WorkFollowRequest extends WorkSpaceSelector {
  readonly afterSeq?: number;
}

// Compile-time check: every WorkErrorCode in work-core is registered on RemoteErrorDetailsMap.
type _AssertAllWorkErrorsRegistered = WorkErrorCode extends
  keyof import("@deepseek-ai/dsh-typert-protocol").RemoteErrorDetailsMap ? true
  : never;
const _ALL_WORK_ERRORS_REGISTERED: _AssertAllWorkErrorsRegistered = true;
void _ALL_WORK_ERRORS_REGISTERED;

const VALID_ITEM_STATES: ReadonlySet<string> = new Set<ItemState>([
  "inbox",
  "todo",
  "in_progress",
  "review",
  "done",
  "deferred",
  "dropped",
]);

const VALID_ITEM_KINDS: ReadonlySet<string> = new Set<ItemKind>([
  "goal",
  "task",
]);

const VALID_BATCH_STATES: ReadonlySet<string> = new Set<BatchState>([
  "suggested",
  "active",
  "completed",
  "dismissed",
]);

const VALID_ITEM_DECISIONS: ReadonlySet<string> = new Set<ItemDecision>([
  "approve",
  "defer",
  "drop",
]);

const VALID_BATCH_DECISIONS: ReadonlySet<string> = new Set<BatchDecision>([
  "accept",
  "dismiss",
  "complete",
]);

function invalid(message: string): never {
  throw new RemoteError("gateway/bad-request", message, {});
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    invalid(`${label} requires a request object`);
  }
  return value;
}

function normalizeNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    invalid(`${field} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    invalid(`${field} must be a non-empty string`);
  }
  return trimmed;
}

function normalizeOptionalString(
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    invalid(`${field} must be a string`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeNullableString(
  value: unknown,
  field: string,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") {
    invalid(`${field} must be a string or null`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeOptionalBoolean(
  value: unknown,
  field: string,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    invalid(`${field} must be a boolean`);
  }
  return value;
}

function normalizeOptionalPositiveInt(
  value: unknown,
  field: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    invalid(`${field} must be a positive integer`);
  }
  return value;
}

function normalizeOptionalNonNegativeInt(
  value: unknown,
  field: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    invalid(`${field} must be a non-negative integer`);
  }
  return value;
}

function normalizeOptionalStringArray(
  value: unknown,
  field: string,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    invalid(`${field} must be an array of strings`);
  }
  const result: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (typeof entry !== "string") {
      invalid(`${field}[${i}] must be a string`);
    }
    const trimmed = entry.trim();
    if (trimmed.length > 0) {
      result.push(trimmed);
    }
  }
  return result;
}

function normalizeOptionalItemStates(
  value: unknown,
  field: string,
): ItemState[] | undefined {
  const list = normalizeOptionalStringArray(value, field);
  if (list === undefined) return undefined;
  for (const state of list) {
    if (!VALID_ITEM_STATES.has(state)) {
      invalid(`${field} contains unsupported item state "${state}"`);
    }
  }
  return list as ItemState[];
}

function normalizeOptionalBatchStates(
  value: unknown,
  field: string,
): BatchState[] | undefined {
  const list = normalizeOptionalStringArray(value, field);
  if (list === undefined) return undefined;
  for (const state of list) {
    if (!VALID_BATCH_STATES.has(state)) {
      invalid(`${field} contains unsupported batch state "${state}"`);
    }
  }
  return list as BatchState[];
}

function decodeBase64Strict(encoded: string, field: string): Uint8Array {
  if (typeof encoded !== "string") {
    invalid(`${field} must be a base64 string`);
  }
  const cleaned = encoded.replace(/\s+/gu, "");
  if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(cleaned)) {
    invalid(`${field} is not valid base64`);
  }
  return Buffer.from(cleaned, "base64");
}

function fail(error: unknown): never {
  if (error instanceof RemoteError) {
    throw error;
  }
  if (error instanceof WorkError) {
    throw new RemoteError(error.code, error.message, error.details);
  }
  throw error;
}

function resolveStateRoot(config?: WorkServiceConfig): string {
  const fromConfig = typeof config?.stateRoot === "string" ? config.stateRoot.trim() : "";
  if (fromConfig.length > 0) {
    return fromConfig;
  }
  // Fallback to METIS_HOME only when WorkService is instantiated directly in
  // isolated tests without Host bundle config injection.
  const fromEnv = typeof process.env.METIS_HOME === "string"
    ? process.env.METIS_HOME.trim()
    : "";
  if (fromEnv.length > 0) {
    return fromEnv;
  }
  throw new WorkError(
    "work/storage-error",
    "WorkService requires an explicit stateRoot config (or METIS_HOME in isolated tests)",
    { source: "WorkService" },
  );
}

function hasSpaceSelector(selector: WorkSpaceSelector | undefined): boolean {
  if (selector === undefined) return false;
  return (
    selector.spaceId !== undefined
    || selector.projectId !== undefined
    || selector.cwd !== undefined
    || selector.global === true
  );
}

const MAX_FOLLOW_QUEUE_SIZE = 1024;

export async function resolveContainedArtifactFilePath(
  engine: WorkEngine,
  item: WorkItem,
  rawFilePath: string,
  field: string,
): Promise<string> {
  const space = engine.getSpace(item.spaceId);
  if (space === null || space.rootPath === null) {
    throw new WorkError(
      "work/invalid-input",
      `${field} cannot reference a filesystem path for items in the global space; pass inline content or contentBase64 instead`,
      { field, itemId: item.id, spaceId: item.spaceId },
    );
  }
  const canonicalRoot = await realpath(space.rootPath);
  const candidate = resolve(canonicalRoot, rawFilePath);
  if (!isAbsolute(rawFilePath) && !contained(canonicalRoot, candidate)) {
    throw new WorkError(
      "work/invalid-input",
      `${field} "${rawFilePath}" must stay within space root "${canonicalRoot}"`,
      {
        field,
        itemId: item.id,
        spaceId: space.id,
        filePath: rawFilePath,
      },
    );
  }
  let canonicalCandidate: string;
  try {
    canonicalCandidate = await realpath(candidate);
  } catch (error: unknown) {
    const code = error instanceof Error && "code" in error
      ? (error as NodeJS.ErrnoException).code
      : undefined;
    if (code === "ENOENT") {
      if (!contained(canonicalRoot, candidate)) {
        throw new WorkError(
          "work/invalid-input",
          `${field} "${rawFilePath}" must stay within space root "${canonicalRoot}"`,
          {
            field,
            itemId: item.id,
            spaceId: space.id,
            filePath: rawFilePath,
          },
        );
      }
      throw new WorkError(
        "work/artifact-not-found",
        `Source artifact file not found: ${rawFilePath}`,
        { field, sourcePath: rawFilePath },
        error instanceof Error ? { cause: error } : undefined,
      );
    }
    throw new WorkError(
      "work/invalid-input",
      `${field} "${rawFilePath}" cannot be resolved: ${error instanceof Error ? error.message : String(error)}`,
      {
        field,
        itemId: item.id,
        spaceId: space.id,
        filePath: rawFilePath,
      },
      error instanceof Error ? { cause: error } : undefined,
    );
  }
  if (!contained(canonicalRoot, canonicalCandidate)) {
    throw new WorkError(
      "work/invalid-input",
      `${field} "${rawFilePath}" resolves outside space root "${canonicalRoot}"`,
      {
        field,
        itemId: item.id,
        spaceId: space.id,
        filePath: rawFilePath,
      },
    );
  }
  return canonicalCandidate;
}

class AsyncEventQueue<T> {
  private readonly buffer: T[] = [];
  private waiter: (() => void) | undefined;
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    if (this.buffer.length >= MAX_FOLLOW_QUEUE_SIZE) {
      // Close stalled subscribers so they disconnect cleanly and resume via afterSeq.
      this.buffer.length = 0;
      this.close();
      return;
    }
    this.buffer.push(item);
    const wake = this.waiter;
    this.waiter = undefined;
    wake?.();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const wake = this.waiter;
    this.waiter = undefined;
    wake?.();
  }

  shift(): T | undefined {
    return this.buffer.shift();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get size(): number {
    return this.buffer.length;
  }

  wait(signal: AbortSignal): Promise<void> {
    if (this.buffer.length > 0 || this.closed || signal.aborted) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const finish = (): void => {
        signal.removeEventListener("abort", finish);
        if (this.waiter === finish) {
          this.waiter = undefined;
        }
        resolve();
      };
      this.waiter = finish;
      signal.addEventListener("abort", finish, { once: true });
    });
  }
}

export class WorkService extends TypertRemoteService {
  static inject = ["typertGateway", "workspaceRegistry"];

  private readonly stateRoot: string;
  private readonly store: SqliteWorkStore;
  private readonly artifactStore: FsArtifactStore;
  private readonly workEngine: WorkEngine;
  private readonly activeStreams = new Set<() => void>();
  private disposed = false;

  constructor(ctx: Context, config?: WorkServiceConfig) {
    super(ctx, "metisWork", { namespace: "work" });
    this.stateRoot = resolveStateRoot(config);
    const workDir = join(this.stateRoot, "work");
    this.store = new SqliteWorkStore(join(workDir, "ledger.db"));
    this.artifactStore = new FsArtifactStore(join(workDir, "artifacts"));
    this.workEngine = openWorkEngine({
      stateRoot: this.stateRoot,
      store: this.store,
      artifacts: this.artifactStore,
    });
    // Self-heal any deliveries left in "verifying" by an unclean prior Host exit.
    this.workEngine.recoverStaleVerifyingDeliveries();
    this.ctx.effect(
      () => async () => {
        if (this.disposed) return;
        this.disposed = true;
        for (const closeStream of this.activeStreams) {
          closeStream();
        }
        this.activeStreams.clear();
        await this.workEngine.shutdown();
      },
      "metisWork:dispose",
    );
  }

  get stateRootPath(): string {
    return this.stateRoot;
  }

  get engine(): WorkEngine {
    return this.workEngine;
  }

  getEngine(): WorkEngine {
    return this.workEngine;
  }

  private principal(): Principal {
    return this.ctx.invocation?.peer.principal.kind === "owner"
      ? "owner"
      : "agent";
  }

  private requireOwner(action: string): void {
    const kind = this.ctx.invocation?.peer.principal.kind;
    if (kind !== "owner") {
      throw new RemoteError(
        "work/owner-required",
        `Action "${action}" requires the Host owner principal.`,
        { action, principal: kind ?? "unknown" },
      );
    }
  }

  private defaultActor(): string {
    return this.principal();
  }

  private validateSpaceSelector(
    raw: unknown,
    label: string,
  ): WorkSpaceSelector {
    if (raw === undefined) return {};
    const obj = requireObject(raw, label);
    const spaceId = normalizeOptionalString(
      obj.spaceId,
      `${label}.spaceId`,
    );
    const projectId = normalizeOptionalString(
      obj.projectId,
      `${label}.projectId`,
    );
    const cwd = normalizeOptionalString(obj.cwd, `${label}.cwd`);
    const global = normalizeOptionalBoolean(obj.global, `${label}.global`);
    const name = normalizeOptionalString(obj.name, `${label}.name`);

    const selector: {
      spaceId?: string;
      projectId?: string;
      cwd?: string;
      global?: boolean;
      name?: string;
    } = {};
    if (spaceId !== undefined) selector.spaceId = spaceId;
    if (projectId !== undefined) selector.projectId = projectId;
    if (cwd !== undefined) selector.cwd = cwd;
    if (global !== undefined) selector.global = global;
    if (name !== undefined) selector.name = name;
    return selector;
  }

  private async resolveSpaceFromSelector(
    selector: WorkSpaceSelector,
  ): Promise<Space> {
    if (selector.spaceId !== undefined) {
      const existing = this.workEngine.getSpace(selector.spaceId);
      if (existing === null) {
        throw new WorkError(
          "work/space-not-found",
          `Space "${selector.spaceId}" not found`,
          { spaceId: selector.spaceId },
        );
      }
      return existing;
    }

    if (selector.global === true) {
      const input: { global: true; name?: string } = { global: true };
      if (selector.name !== undefined) input.name = selector.name;
      return await this.workEngine.resolveSpace(input);
    }

    if (selector.projectId !== undefined) {
      const root = await projectRoot(this.ctx, selector.projectId);
      const input: { path: string; name?: string } = { path: root };
      if (selector.name !== undefined) input.name = selector.name;
      return await this.workEngine.resolveSpace(input);
    }

    if (selector.cwd !== undefined) {
      const input: { path: string; name?: string } = {
        path: selector.cwd,
      };
      if (selector.name !== undefined) input.name = selector.name;
      return await this.workEngine.resolveSpace(input);
    }

    const input: { global: true; name?: string } = { global: true };
    if (selector.name !== undefined) input.name = selector.name;
    return await this.workEngine.resolveSpace(input);
  }

  private async resolveOptionalSpaceId(
    selector: WorkSpaceSelector,
  ): Promise<string | undefined> {
    if (!hasSpaceSelector(selector)) {
      return undefined;
    }
    const space = await this.resolveSpaceFromSelector(selector);
    return space.id;
  }

  // ---------------------------------------------------------------------------
  // Space & Overview RPCs
  // ---------------------------------------------------------------------------

  @Remote
  async space(request?: WorkSpaceRequest): Promise<WorkSpaceResponse> {
    const obj = request === undefined ? {} : requireObject(request, "work/space");
    const action = obj.action === undefined
      ? "resolve"
      : normalizeNonEmptyString(obj.action, "work/space.action");
    const selector = this.validateSpaceSelector(obj, "work/space");

    try {
      if (action === "list") {
        return { action: "list", spaces: this.workEngine.listSpaces() };
      }
      if (action === "get") {
        const spaceId = selector.spaceId
          ?? normalizeNonEmptyString(obj.spaceId, "work/space.spaceId");
        return {
          action: "get",
          space: this.workEngine.getSpace(spaceId),
        };
      }
      if (action === "resolve") {
        const space = await this.resolveSpaceFromSelector(selector);
        return { action: "resolve", space };
      }
      invalid(`work/space unsupported action "${action}"`);
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  async status(request?: WorkStatusRequest): Promise<WorkStatusResponse> {
    const obj = request === undefined ? {} : requireObject(request, "work/status");
    const selector = this.validateSpaceSelector(obj, "work/status");
    const recentDoneLimit = normalizeOptionalPositiveInt(
      obj.recentDoneLimit,
      "work/status.recentDoneLimit",
    );

    try {
      const space = await this.resolveSpaceFromSelector(selector);
      const overview = this.workEngine.statusOverview(space.id);
      if (recentDoneLimit === undefined) {
        return overview;
      }
      return {
        ...overview,
        recentDone: this.workEngine.listRecentDone(
          space.id,
          recentDoneLimit,
        ),
      };
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  async list(request?: WorkListRequest): Promise<ItemView[]> {
    const obj = request === undefined ? {} : requireObject(request, "work/list");
    const selector = this.validateSpaceSelector(obj, "work/list");
    const states = normalizeOptionalItemStates(
      obj.states,
      "work/list.states",
    );
    const includeDone = normalizeOptionalBoolean(
      obj.includeDone,
      "work/list.includeDone",
    );
    const includeArchived = normalizeOptionalBoolean(
      obj.includeArchived,
      "work/list.includeArchived",
    );
    const parentId = normalizeNullableString(
      obj.parentId,
      "work/list.parentId",
    );
    const batchId = normalizeNullableString(
      obj.batchId,
      "work/list.batchId",
    );
    const kind = normalizeOptionalString(obj.kind, "work/list.kind");
    if (kind !== undefined && !VALID_ITEM_KINDS.has(kind)) {
      invalid(`work/list.kind must be "goal" or "task"`);
    }
    const limit = normalizeOptionalPositiveInt(
      obj.limit,
      "work/list.limit",
    );

    try {
      const spaceId = await this.resolveOptionalSpaceId(selector);
      const filter: EngineListItemsFilter = {};
      if (spaceId !== undefined) filter.spaceId = spaceId;
      if (states !== undefined) filter.states = states;
      if (includeDone !== undefined) filter.includeDone = includeDone;
      if (includeArchived !== undefined) {
        filter.includeArchived = includeArchived;
      }
      if (parentId !== undefined) filter.parentId = parentId;
      if (batchId !== undefined) filter.batchId = batchId;
      if (kind !== undefined) filter.kind = kind as ItemKind;

      const items = this.workEngine.listItems(filter);
      return limit !== undefined ? items.slice(0, limit) : items;
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  show(request: WorkShowRequest): ItemDetail {
    const obj = requireObject(request, "work/show");
    const itemId = normalizeNonEmptyString(obj.itemId, "work/show.itemId");
    try {
      return this.workEngine.getItemDetail(itemId);
    } catch (error: unknown) {
      fail(error);
    }
  }

  // ---------------------------------------------------------------------------
  // Item lifecycle & triage RPCs
  // ---------------------------------------------------------------------------

  @Remote
  async add(request: WorkAddRequest): Promise<WorkItem> {
    const obj = requireObject(request, "work/add");
    const selector = this.validateSpaceSelector(obj, "work/add");
    const title = normalizeNonEmptyString(obj.title, "work/add.title");
    const kind = normalizeOptionalString(obj.kind, "work/add.kind");
    if (kind !== undefined && !VALID_ITEM_KINDS.has(kind)) {
      invalid(`work/add.kind must be "goal" or "task"`);
    }
    const parentId = normalizeNullableString(
      obj.parentId,
      "work/add.parentId",
    );
    const batchId = normalizeNullableString(
      obj.batchId,
      "work/add.batchId",
    );
    const why = normalizeOptionalString(obj.why, "work/add.why");
    const goal = normalizeOptionalString(obj.goal, "work/add.goal");
    const reviewPolicy = normalizeOptionalString(
      obj.reviewPolicy,
      "work/add.reviewPolicy",
    );
    const priority = normalizeOptionalString(
      obj.priority,
      "work/add.priority",
    );
    const createdBy = normalizeOptionalString(
      obj.createdBy,
      "work/add.createdBy",
    );
    const actor = normalizeOptionalString(obj.actor, "work/add.actor");
    const approve = normalizeOptionalBoolean(
      obj.approve,
      "work/add.approve",
    );
    const inScope = normalizeOptionalBoolean(
      obj.inScope,
      "work/add.inScope",
    );
    const initialState = normalizeOptionalString(
      obj.initialState,
      "work/add.initialState",
    );
    if (
      initialState !== undefined
      && !VALID_ITEM_STATES.has(initialState)
    ) {
      invalid(
        `work/add.initialState "${initialState}" is not a valid state`,
      );
    }
    if (
      initialState !== undefined
      && initialState !== "inbox"
      && initialState !== "todo"
    ) {
      invalid(
        `work/add.initialState only supports "inbox" or "todo" (got "${initialState}")`,
      );
    }

    const wantsDirectApprove = approve === true || initialState === "todo";
    if (wantsDirectApprove) {
      this.requireOwner("work/add:approve");
    }

    const dependsOn = normalizeOptionalStringArray(
      obj.dependsOn,
      "work/add.dependsOn",
    );
    const relatedTo = normalizeOptionalStringArray(
      obj.relatedTo,
      "work/add.relatedTo",
    );
    const tags = normalizeOptionalStringArray(obj.tags, "work/add.tags");
    if (obj.refs !== undefined && !Array.isArray(obj.refs)) {
      invalid("work/add.refs must be an array");
    }
    if (obj.verification !== undefined && !isRecord(obj.verification)) {
      invalid("work/add.verification must be an object");
    }

    try {
      const space = await this.resolveSpaceFromSelector(selector);
      const principal = this.principal();
      const input: CreateItemInput = {
        spaceId: space.id,
        title,
        principal,
      };
      if (kind !== undefined) input.kind = kind as ItemKind;
      if (parentId !== undefined) input.parentId = parentId;
      if (batchId !== undefined) input.batchId = batchId;
      if (why !== undefined) input.why = why;
      if (goal !== undefined) input.goal = goal;
      if (reviewPolicy !== undefined) {
        input.reviewPolicy = reviewPolicy as ReviewPolicy;
      }
      if (obj.refs !== undefined) input.refs = obj.refs as ItemRef[];
      if (tags !== undefined) input.tags = tags;
      if (priority !== undefined) {
        input.priority = priority as ItemPriority;
      }
      if (obj.verification !== undefined) {
        input.verification = obj.verification as unknown as VerificationSpec;
      }
      if (dependsOn !== undefined) input.dependsOn = dependsOn;
      if (relatedTo !== undefined) input.relatedTo = relatedTo;
      if (createdBy !== undefined) input.createdBy = createdBy;
      if (actor !== undefined) input.actor = actor;
      if (wantsDirectApprove) input.approve = true;
      if (inScope !== undefined) input.inScope = inScope;

      return this.workEngine.createItem(input);
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  edit(request: WorkEditRequest): WorkItem {
    this.requireOwner("work/edit");
    const obj = requireObject(request, "work/edit");
    const itemId = normalizeNonEmptyString(obj.itemId, "work/edit.itemId");
    const patch: EditItemPatch = {};

    if (obj.title !== undefined) {
      patch.title = normalizeNonEmptyString(obj.title, "work/edit.title");
    }
    if (obj.why !== undefined) {
      if (typeof obj.why !== "string") {
        invalid("work/edit.why must be a string");
      }
      patch.why = obj.why;
    }
    if (obj.goal !== undefined) {
      if (typeof obj.goal !== "string") {
        invalid("work/edit.goal must be a string");
      }
      patch.goal = obj.goal;
    }
    if (obj.reviewPolicy !== undefined) {
      patch.reviewPolicy = normalizeNonEmptyString(
        obj.reviewPolicy,
        "work/edit.reviewPolicy",
      ) as ReviewPolicy;
    }
    if (obj.refs !== undefined) {
      if (!Array.isArray(obj.refs)) {
        invalid("work/edit.refs must be an array");
      }
      patch.refs = obj.refs as ItemRef[];
    }
    if (obj.tags !== undefined) {
      patch.tags = normalizeOptionalStringArray(obj.tags, "work/edit.tags") ?? [];
    }
    if (obj.priority !== undefined) {
      if (obj.priority === null) {
        patch.priority = null;
      } else {
        patch.priority = normalizeNonEmptyString(
          obj.priority,
          "work/edit.priority",
        ) as ItemPriority;
      }
    }
    if (obj.verification !== undefined) {
      if (!isRecord(obj.verification)) {
        invalid("work/edit.verification must be an object");
      }
      patch.verification = obj.verification as unknown as VerificationSpec;
    }
    if (obj.dependsOn !== undefined) {
      patch.dependsOn = normalizeOptionalStringArray(
        obj.dependsOn,
        "work/edit.dependsOn",
      ) ?? [];
    }
    if (obj.relatedTo !== undefined) {
      patch.relatedTo = normalizeOptionalStringArray(
        obj.relatedTo,
        "work/edit.relatedTo",
      ) ?? [];
    }
    if (obj.batchId !== undefined) {
      patch.batchId = normalizeNullableString(obj.batchId, "work/edit.batchId")
        ?? null;
    }
    if (obj.parentId !== undefined) {
      patch.parentId = normalizeNullableString(obj.parentId, "work/edit.parentId")
        ?? null;
    }

    try {
      return this.workEngine.editItem(itemId, patch);
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  approve(request: WorkApproveRequest): WorkItem {
    this.requireOwner("work/approve");
    const obj = requireObject(request, "work/approve");
    const itemId = normalizeNonEmptyString(
      obj.itemId,
      "work/approve.itemId",
    );
    const reason = normalizeOptionalString(
      obj.reason,
      "work/approve.reason",
    );
    try {
      return this.workEngine.decideItem(itemId, "approve", {
        principal: this.principal(),
        ...(reason === undefined ? {} : { reason }),
      });
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  defer(request: WorkDeferRequest): WorkItem {
    this.requireOwner("work/defer");
    const obj = requireObject(request, "work/defer");
    const itemId = normalizeNonEmptyString(obj.itemId, "work/defer.itemId");
    const reason = normalizeOptionalString(obj.reason, "work/defer.reason");
    try {
      return this.workEngine.decideItem(itemId, "defer", {
        principal: this.principal(),
        ...(reason === undefined ? {} : { reason }),
      });
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  drop(request: WorkDropRequest): WorkItem {
    this.requireOwner("work/drop");
    const obj = requireObject(request, "work/drop");
    const itemId = normalizeNonEmptyString(obj.itemId, "work/drop.itemId");
    const reason = normalizeOptionalString(obj.reason, "work/drop.reason");
    try {
      return this.workEngine.decideItem(itemId, "drop", {
        principal: this.principal(),
        ...(reason === undefined ? {} : { reason }),
      });
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  decide(request: WorkDecideRequest): WorkItem {
    this.requireOwner("work/decide");
    const obj = requireObject(request, "work/decide");
    const itemId = normalizeNonEmptyString(
      obj.itemId,
      "work/decide.itemId",
    );
    const decision = normalizeNonEmptyString(
      obj.decision,
      "work/decide.decision",
    );
    if (!VALID_ITEM_DECISIONS.has(decision)) {
      invalid(
        `work/decide.decision must be "approve", "defer", or "drop"`,
      );
    }
    const reason = normalizeOptionalString(
      obj.reason,
      "work/decide.reason",
    );
    try {
      return this.workEngine.decideItem(
        itemId,
        decision as ItemDecision,
        {
          principal: this.principal(),
          ...(reason === undefined ? {} : { reason }),
        },
      );
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  delete(request: WorkDeleteRequest): DeleteItemResult {
    this.requireOwner("work/delete");
    const obj = requireObject(request, "work/delete");
    const itemId = normalizeNonEmptyString(
      obj.itemId,
      "work/delete.itemId",
    );
    try {
      return this.workEngine.deleteItem(itemId, {
        principal: this.principal(),
      });
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  reopen(request: WorkReopenRequest): WorkItem {
    this.requireOwner("work/reopen");
    const obj = requireObject(request, "work/reopen");
    const itemId = normalizeNonEmptyString(
      obj.itemId,
      "work/reopen.itemId",
    );
    const reason = normalizeNonEmptyString(
      obj.reason,
      "work/reopen.reason",
    );
    const actor = normalizeOptionalString(obj.actor, "work/reopen.actor");
    try {
      return this.workEngine.reopenItem(itemId, {
        reason,
        principal: this.principal(),
        ...(actor === undefined ? {} : { actor }),
      });
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  review(request: WorkReviewRequest): ReviewDeliveryResult {
    this.requireOwner("work/review");
    const obj = requireObject(request, "work/review");
    const itemId = normalizeNonEmptyString(
      obj.itemId,
      "work/review.itemId",
    );
    const rawDecision = normalizeNonEmptyString(
      obj.decision,
      "work/review.decision",
    );
    let decision: DeliveryReviewDecision;
    if (rawDecision === "approve") {
      decision = "approve";
    } else if (
      rawDecision === "reject"
      || rawDecision === "request_changes"
    ) {
      decision = "reject";
    } else {
      invalid(
        `work/review.decision must be "approve", "reject", or "request_changes"`,
      );
    }
    const note = normalizeOptionalString(obj.note, "work/review.note");
    const reviewer = normalizeOptionalString(
      obj.reviewer,
      "work/review.reviewer",
    );
    try {
      return this.workEngine.reviewDelivery(itemId, {
        decision,
        principal: this.principal(),
        ...(note === undefined ? {} : { note }),
        ...(reviewer === undefined ? {} : { reviewer }),
      });
    } catch (error: unknown) {
      fail(error);
    }
  }

  // ---------------------------------------------------------------------------
  // Execution, handoff, delivery & split RPCs
  // ---------------------------------------------------------------------------

  @Remote
  start(request: WorkStartRequest): WorkItem {
    const obj = requireObject(request, "work/start");
    const itemId = normalizeNonEmptyString(obj.itemId, "work/start.itemId");
    const actor = normalizeOptionalString(obj.actor, "work/start.actor")
      ?? this.defaultActor();
    const sessionId = normalizeNullableString(
      obj.sessionId,
      "work/start.sessionId",
    );
    const ttlMs = normalizeOptionalPositiveInt(
      obj.ttlMs,
      "work/start.ttlMs",
    );
    const force = normalizeOptionalBoolean(obj.force, "work/start.force");
    if (force === true) {
      this.requireOwner("work/start:force");
    }
    try {
      return this.workEngine.startItem(itemId, {
        actor,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(ttlMs === undefined ? {} : { ttlMs }),
        ...(force === undefined ? {} : { force }),
      });
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  heartbeat(request: WorkHeartbeatRequest): WorkItem {
    const obj = requireObject(request, "work/heartbeat");
    const itemId = normalizeNonEmptyString(
      obj.itemId,
      "work/heartbeat.itemId",
    );
    const actor = normalizeOptionalString(obj.actor, "work/heartbeat.actor")
      ?? this.defaultActor();
    const sessionId = normalizeNullableString(
      obj.sessionId,
      "work/heartbeat.sessionId",
    );
    const ttlMs = normalizeOptionalPositiveInt(
      obj.ttlMs,
      "work/heartbeat.ttlMs",
    );
    try {
      return this.workEngine.heartbeat(itemId, {
        actor,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(ttlMs === undefined ? {} : { ttlMs }),
      });
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  release(request: WorkReleaseRequest): WorkItem {
    const obj = requireObject(request, "work/release");
    const itemId = normalizeNonEmptyString(
      obj.itemId,
      "work/release.itemId",
    );
    const actor = normalizeOptionalString(obj.actor, "work/release.actor");
    const force = normalizeOptionalBoolean(obj.force, "work/release.force");
    if (force === true) {
      this.requireOwner("work/release:force");
    }
    const effectiveActor = force === true ? actor : (actor ?? this.defaultActor());
    try {
      return this.workEngine.releaseItem(itemId, {
        ...(effectiveActor === undefined
          ? {}
          : { actor: effectiveActor }),
        ...(force === undefined ? {} : { force }),
      });
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  handoff(request: WorkHandoffRequest): HandoffEntry {
    const obj = requireObject(request, "work/handoff");
    const itemId = normalizeNonEmptyString(
      obj.itemId,
      "work/handoff.itemId",
    );
    const kind = (normalizeOptionalString(obj.kind, "work/handoff.kind")
      ?? "handoff") as HandoffKind;
    const actor = normalizeOptionalString(obj.actor, "work/handoff.actor")
      ?? this.defaultActor();
    const sessionId = normalizeNullableString(
      obj.sessionId,
      "work/handoff.sessionId",
    );
    const summary = normalizeNonEmptyString(
      obj.summary,
      "work/handoff.summary",
    );
    const decisions = normalizeOptionalStringArray(
      obj.decisions,
      "work/handoff.decisions",
    );
    const pitfalls = normalizeOptionalStringArray(
      obj.pitfalls,
      "work/handoff.pitfalls",
    );
    const nextStep = normalizeNullableString(
      obj.nextStep,
      "work/handoff.nextStep",
    );
    const changedPaths = normalizeOptionalStringArray(
      obj.changedPaths,
      "work/handoff.changedPaths",
    );
    const releaseLease = normalizeOptionalBoolean(
      obj.releaseLease,
      "work/handoff.releaseLease",
    );

    try {
      if (releaseLease === true && this.principal() !== "owner") {
        const existing = this.workEngine.getItem(itemId);
        if (
          existing !== null
          && existing.lease !== null
          && isLeaseActive(existing.lease, new Date().toISOString())
          && existing.lease.actor !== actor
        ) {
          throw new WorkError(
            "work/leased",
            `Item ${itemId} is leased by "${existing.lease.actor}", not "${actor}"`,
            { itemId, lease: existing.lease },
          );
        }
      }
      return this.workEngine.recordHandoff(itemId, {
        kind,
        actor,
        summary,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(decisions === undefined ? {} : { decisions }),
        ...(pitfalls === undefined ? {} : { pitfalls }),
        ...(nextStep === undefined ? {} : { nextStep }),
        ...(changedPaths === undefined ? {} : { changedPaths }),
        ...(releaseLease === undefined ? {} : { releaseLease }),
      });
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  plan(request: WorkPlanRequest): WorkItem {
    const obj = requireObject(request, "work/plan");
    const itemId = normalizeNonEmptyString(obj.itemId, "work/plan.itemId");
    const summary = normalizeNonEmptyString(
      obj.summary,
      "work/plan.summary",
    );
    if (!Array.isArray(obj.steps)) {
      invalid("work/plan.steps must be an array");
    }
    const expectedScope = normalizeOptionalStringArray(
      obj.expectedScope,
      "work/plan.expectedScope",
    );
    if (expectedScope === undefined) {
      invalid("work/plan.expectedScope must be an array of strings");
    }
    const estimatedSize = normalizeOptionalString(
      obj.estimatedSize,
      "work/plan.estimatedSize",
    );
    if (obj.verification !== undefined && !isRecord(obj.verification)) {
      invalid("work/plan.verification must be an object");
    }
    const updatedBy = normalizeOptionalString(obj.updatedBy, "work/plan.updatedBy")
      ?? this.defaultActor();

    try {
      return this.workEngine.updatePlan(itemId, {
        summary,
        steps: obj.steps as WorkPlanStep[],
        expectedScope,
        updatedBy,
        ...(estimatedSize === undefined
          ? {}
          : { estimatedSize: estimatedSize as EstimatedSize }),
        ...(obj.verification === undefined
          ? {}
          : {
            verification: obj.verification as unknown as VerificationSpec,
          }),
      });
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  async deliver(
    request: WorkDeliverRequest,
    signal: AbortSignal,
  ): Promise<DeliverItemResult> {
    const obj = requireObject(request, "work/deliver");
    const itemId = normalizeNonEmptyString(
      obj.itemId,
      "work/deliver.itemId",
    );
    const actor = normalizeOptionalString(obj.actor, "work/deliver.actor")
      ?? this.defaultActor();
    const sessionId = normalizeNullableString(
      obj.sessionId,
      "work/deliver.sessionId",
    );
    const summary = normalizeNonEmptyString(
      obj.summary,
      "work/deliver.summary",
    );
    const howToExperience = obj.howToExperience === undefined
      ? ""
      : typeof obj.howToExperience === "string"
      ? obj.howToExperience
      : invalid("work/deliver.howToExperience must be a string");

    let artifacts: DeliverArtifactInput[] | undefined;
    if (obj.artifacts !== undefined) {
      if (!Array.isArray(obj.artifacts)) {
        invalid("work/deliver.artifacts must be an array");
      }
      artifacts = obj.artifacts.map((entry, index) => {
        const art = requireObject(
          entry,
          `work/deliver.artifacts[${index}]`,
        );
        const name = normalizeNonEmptyString(
          art.name,
          `work/deliver.artifacts[${index}].name`,
        );
        const filePath = normalizeOptionalString(
          art.filePath,
          `work/deliver.artifacts[${index}].filePath`,
        );
        const mimeType = normalizeOptionalString(
          art.mimeType,
          `work/deliver.artifacts[${index}].mimeType`,
        );
        const hasBase64 = art.contentBase64 !== undefined;
        const hasContent = art.content !== undefined;
        if (hasBase64 && hasContent) {
          invalid(
            `work/deliver.artifacts[${index}] must not specify both content and contentBase64`,
          );
        }
        const mapped: DeliverArtifactInput = { name };
        if (filePath !== undefined) mapped.filePath = filePath;
        if (mimeType !== undefined) mapped.mimeType = mimeType;
        if (hasBase64) {
          mapped.content = decodeBase64Strict(
            art.contentBase64 as string,
            `work/deliver.artifacts[${index}].contentBase64`,
          );
        } else if (hasContent) {
          if (typeof art.content !== "string") {
            invalid(
              `work/deliver.artifacts[${index}].content must be a string`,
            );
          }
          mapped.content = art.content;
        }
        return mapped;
      });
    }

    if (
      obj.verificationOverride !== undefined
      && !isRecord(obj.verificationOverride)
    ) {
      invalid("work/deliver.verificationOverride must be an object");
    }

    try {
      if (
        artifacts !== undefined
        && artifacts.some((art) => art.filePath !== undefined)
      ) {
        const item = this.workEngine.getItem(itemId);
        if (item === null) {
          throw new WorkError(
            "work/not-found",
            `Work item "${itemId}" not found`,
            { itemId },
          );
        }
        for (let i = 0; i < artifacts.length; i += 1) {
          const art = artifacts[i];
          if (art?.filePath !== undefined) {
            art.filePath = await resolveContainedArtifactFilePath(
              this.workEngine,
              item,
              art.filePath,
              `work/deliver.artifacts[${i}].filePath`,
            );
          }
        }
      }
      const input: DeliverItemInput = {
        actor,
        summary,
        howToExperience,
        signal,
      };
      if (sessionId !== undefined) input.sessionId = sessionId;
      if (artifacts !== undefined) input.artifacts = artifacts;
      if (obj.verificationOverride !== undefined) {
        input.verificationOverride = obj.verificationOverride as unknown as VerificationSpec;
      }
      return await this.workEngine.deliverItem(itemId, input);
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  split(request: WorkSplitRequest): WorkItem[] {
    const obj = requireObject(request, "work/split");
    const goalId = normalizeNonEmptyString(obj.goalId, "work/split.goalId");
    if (!Array.isArray(obj.tasks) || obj.tasks.length === 0) {
      invalid("work/split.tasks must be a non-empty array");
    }
    const actor = normalizeOptionalString(obj.actor, "work/split.actor")
      ?? this.defaultActor();
    try {
      return this.workEngine.splitGoal(goalId, {
        tasks: obj.tasks as SplitGoalTaskInput[],
        actor,
        principal: this.principal(),
      });
    } catch (error: unknown) {
      fail(error);
    }
  }

  // ---------------------------------------------------------------------------
  // Batch, search, export & artifact RPCs
  // ---------------------------------------------------------------------------

  @Remote
  async batch(request: WorkBatchRequest): Promise<WorkBatchResponse> {
    const obj = requireObject(request, "work/batch");
    const action = normalizeNonEmptyString(obj.action, "work/batch.action");

    try {
      switch (action) {
        case "create": {
          this.requireOwner("work/batch:create");
          const selector = this.validateSpaceSelector(
            obj,
            "work/batch",
          );
          const space = await this.resolveSpaceFromSelector(selector);
          const title = normalizeNonEmptyString(
            obj.title,
            "work/batch.title",
          );
          const rationale = normalizeOptionalString(
            obj.rationale,
            "work/batch.rationale",
          );
          const sharedApproach = normalizeOptionalString(
            obj.sharedApproach,
            "work/batch.sharedApproach",
          );
          const itemIds = normalizeOptionalStringArray(
            obj.itemIds,
            "work/batch.itemIds",
          );
          const createdBy = normalizeOptionalString(
            obj.createdBy,
            "work/batch.createdBy",
          );
          const batch = this.workEngine.createBatch({
            spaceId: space.id,
            title,
            principal: this.principal(),
            ...(rationale === undefined ? {} : { rationale }),
            ...(sharedApproach === undefined
              ? {}
              : { sharedApproach }),
            ...(itemIds === undefined ? {} : { itemIds }),
            ...(createdBy === undefined ? {} : { createdBy }),
          });
          return { action: "create", batch };
        }

        case "suggest": {
          const selector = this.validateSpaceSelector(
            obj,
            "work/batch",
          );
          const space = await this.resolveSpaceFromSelector(selector);
          const title = normalizeNonEmptyString(
            obj.title,
            "work/batch.title",
          );
          const rationale = normalizeOptionalString(
            obj.rationale,
            "work/batch.rationale",
          ) ?? "";
          const sharedApproach = normalizeOptionalString(
            obj.sharedApproach,
            "work/batch.sharedApproach",
          ) ?? "";
          const itemIds = normalizeOptionalStringArray(
            obj.itemIds,
            "work/batch.itemIds",
          );
          const proposedBy = normalizeOptionalString(
            obj.proposedBy,
            "work/batch.proposedBy",
          ) ?? this.defaultActor();
          const batch = this.workEngine.suggestBatch({
            spaceId: space.id,
            title,
            rationale,
            sharedApproach,
            proposedBy,
            ...(itemIds === undefined ? {} : { itemIds }),
          });
          return { action: "suggest", batch };
        }

        case "decide": {
          this.requireOwner("work/batch:decide");
          const batchId = normalizeNonEmptyString(
            obj.batchId,
            "work/batch.batchId",
          );
          const decision = normalizeNonEmptyString(
            obj.decision,
            "work/batch.decision",
          );
          if (!VALID_BATCH_DECISIONS.has(decision)) {
            invalid(
              `work/batch.decision must be "accept", "dismiss", or "complete"`,
            );
          }
          const itemIds = normalizeOptionalStringArray(
            obj.itemIds,
            "work/batch.itemIds",
          );
          const batch = this.workEngine.decideBatch(
            batchId,
            decision as BatchDecision,
            {
              principal: this.principal(),
              ...(itemIds === undefined ? {} : { itemIds }),
            },
          );
          return { action: "decide", batch };
        }

        case "assign": {
          this.requireOwner("work/batch:assign");
          const batchId = normalizeNullableString(
            obj.batchId,
            "work/batch.batchId",
          );
          if (batchId === undefined) {
            invalid(
              "work/batch assign requires batchId (string or null)",
            );
          }
          const itemIds = normalizeOptionalStringArray(
            obj.itemIds,
            "work/batch.itemIds",
          );
          if (itemIds === undefined) {
            invalid("work/batch assign requires itemIds array");
          }
          const items = this.workEngine.assignBatch(itemIds, batchId);
          return { action: "assign", items };
        }

        case "list": {
          const selector = this.validateSpaceSelector(
            obj,
            "work/batch",
          );
          const spaceId = await this.resolveOptionalSpaceId(selector);
          const states = normalizeOptionalBatchStates(
            obj.states,
            "work/batch.states",
          );
          const batches = this.workEngine.listBatches(
            spaceId,
            states,
          );
          return { action: "list", batches };
        }

        case "get": {
          const batchId = normalizeNonEmptyString(
            obj.batchId,
            "work/batch.batchId",
          );
          return {
            action: "get",
            batch: this.workEngine.getBatch(batchId),
          };
        }

        default:
          invalid(`work/batch unsupported action "${action}"`);
      }
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  async search(request: WorkSearchRequest): Promise<SearchHit[]> {
    const obj = requireObject(request, "work/search");
    const selector = this.validateSpaceSelector(obj, "work/search");
    const queryText = normalizeNonEmptyString(
      obj.query,
      "work/search.query",
    );
    const states = normalizeOptionalItemStates(
      obj.states,
      "work/search.states",
    );
    const tags = normalizeOptionalStringArray(obj.tags, "work/search.tags");
    const createdAfter = normalizeOptionalString(
      obj.createdAfter,
      "work/search.createdAfter",
    );
    const createdBefore = normalizeOptionalString(
      obj.createdBefore,
      "work/search.createdBefore",
    );
    const limit = normalizeOptionalPositiveInt(
      obj.limit,
      "work/search.limit",
    );

    try {
      const spaceId = await this.resolveOptionalSpaceId(selector);
      const query: SearchQuery = { query: queryText };
      if (spaceId !== undefined) query.spaceId = spaceId;
      if (states !== undefined) query.states = states;
      if (tags !== undefined) query.tags = tags;
      if (createdAfter !== undefined) query.createdAfter = createdAfter;
      if (createdBefore !== undefined) {
        query.createdBefore = createdBefore;
      }
      if (limit !== undefined) query.limit = limit;
      return this.workEngine.search(query);
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  async export(request?: WorkExportRequest): Promise<WorkExportResponse> {
    const obj = request === undefined ? {} : requireObject(request, "work/export");
    const selector = this.validateSpaceSelector(obj, "work/export");
    const rawFormat = normalizeOptionalString(obj.format, "work/export.format") ?? "json";
    if (rawFormat !== "json" && rawFormat !== "markdown") {
      invalid(`work/export.format must be "json" or "markdown"`);
    }
    const format: SpaceExportFormat = rawFormat;

    try {
      const space = await this.resolveSpaceFromSelector(selector);
      const content = this.workEngine.exportSpace(space.id, format);
      return { spaceId: space.id, format, content };
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  async artifact(
    request: WorkArtifactRequest,
  ): Promise<WorkArtifactResponse> {
    const obj = requireObject(request, "work/artifact");
    const action = normalizeNonEmptyString(
      obj.action,
      "work/artifact.action",
    );

    try {
      switch (action) {
        case "put": {
          this.requireOwner("work/artifact:put");
          const itemId = normalizeNonEmptyString(
            obj.itemId,
            "work/artifact.itemId",
          );
          const item = this.workEngine.getItem(itemId);
          if (item === null) {
            throw new WorkError(
              "work/not-found",
              `Work item "${itemId}" not found`,
              { itemId },
            );
          }
          const deliveryId = normalizeNullableString(
            obj.deliveryId,
            "work/artifact.deliveryId",
          ) ?? null;
          if (deliveryId !== null) {
            const delivery = this.store.getDelivery(deliveryId);
            if (delivery === null || delivery.itemId !== itemId) {
              throw new WorkError(
                "work/not-found",
                `Delivery "${deliveryId}" not found for item "${itemId}"`,
                { itemId, deliveryId },
              );
            }
          }
          const name = normalizeNonEmptyString(
            obj.name,
            "work/artifact.name",
          );
          const filePath = normalizeOptionalString(
            obj.filePath,
            "work/artifact.filePath",
          );
          const mimeType = normalizeOptionalString(
            obj.mimeType,
            "work/artifact.mimeType",
          );
          const hasBase64 = obj.contentBase64 !== undefined;
          const hasText = obj.contentText !== undefined;
          const sourceCount = Number(filePath !== undefined)
            + Number(hasBase64)
            + Number(hasText);
          if (sourceCount !== 1) {
            invalid(
              "work/artifact put requires exactly one of filePath, contentBase64, or contentText",
            );
          }

          const artifactId = `art_${randomBytes(12).toString("hex")}`;
          const createdAt = new Date().toISOString();
          let record: ArtifactRecord;
          if (filePath !== undefined) {
            const resolvedFilePath = await resolveContainedArtifactFilePath(
              this.workEngine,
              item,
              filePath,
              "work/artifact.filePath",
            );
            record = await this.artifactStore.putFromFile({
              id: artifactId,
              itemId,
              deliveryId,
              name,
              sourcePath: resolvedFilePath,
              createdAt,
              ...(mimeType === undefined ? {} : { mimeType }),
            });
          } else {
            const bytes = hasBase64
              ? decodeBase64Strict(
                obj.contentBase64 as string,
                "work/artifact.contentBase64",
              )
              : typeof obj.contentText === "string"
              ? Buffer.from(obj.contentText, "utf8")
              : invalid(
                "work/artifact.contentText must be a string",
              );
            record = await this.artifactStore.putFromBuffer({
              id: artifactId,
              itemId,
              deliveryId,
              name,
              content: bytes,
              createdAt,
              ...(mimeType === undefined ? {} : { mimeType }),
            });
          }
          const saved = this.store.recordArtifact(record);
          return { action: "put", artifact: saved };
        }

        case "read": {
          const artifactId = normalizeNonEmptyString(
            obj.artifactId,
            "work/artifact.artifactId",
          );
          const { record, content } = await this.workEngine.readArtifact(artifactId);
          return {
            action: "read",
            artifact: record,
            contentBase64: Buffer.from(content).toString("base64"),
          };
        }

        case "list": {
          const itemId = normalizeOptionalString(
            obj.itemId,
            "work/artifact.itemId",
          );
          const deliveryId = normalizeOptionalString(
            obj.deliveryId,
            "work/artifact.deliveryId",
          );
          if (
            itemId !== undefined
            && this.workEngine.getItem(itemId) === null
          ) {
            throw new WorkError(
              "work/not-found",
              `Work item "${itemId}" not found`,
              { itemId },
            );
          }
          const artifacts = this.store.listArtifacts({
            ...(itemId === undefined ? {} : { itemId }),
            ...(deliveryId === undefined ? {} : { deliveryId }),
          });
          return { action: "list", artifacts };
        }

        default:
          invalid(`work/artifact unsupported action "${action}"`);
      }
    } catch (error: unknown) {
      fail(error);
    }
  }

  // ---------------------------------------------------------------------------
  // Live event stream
  // ---------------------------------------------------------------------------

  @Remote({ mode: "stream" })
  async *follow(
    request: WorkFollowRequest | undefined,
    signal: AbortSignal,
  ): AsyncIterable<WorkChangeEvent> {
    const obj = request === undefined ? {} : requireObject(request, "work/follow");
    const selector = this.validateSpaceSelector(obj, "work/follow");
    const afterSeq = normalizeOptionalNonNegativeInt(
      obj.afterSeq,
      "work/follow.afterSeq",
    );

    if (this.disposed || signal.aborted) {
      return;
    }

    let filterSpaceId: string | undefined;
    try {
      filterSpaceId = await this.resolveOptionalSpaceId(selector);
    } catch (error: unknown) {
      fail(error);
    }

    if (this.disposed || signal.aborted) {
      return;
    }

    const queue = new AsyncEventQueue<WorkChangeEvent>();
    const closeQueue = (): void => {
      queue.close();
    };
    this.activeStreams.add(closeQueue);

    // Subscribe before replaying persisted events so nothing committed between
    // the SQLite query and live subscription can be missed; deduplicate via seq.
    const unsubscribe = this.workEngine.onChange((event) => {
      if (
        filterSpaceId !== undefined
        && event.spaceId !== filterSpaceId
      ) {
        return;
      }
      queue.push(event);
    });

    const onAbort = (): void => {
      queue.close();
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      let lastYieldedSeq = afterSeq ?? -1;

      if (afterSeq !== undefined) {
        let backlog: WorkChangeEvent[];
        try {
          backlog = this.workEngine.listEventsAfter(
            afterSeq,
            filterSpaceId,
          );
        } catch (error: unknown) {
          fail(error);
        }
        for (const event of backlog) {
          if (signal.aborted || this.disposed) {
            return;
          }
          if (event.seq > lastYieldedSeq) {
            lastYieldedSeq = event.seq;
            yield event;
          }
        }
      }

      while (!signal.aborted && !this.disposed && !queue.isClosed) {
        while (queue.size > 0) {
          const event = queue.shift();
          if (event === undefined) break;
          if (event.seq <= lastYieldedSeq) continue;
          lastYieldedSeq = event.seq;
          yield event;
          if (signal.aborted || this.disposed) {
            return;
          }
        }
        await queue.wait(signal);
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      unsubscribe();
      queue.close();
      this.activeStreams.delete(closeQueue);
    }
  }
}
