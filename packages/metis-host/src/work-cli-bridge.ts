/**
 * Lightweight, zero-dsh Node CLI bridge for the Metis work ledger.
 *
 * Mirrors the `work/*` wire schemas of `WorkService` over a single-shot
 * stdin JSON -> stdout JSON protocol so the Rust CLI can share one wire
 * contract across online Host RPC and offline direct SQLite access.
 */

import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  type ArtifactRecord,
  type BatchDecision,
  type BatchState,
  type Clock,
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
  systemClock,
  type VerificationSpec,
  type WorkBatch,
  type WorkEngine,
  WorkError,
  type WorkItem,
  type WorkPlanStep,
} from "./work-core/index.js";

export interface BridgeInput {
  readonly stateRoot: string;
  readonly method: string;
  readonly request?: unknown;
}

export interface BridgeErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly details: Record<string, unknown>;
}

export type BridgeResponse<T = unknown> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: BridgeErrorPayload };

export interface BridgeOptions {
  readonly signal?: AbortSignal;
  readonly clock?: Clock;
}

interface WorkSpaceSelector {
  readonly spaceId?: string;
  readonly projectId?: string;
  readonly cwd?: string;
  readonly global?: boolean;
  readonly name?: string;
}

type WorkSpaceResponse =
  | { readonly action: "resolve"; readonly space: Space }
  | { readonly action: "list"; readonly spaces: readonly Space[] }
  | { readonly action: "get"; readonly space: Space | null };

interface WorkStatusResponse extends StatusOverview {
  readonly recentDone?: readonly ItemView[];
}

type WorkBatchResponse =
  | { readonly action: "create"; readonly batch: WorkBatch }
  | { readonly action: "suggest"; readonly batch: WorkBatch }
  | { readonly action: "decide"; readonly batch: WorkBatch }
  | { readonly action: "assign"; readonly items: readonly WorkItem[] }
  | { readonly action: "list"; readonly batches: readonly WorkBatch[] }
  | { readonly action: "get"; readonly batch: WorkBatch | null };

interface WorkExportResponse {
  readonly spaceId: string;
  readonly format: SpaceExportFormat;
  readonly content: string;
}

type WorkArtifactResponse =
  | { readonly action: "put"; readonly artifact: ArtifactRecord }
  | {
    readonly action: "read";
    readonly artifact: ArtifactRecord;
    readonly contentBase64: string;
  }
  | { readonly action: "list"; readonly artifacts: readonly ArtifactRecord[] };

const OWNER_PRINCIPAL: Principal = "owner";

const SUPPORTED_METHODS: ReadonlySet<string> = new Set([
  "space",
  "status",
  "list",
  "show",
  "add",
  "edit",
  "approve",
  "defer",
  "drop",
  "decide",
  "delete",
  "reopen",
  "review",
  "start",
  "heartbeat",
  "release",
  "handoff",
  "plan",
  "deliver",
  "split",
  "batch",
  "search",
  "export",
  "artifact",
]);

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

function invalid(message: string, details: Record<string, unknown> = {}): never {
  throw new WorkError("work/invalid-input", message, details);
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

function contained(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === ""
    || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

async function resolveContainedArtifactFilePath(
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
      { field, itemId: item.id, spaceId: space.id, filePath: rawFilePath },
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
          { field, itemId: item.id, spaceId: space.id, filePath: rawFilePath },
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
      { field, itemId: item.id, spaceId: space.id, filePath: rawFilePath },
      error instanceof Error ? { cause: error } : undefined,
    );
  }
  if (!contained(canonicalRoot, canonicalCandidate)) {
    throw new WorkError(
      "work/invalid-input",
      `${field} "${rawFilePath}" resolves outside space root "${canonicalRoot}"`,
      { field, itemId: item.id, spaceId: space.id, filePath: rawFilePath },
    );
  }
  return canonicalCandidate;
}

function validateSpaceSelector(raw: unknown, label: string): WorkSpaceSelector {
  if (raw === undefined) return {};
  const obj = requireObject(raw, label);
  const spaceId = normalizeOptionalString(obj.spaceId, `${label}.spaceId`);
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

function hasSpaceSelector(selector: WorkSpaceSelector | undefined): boolean {
  if (selector === undefined) return false;
  return (
    selector.spaceId !== undefined
    || selector.projectId !== undefined
    || selector.cwd !== undefined
    || selector.global === true
  );
}

async function resolveSpaceFromSelector(
  engine: WorkEngine,
  selector: WorkSpaceSelector,
): Promise<Space> {
  if (selector.spaceId !== undefined) {
    const existing = engine.getSpace(selector.spaceId);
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
    return await engine.resolveSpace(input);
  }

  if (selector.projectId !== undefined) {
    invalid(
      "projectId is not supported in the offline CLI bridge; pass spaceId, cwd, or global instead",
      { field: "projectId", projectId: selector.projectId },
    );
  }

  if (selector.cwd !== undefined) {
    const input: { path: string; name?: string } = { path: selector.cwd };
    if (selector.name !== undefined) input.name = selector.name;
    return await engine.resolveSpace(input);
  }

  const input: { global: true; name?: string } = { global: true };
  if (selector.name !== undefined) input.name = selector.name;
  return await engine.resolveSpace(input);
}

async function resolveOptionalSpaceId(
  engine: WorkEngine,
  selector: WorkSpaceSelector,
): Promise<string | undefined> {
  if (!hasSpaceSelector(selector)) {
    return undefined;
  }
  const space = await resolveSpaceFromSelector(engine, selector);
  return space.id;
}

interface DispatchContext {
  readonly engine: WorkEngine;
  readonly store: SqliteWorkStore;
  readonly artifactStore: FsArtifactStore;
  readonly clock: Clock;
  readonly signal: AbortSignal;
}

async function handleSpace(
  ctx: DispatchContext,
  request: unknown,
): Promise<WorkSpaceResponse> {
  const obj = request === undefined ? {} : requireObject(request, "work/space");
  const action = obj.action === undefined
    ? "resolve"
    : normalizeNonEmptyString(obj.action, "work/space.action");
  const selector = validateSpaceSelector(obj, "work/space");

  if (action === "list") {
    return { action: "list", spaces: ctx.engine.listSpaces() };
  }
  if (action === "get") {
    const spaceId = selector.spaceId
      ?? normalizeNonEmptyString(obj.spaceId, "work/space.spaceId");
    return { action: "get", space: ctx.engine.getSpace(spaceId) };
  }
  if (action === "resolve") {
    const space = await resolveSpaceFromSelector(ctx.engine, selector);
    return { action: "resolve", space };
  }
  invalid(`work/space unsupported action "${action}"`);
}

async function handleStatus(
  ctx: DispatchContext,
  request: unknown,
): Promise<WorkStatusResponse> {
  const obj = request === undefined ? {} : requireObject(request, "work/status");
  const selector = validateSpaceSelector(obj, "work/status");
  const recentDoneLimit = normalizeOptionalPositiveInt(
    obj.recentDoneLimit,
    "work/status.recentDoneLimit",
  );

  const space = await resolveSpaceFromSelector(ctx.engine, selector);
  const overview = ctx.engine.statusOverview(space.id);
  if (recentDoneLimit === undefined) {
    return overview;
  }
  return {
    ...overview,
    recentDone: ctx.engine.listRecentDone(space.id, recentDoneLimit),
  };
}

async function handleList(
  ctx: DispatchContext,
  request: unknown,
): Promise<ItemView[]> {
  const obj = request === undefined ? {} : requireObject(request, "work/list");
  const selector = validateSpaceSelector(obj, "work/list");
  const states = normalizeOptionalItemStates(obj.states, "work/list.states");
  const includeDone = normalizeOptionalBoolean(
    obj.includeDone,
    "work/list.includeDone",
  );
  const includeArchived = normalizeOptionalBoolean(
    obj.includeArchived,
    "work/list.includeArchived",
  );
  const parentId = normalizeNullableString(obj.parentId, "work/list.parentId");
  const batchId = normalizeNullableString(obj.batchId, "work/list.batchId");
  const kind = normalizeOptionalString(obj.kind, "work/list.kind");
  if (kind !== undefined && !VALID_ITEM_KINDS.has(kind)) {
    invalid(`work/list.kind must be "goal" or "task"`);
  }
  const limit = normalizeOptionalPositiveInt(obj.limit, "work/list.limit");

  const spaceId = await resolveOptionalSpaceId(ctx.engine, selector);
  const filter: EngineListItemsFilter = {};
  if (spaceId !== undefined) filter.spaceId = spaceId;
  if (states !== undefined) filter.states = states;
  if (includeDone !== undefined) filter.includeDone = includeDone;
  if (includeArchived !== undefined) filter.includeArchived = includeArchived;
  if (parentId !== undefined) filter.parentId = parentId;
  if (batchId !== undefined) filter.batchId = batchId;
  if (kind !== undefined) filter.kind = kind as ItemKind;

  const items = ctx.engine.listItems(filter);
  return limit !== undefined ? items.slice(0, limit) : items;
}

function handleShow(ctx: DispatchContext, request: unknown): ItemDetail {
  const obj = requireObject(request, "work/show");
  const itemId = normalizeNonEmptyString(obj.itemId, "work/show.itemId");
  return ctx.engine.getItemDetail(itemId);
}

async function handleAdd(
  ctx: DispatchContext,
  request: unknown,
): Promise<WorkItem> {
  const obj = requireObject(request, "work/add");
  const selector = validateSpaceSelector(obj, "work/add");
  const title = normalizeNonEmptyString(obj.title, "work/add.title");
  const kind = normalizeOptionalString(obj.kind, "work/add.kind");
  if (kind !== undefined && !VALID_ITEM_KINDS.has(kind)) {
    invalid(`work/add.kind must be "goal" or "task"`);
  }
  const parentId = normalizeNullableString(obj.parentId, "work/add.parentId");
  const batchId = normalizeNullableString(obj.batchId, "work/add.batchId");
  const why = normalizeOptionalString(obj.why, "work/add.why");
  const goal = normalizeOptionalString(obj.goal, "work/add.goal");
  const reviewPolicy = normalizeOptionalString(
    obj.reviewPolicy,
    "work/add.reviewPolicy",
  );
  const priority = normalizeOptionalString(obj.priority, "work/add.priority");
  const createdBy = normalizeOptionalString(
    obj.createdBy,
    "work/add.createdBy",
  );
  const actor = normalizeOptionalString(obj.actor, "work/add.actor");
  const approve = normalizeOptionalBoolean(obj.approve, "work/add.approve");
  const inScope = normalizeOptionalBoolean(obj.inScope, "work/add.inScope");
  const initialState = normalizeOptionalString(
    obj.initialState,
    "work/add.initialState",
  );
  if (initialState !== undefined && !VALID_ITEM_STATES.has(initialState)) {
    invalid(`work/add.initialState "${initialState}" is not a valid state`);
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

  const space = await resolveSpaceFromSelector(ctx.engine, selector);
  const input: CreateItemInput = {
    spaceId: space.id,
    title,
    principal: OWNER_PRINCIPAL,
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
  if (priority !== undefined) input.priority = priority as ItemPriority;
  if (obj.verification !== undefined) {
    input.verification = obj.verification as unknown as VerificationSpec;
  }
  if (dependsOn !== undefined) input.dependsOn = dependsOn;
  if (relatedTo !== undefined) input.relatedTo = relatedTo;
  if (createdBy !== undefined) input.createdBy = createdBy;
  if (actor !== undefined) input.actor = actor;
  if (wantsDirectApprove) input.approve = true;
  if (inScope !== undefined) input.inScope = inScope;

  return ctx.engine.createItem(input);
}

function handleEdit(ctx: DispatchContext, request: unknown): WorkItem {
  const obj = requireObject(request, "work/edit");
  const itemId = normalizeNonEmptyString(obj.itemId, "work/edit.itemId");
  const patch: EditItemPatch = {};

  if (obj.title !== undefined) {
    patch.title = normalizeNonEmptyString(obj.title, "work/edit.title");
  }
  if (obj.why !== undefined) {
    if (typeof obj.why !== "string") invalid("work/edit.why must be a string");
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
    if (!Array.isArray(obj.refs)) invalid("work/edit.refs must be an array");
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
    patch.batchId = normalizeNullableString(
      obj.batchId,
      "work/edit.batchId",
    ) ?? null;
  }
  if (obj.parentId !== undefined) {
    patch.parentId = normalizeNullableString(
      obj.parentId,
      "work/edit.parentId",
    ) ?? null;
  }

  return ctx.engine.editItem(itemId, patch);
}

function handleDecisionShortcut(
  ctx: DispatchContext,
  request: unknown,
  decision: ItemDecision,
): WorkItem {
  const label = `work/${decision}`;
  const obj = requireObject(request, label);
  const itemId = normalizeNonEmptyString(obj.itemId, `${label}.itemId`);
  const reason = normalizeOptionalString(obj.reason, `${label}.reason`);
  return ctx.engine.decideItem(itemId, decision, {
    principal: OWNER_PRINCIPAL,
    ...(reason === undefined ? {} : { reason }),
  });
}

function handleDecide(ctx: DispatchContext, request: unknown): WorkItem {
  const obj = requireObject(request, "work/decide");
  const itemId = normalizeNonEmptyString(obj.itemId, "work/decide.itemId");
  const decision = normalizeNonEmptyString(
    obj.decision,
    "work/decide.decision",
  );
  if (!VALID_ITEM_DECISIONS.has(decision)) {
    invalid(`work/decide.decision must be "approve", "defer", or "drop"`);
  }
  const reason = normalizeOptionalString(obj.reason, "work/decide.reason");
  return ctx.engine.decideItem(itemId, decision as ItemDecision, {
    principal: OWNER_PRINCIPAL,
    ...(reason === undefined ? {} : { reason }),
  });
}

function handleDelete(
  ctx: DispatchContext,
  request: unknown,
): DeleteItemResult {
  const obj = requireObject(request, "work/delete");
  const itemId = normalizeNonEmptyString(obj.itemId, "work/delete.itemId");
  return ctx.engine.deleteItem(itemId, { principal: OWNER_PRINCIPAL });
}

function handleReopen(ctx: DispatchContext, request: unknown): WorkItem {
  const obj = requireObject(request, "work/reopen");
  const itemId = normalizeNonEmptyString(obj.itemId, "work/reopen.itemId");
  const reason = normalizeNonEmptyString(obj.reason, "work/reopen.reason");
  const actor = normalizeOptionalString(obj.actor, "work/reopen.actor");
  return ctx.engine.reopenItem(itemId, {
    reason,
    principal: OWNER_PRINCIPAL,
    ...(actor === undefined ? {} : { actor }),
  });
}

function handleReview(
  ctx: DispatchContext,
  request: unknown,
): ReviewDeliveryResult {
  const obj = requireObject(request, "work/review");
  const itemId = normalizeNonEmptyString(obj.itemId, "work/review.itemId");
  const rawDecision = normalizeNonEmptyString(
    obj.decision,
    "work/review.decision",
  );
  let decision: DeliveryReviewDecision;
  if (rawDecision === "approve") {
    decision = "approve";
  } else if (rawDecision === "reject" || rawDecision === "request_changes") {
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
  return ctx.engine.reviewDelivery(itemId, {
    decision,
    principal: OWNER_PRINCIPAL,
    ...(note === undefined ? {} : { note }),
    ...(reviewer === undefined ? {} : { reviewer }),
  });
}

function handleStart(ctx: DispatchContext, request: unknown): WorkItem {
  const obj = requireObject(request, "work/start");
  const itemId = normalizeNonEmptyString(obj.itemId, "work/start.itemId");
  const actor = normalizeOptionalString(obj.actor, "work/start.actor")
    ?? OWNER_PRINCIPAL;
  const sessionId = normalizeNullableString(
    obj.sessionId,
    "work/start.sessionId",
  );
  const ttlMs = normalizeOptionalPositiveInt(obj.ttlMs, "work/start.ttlMs");
  const force = normalizeOptionalBoolean(obj.force, "work/start.force");
  return ctx.engine.startItem(itemId, {
    actor,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(force === undefined ? {} : { force }),
  });
}

function handleHeartbeat(ctx: DispatchContext, request: unknown): WorkItem {
  const obj = requireObject(request, "work/heartbeat");
  const itemId = normalizeNonEmptyString(obj.itemId, "work/heartbeat.itemId");
  const actor = normalizeOptionalString(obj.actor, "work/heartbeat.actor")
    ?? OWNER_PRINCIPAL;
  const sessionId = normalizeNullableString(
    obj.sessionId,
    "work/heartbeat.sessionId",
  );
  const ttlMs = normalizeOptionalPositiveInt(
    obj.ttlMs,
    "work/heartbeat.ttlMs",
  );
  return ctx.engine.heartbeat(itemId, {
    actor,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
  });
}

function handleRelease(ctx: DispatchContext, request: unknown): WorkItem {
  const obj = requireObject(request, "work/release");
  const itemId = normalizeNonEmptyString(obj.itemId, "work/release.itemId");
  const actor = normalizeOptionalString(obj.actor, "work/release.actor");
  const force = normalizeOptionalBoolean(obj.force, "work/release.force");
  const effectiveActor = force === true ? actor : (actor ?? OWNER_PRINCIPAL);
  return ctx.engine.releaseItem(itemId, {
    ...(effectiveActor === undefined ? {} : { actor: effectiveActor }),
    ...(force === undefined ? {} : { force }),
  });
}

function handleHandoff(ctx: DispatchContext, request: unknown): HandoffEntry {
  const obj = requireObject(request, "work/handoff");
  const itemId = normalizeNonEmptyString(obj.itemId, "work/handoff.itemId");
  const kind = (normalizeOptionalString(obj.kind, "work/handoff.kind")
    ?? "handoff") as HandoffKind;
  const actor = normalizeOptionalString(obj.actor, "work/handoff.actor")
    ?? OWNER_PRINCIPAL;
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

  return ctx.engine.recordHandoff(itemId, {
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
}

function handlePlan(ctx: DispatchContext, request: unknown): WorkItem {
  const obj = requireObject(request, "work/plan");
  const itemId = normalizeNonEmptyString(obj.itemId, "work/plan.itemId");
  const summary = normalizeNonEmptyString(obj.summary, "work/plan.summary");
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
  const updatedBy = normalizeOptionalString(
    obj.updatedBy,
    "work/plan.updatedBy",
  ) ?? OWNER_PRINCIPAL;

  return ctx.engine.updatePlan(itemId, {
    summary,
    steps: obj.steps as WorkPlanStep[],
    expectedScope,
    updatedBy,
    ...(estimatedSize === undefined
      ? {}
      : { estimatedSize: estimatedSize as EstimatedSize }),
    ...(obj.verification === undefined
      ? {}
      : { verification: obj.verification as unknown as VerificationSpec }),
  });
}

async function handleDeliver(
  ctx: DispatchContext,
  request: unknown,
): Promise<DeliverItemResult> {
  const obj = requireObject(request, "work/deliver");
  const itemId = normalizeNonEmptyString(obj.itemId, "work/deliver.itemId");
  const actor = normalizeOptionalString(obj.actor, "work/deliver.actor")
    ?? OWNER_PRINCIPAL;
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
      const art = requireObject(entry, `work/deliver.artifacts[${index}]`);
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
          invalid(`work/deliver.artifacts[${index}].content must be a string`);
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

  if (artifacts !== undefined && artifacts.some((art) => art.filePath !== undefined)) {
    const item = ctx.engine.getItem(itemId);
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
          ctx.engine,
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
    signal: ctx.signal,
  };
  if (sessionId !== undefined) input.sessionId = sessionId;
  if (artifacts !== undefined) input.artifacts = artifacts;
  if (obj.verificationOverride !== undefined) {
    input.verificationOverride = obj.verificationOverride as unknown as VerificationSpec;
  }
  return await ctx.engine.deliverItem(itemId, input);
}

function handleSplit(ctx: DispatchContext, request: unknown): WorkItem[] {
  const obj = requireObject(request, "work/split");
  const goalId = normalizeNonEmptyString(obj.goalId, "work/split.goalId");
  if (!Array.isArray(obj.tasks) || obj.tasks.length === 0) {
    invalid("work/split.tasks must be a non-empty array");
  }
  const actor = normalizeOptionalString(obj.actor, "work/split.actor")
    ?? OWNER_PRINCIPAL;
  return ctx.engine.splitGoal(goalId, {
    tasks: obj.tasks as SplitGoalTaskInput[],
    actor,
    principal: OWNER_PRINCIPAL,
  });
}

async function handleBatch(
  ctx: DispatchContext,
  request: unknown,
): Promise<WorkBatchResponse> {
  const obj = requireObject(request, "work/batch");
  const action = normalizeNonEmptyString(obj.action, "work/batch.action");

  switch (action) {
    case "create": {
      const selector = validateSpaceSelector(obj, "work/batch");
      const space = await resolveSpaceFromSelector(ctx.engine, selector);
      const title = normalizeNonEmptyString(obj.title, "work/batch.title");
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
      const batch = ctx.engine.createBatch({
        spaceId: space.id,
        title,
        principal: OWNER_PRINCIPAL,
        ...(rationale === undefined ? {} : { rationale }),
        ...(sharedApproach === undefined ? {} : { sharedApproach }),
        ...(itemIds === undefined ? {} : { itemIds }),
        ...(createdBy === undefined ? {} : { createdBy }),
      });
      return { action: "create", batch };
    }

    case "suggest": {
      const selector = validateSpaceSelector(obj, "work/batch");
      const space = await resolveSpaceFromSelector(ctx.engine, selector);
      const title = normalizeNonEmptyString(obj.title, "work/batch.title");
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
      ) ?? OWNER_PRINCIPAL;
      const batch = ctx.engine.suggestBatch({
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
      const batch = ctx.engine.decideBatch(batchId, decision as BatchDecision, {
        principal: OWNER_PRINCIPAL,
        ...(itemIds === undefined ? {} : { itemIds }),
      });
      return { action: "decide", batch };
    }

    case "assign": {
      const batchId = normalizeNullableString(
        obj.batchId,
        "work/batch.batchId",
      );
      if (batchId === undefined) {
        invalid("work/batch assign requires batchId (string or null)");
      }
      const itemIds = normalizeOptionalStringArray(
        obj.itemIds,
        "work/batch.itemIds",
      );
      if (itemIds === undefined) {
        invalid("work/batch assign requires itemIds array");
      }
      const items = ctx.engine.assignBatch(itemIds, batchId);
      return { action: "assign", items };
    }

    case "list": {
      const selector = validateSpaceSelector(obj, "work/batch");
      const spaceId = await resolveOptionalSpaceId(ctx.engine, selector);
      const states = normalizeOptionalBatchStates(
        obj.states,
        "work/batch.states",
      );
      const batches = ctx.engine.listBatches(spaceId, states);
      return { action: "list", batches };
    }

    case "get": {
      const batchId = normalizeNonEmptyString(
        obj.batchId,
        "work/batch.batchId",
      );
      return { action: "get", batch: ctx.engine.getBatch(batchId) };
    }

    default:
      invalid(`work/batch unsupported action "${action}"`);
  }
}

async function handleSearch(
  ctx: DispatchContext,
  request: unknown,
): Promise<SearchHit[]> {
  const obj = requireObject(request, "work/search");
  const selector = validateSpaceSelector(obj, "work/search");
  const queryText = normalizeNonEmptyString(obj.query, "work/search.query");
  const states = normalizeOptionalItemStates(obj.states, "work/search.states");
  const tags = normalizeOptionalStringArray(obj.tags, "work/search.tags");
  const createdAfter = normalizeOptionalString(
    obj.createdAfter,
    "work/search.createdAfter",
  );
  const createdBefore = normalizeOptionalString(
    obj.createdBefore,
    "work/search.createdBefore",
  );
  const limit = normalizeOptionalPositiveInt(obj.limit, "work/search.limit");

  const spaceId = await resolveOptionalSpaceId(ctx.engine, selector);
  const query: SearchQuery = { query: queryText };
  if (spaceId !== undefined) query.spaceId = spaceId;
  if (states !== undefined) query.states = states;
  if (tags !== undefined) query.tags = tags;
  if (createdAfter !== undefined) query.createdAfter = createdAfter;
  if (createdBefore !== undefined) query.createdBefore = createdBefore;
  if (limit !== undefined) query.limit = limit;
  return ctx.engine.search(query);
}

async function handleExport(
  ctx: DispatchContext,
  request: unknown,
): Promise<WorkExportResponse> {
  const obj = request === undefined ? {} : requireObject(request, "work/export");
  const selector = validateSpaceSelector(obj, "work/export");
  const rawFormat = normalizeOptionalString(
    obj.format,
    "work/export.format",
  ) ?? "json";
  if (rawFormat !== "json" && rawFormat !== "markdown") {
    invalid(`work/export.format must be "json" or "markdown"`);
  }
  const format: SpaceExportFormat = rawFormat;

  const space = await resolveSpaceFromSelector(ctx.engine, selector);
  const content = ctx.engine.exportSpace(space.id, format);
  return { spaceId: space.id, format, content };
}

async function handleArtifact(
  ctx: DispatchContext,
  request: unknown,
): Promise<WorkArtifactResponse> {
  const obj = requireObject(request, "work/artifact");
  const action = normalizeNonEmptyString(obj.action, "work/artifact.action");

  switch (action) {
    case "put": {
      const itemId = normalizeNonEmptyString(
        obj.itemId,
        "work/artifact.itemId",
      );
      const item = ctx.engine.getItem(itemId);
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
        const delivery = ctx.store.getDelivery(deliveryId);
        if (delivery === null || delivery.itemId !== itemId) {
          throw new WorkError(
            "work/not-found",
            `Delivery "${deliveryId}" not found for item "${itemId}"`,
            { itemId, deliveryId },
          );
        }
      }
      const name = normalizeNonEmptyString(obj.name, "work/artifact.name");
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
      const createdAt = ctx.clock.nowIso();
      let record: ArtifactRecord;
      if (filePath !== undefined) {
        const resolvedFilePath = await resolveContainedArtifactFilePath(
          ctx.engine,
          item,
          filePath,
          "work/artifact.filePath",
        );
        record = await ctx.artifactStore.putFromFile({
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
          : invalid("work/artifact.contentText must be a string");
        record = await ctx.artifactStore.putFromBuffer({
          id: artifactId,
          itemId,
          deliveryId,
          name,
          content: bytes,
          createdAt,
          ...(mimeType === undefined ? {} : { mimeType }),
        });
      }
      const saved = ctx.store.recordArtifact(record);
      return { action: "put", artifact: saved };
    }

    case "read": {
      const artifactId = normalizeNonEmptyString(
        obj.artifactId,
        "work/artifact.artifactId",
      );
      const { record, content } = await ctx.engine.readArtifact(artifactId);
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
      if (itemId !== undefined && ctx.engine.getItem(itemId) === null) {
        throw new WorkError(
          "work/not-found",
          `Work item "${itemId}" not found`,
          { itemId },
        );
      }
      const artifacts = ctx.store.listArtifacts({
        ...(itemId === undefined ? {} : { itemId }),
        ...(deliveryId === undefined ? {} : { deliveryId }),
      });
      return { action: "list", artifacts };
    }

    default:
      invalid(`work/artifact unsupported action "${action}"`);
  }
}

async function dispatchMethod(
  ctx: DispatchContext,
  method: string,
  request: unknown,
): Promise<unknown> {
  switch (method) {
    case "space":
      return await handleSpace(ctx, request);
    case "status":
      return await handleStatus(ctx, request);
    case "list":
      return await handleList(ctx, request);
    case "show":
      return handleShow(ctx, request);
    case "add":
      return await handleAdd(ctx, request);
    case "edit":
      return handleEdit(ctx, request);
    case "approve":
      return handleDecisionShortcut(ctx, request, "approve");
    case "defer":
      return handleDecisionShortcut(ctx, request, "defer");
    case "drop":
      return handleDecisionShortcut(ctx, request, "drop");
    case "decide":
      return handleDecide(ctx, request);
    case "delete":
      return handleDelete(ctx, request);
    case "reopen":
      return handleReopen(ctx, request);
    case "review":
      return handleReview(ctx, request);
    case "start":
      return handleStart(ctx, request);
    case "heartbeat":
      return handleHeartbeat(ctx, request);
    case "release":
      return handleRelease(ctx, request);
    case "handoff":
      return handleHandoff(ctx, request);
    case "plan":
      return handlePlan(ctx, request);
    case "deliver":
      return await handleDeliver(ctx, request);
    case "split":
      return handleSplit(ctx, request);
    case "batch":
      return await handleBatch(ctx, request);
    case "search":
      return await handleSearch(ctx, request);
    case "export":
      return await handleExport(ctx, request);
    case "artifact":
      return await handleArtifact(ctx, request);
    default:
      invalid(`Unsupported work bridge method "${method}"`, { method });
  }
}

function toErrorResponse(error: unknown): BridgeResponse {
  if (error instanceof WorkError) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        details: error.details ?? {},
      },
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    ok: false,
    error: {
      code: "work/storage-error",
      message,
      details: {},
    },
  };
}

export async function handleBridgeRequest(
  input: BridgeInput,
  options?: BridgeOptions,
): Promise<BridgeResponse> {
  try {
    const obj = requireObject(input, "bridge");
    const stateRoot = normalizeNonEmptyString(
      obj.stateRoot,
      "bridge.stateRoot",
    );
    const rawMethod = normalizeNonEmptyString(obj.method, "bridge.method");
    const method = rawMethod.startsWith("work/")
      ? rawMethod.slice("work/".length)
      : rawMethod;
    if (!SUPPORTED_METHODS.has(method)) {
      invalid(`Unsupported work bridge method "${rawMethod}"`, {
        method: rawMethod,
      });
    }

    const clock = options?.clock ?? systemClock;
    const signal = options?.signal ?? new AbortController().signal;
    const workDir = join(stateRoot, "work");
    const store = new SqliteWorkStore(join(workDir, "ledger.db"));
    let engine: WorkEngine | undefined;
    try {
      const artifactStore = new FsArtifactStore(join(workDir, "artifacts"));
      engine = openWorkEngine({
        stateRoot,
        store,
        artifacts: artifactStore,
        clock,
      });
      const value = await dispatchMethod(
        { engine, store, artifactStore, clock, signal },
        method,
        obj.request,
      );
      return { ok: true, value };
    } finally {
      if (engine !== undefined) {
        engine.close();
      } else {
        store.close();
      }
    }
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (typeof entry !== "string" || entry.length === 0) {
    return false;
  }
  try {
    const entryUrl = pathToFileURL(realpathSync(resolve(entry))).href;
    const selfUrl = pathToFileURL(
      realpathSync(fileURLToPath(import.meta.url)),
    ).href;
    return entryUrl === selfUrl;
  } catch {
    try {
      return pathToFileURL(resolve(entry)).href === import.meta.url;
    } catch {
      return false;
    }
  }
}

async function runCli(): Promise<void> {
  const abortController = new AbortController();
  const onSignal = (): void => {
    abortController.abort();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const raw = await readStdinText();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      const response: BridgeResponse = {
        ok: false,
        error: {
          code: "work/invalid-input",
          message: `Invalid JSON input on stdin: ${message}`,
          details: {},
        },
      };
      process.stdout.write(`${JSON.stringify(response)}\n`);
      return;
    }

    const response = await handleBridgeRequest(parsed as BridgeInput, {
      signal: abortController.signal,
    });
    process.stdout.write(`${JSON.stringify(response)}\n`);
  } catch (error: unknown) {
    const response = toErrorResponse(error);
    process.stdout.write(`${JSON.stringify(response)}\n`);
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

if (isMainModule()) {
  await runCli();
}
