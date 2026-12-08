/**
 * d-sh Work plugin: registers the 9 agent-facing Work tools, injects the
 * concise static work contract and dynamic active-item context, and records
 * zero-token `turn_trace` handoffs on `turn/end` against the shared
 * `WorkEngine` owned by `WorkService`.
 */

import { randomUUID } from "node:crypto";

import type { Context } from "@deepseek-ai/cordis";

import {
  type CreateItemInput,
  type DeliverArtifactInput,
  type DeliverItemInput,
  type EngineListItemsFilter,
  type EstimatedSize,
  GLOBAL_SPACE_ID,
  isLeaseActive,
  type ItemKind,
  type ItemPriority,
  type ItemRef,
  type ItemRefKind,
  type ItemState,
  type ItemView,
  type ReviewPolicy,
  type SearchQuery,
  type Space,
  type SplitGoalTaskInput,
  type UpdatePlanInput,
  type VerificationSpec,
  type WorkEngine,
  WorkError,
  type WorkItem,
  type WorkPlan,
  type WorkPlanStep,
} from "./work-core/index.js";
import { resolveContainedArtifactFilePath, type WorkService } from "./work.js";

// ---------------------------------------------------------------------------
// Public constants & exports
// ---------------------------------------------------------------------------

export const AGENT_WORK_TOOL_NAMES = [
  "work_list",
  "work_get",
  "work_search",
  "work_propose",
  "work_start",
  "work_handoff",
  "work_deliver",
  "work_split",
  "work_batch_suggest",
] as const;

export type AgentWorkToolName = (typeof AGENT_WORK_TOOL_NAMES)[number];

export const WORK_CONTRACT_SECTION_NAME = "metis-work-contract";

// Placed alongside other built-in tool guidance (around TOOL_GOAL = 2400).
const WORK_CONTRACT_SECTION_ORDER = 2450;

export const WORK_AGENT_CONTRACT = [
  "# Work Ledger",
  "",
  "Use the 9 Work tools to coordinate durable work across sessions:",
  "- Inspect: `work_list` (active items & status), `work_get` (full Intent/Plan/Handoff/Delivery/children), `work_search` (FTS5 over active and historical items).",
  "- Plan & propose: `work_propose` (propose a Goal or Task), `work_split` (break a Goal into child Tasks), `work_batch_suggest` (suggest a lateral Batch for owner review).",
  "- Execute & deliver: `work_start` (claim a ready `todo` item and record/update its execution-time Plan), `work_handoff` (checkpoint decisions, pitfalls, nextStep, and Plan), `work_deliver` (submit completed work with verification).",
  "",
  "Rules:",
  "- Hierarchy is capped at two levels: top-level `goal` -> leaf `task` (or standalone `task`).",
  "- Owner triage and approval are never bypassed: top-level proposals enter `inbox`; child tasks under an approved Goal inherit `todo` unless marked `outOfScope: true`.",
  "- Author or refine the execution `plan` (scope, steps, verification) when starting or handing off work.",
  "- On `work_deliver`, always include a concise `summary` and actionable `howToExperience` steps so the owner can immediately experience or verify the outcome.",
  "- When investigating a bug, regression, or follow-up, search prior cards first with `work_search` and inspect relevant deliveries/handoffs with `work_get` before deciding or proposing follow-up work.",
].join("\n");

// ---------------------------------------------------------------------------
// Local minimal structural types for Cordis / d-sh services & events
// ---------------------------------------------------------------------------

type JsonSchemaScalar = string | number | boolean | null;
type JsonSchemaType =
  | "object"
  | "array"
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "null";

interface JsonSchemaNode {
  type?: JsonSchemaType;
  oneOf?: JsonSchemaNode[];
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  additionalProperties?: boolean;
  items?: JsonSchemaNode;
  enum?: JsonSchemaScalar[];
  const?: JsonSchemaScalar;
  description?: string;
  title?: string;
  default?: unknown;
  examples?: unknown;
}

interface TextContentBlock {
  readonly type: "text";
  readonly text: string;
}

interface RuntimeSessionHeader {
  readonly cwd?: string;
}

interface RuntimeSession {
  readonly id: string;
  readonly header?: RuntimeSessionHeader;
}

interface RuntimeAgent {
  readonly id?: string;
  readonly session?: RuntimeSession;
}

interface RuntimeToolRunContext {
  readonly agent?: RuntimeAgent;
  readonly signal?: AbortSignal;
}

interface RuntimeToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonSchemaNode;
  readonly output: {
    readonly schema: JsonSchemaNode;
    render(args: unknown, value: unknown): TextContentBlock[];
  };
  execute(args: unknown, exec: RuntimeToolRunContext): Promise<unknown>;
  isConcurrencySafe?(args: unknown): boolean;
}

interface RuntimeToolsService {
  register(definition: RuntimeToolDefinition): () => void;
}

interface RuntimeSystemPromptService {
  section(section: {
    readonly name: string;
    readonly order: number;
    readonly text: string;
    readonly interpolate?: boolean;
  }): () => void;
}

interface RuntimeWorkingDirectoryService {
  get?(session: RuntimeSession): string;
}

interface RuntimeUserMessage {
  readonly id: string;
  readonly role: "user";
  readonly content: readonly TextContentBlock[];
  readonly source: {
    readonly kind: string;
    readonly form?: "snapshot";
    readonly sections?: readonly { readonly name: string; readonly text: string }[];
  };
}

type RuntimePreStepDecision =
  | { readonly kind: "reject" }
  | {
    readonly kind: "enter";
    readonly messages: RuntimeUserMessage[];
    readonly startsRequestSeries?: true;
  };

interface RuntimePreStepPayload {
  readonly agent?: RuntimeAgent;
  readonly messages: RuntimeUserMessage[];
  readonly turn: number;
  readonly step: number;
  readonly signal?: AbortSignal;
}

interface RuntimeSessionEvent {
  readonly type?: string;
  readonly data?: unknown;
}

type RuntimeContext = Context & {
  metisWork?: WorkService;
  tools?: RuntimeToolsService;
  systemPrompt?: RuntimeSystemPromptService;
  workingDirectory?: RuntimeWorkingDirectoryService;
  on(event: string, listener: (...args: any[]) => any): () => boolean;
};

// ---------------------------------------------------------------------------
// Constants & validation helpers
// ---------------------------------------------------------------------------

const VALID_ITEM_STATES: ReadonlySet<ItemState> = new Set([
  "inbox",
  "todo",
  "in_progress",
  "review",
  "done",
  "deferred",
  "dropped",
]);

const VALID_ITEM_KINDS: ReadonlySet<ItemKind> = new Set(["goal", "task"]);
const VALID_REVIEW_POLICIES: ReadonlySet<ReviewPolicy> = new Set([
  "auto",
  "human",
]);
const VALID_PRIORITIES: ReadonlySet<ItemPriority> = new Set([
  "p0",
  "p1",
  "p2",
  "p3",
]);
const VALID_REF_KINDS: ReadonlySet<ItemRefKind> = new Set([
  "file",
  "doc",
  "url",
  "item",
  "commit",
]);
const VALID_ESTIMATED_SIZES: ReadonlySet<EstimatedSize> = new Set([
  "small",
  "medium",
  "large",
]);

const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 100;
const MAX_TURN_BUFFERS = 256;
const MAX_TRACE_PATHS = 20;
const MAX_TRACE_SNIPPET_CHARS = 240;
const MAX_CONTEXT_FINGERPRINTS = 512;

function invalidArg(message: string): never {
  throw new Error(`work/invalid-input: ${message}`);
}

function formatError(error: unknown): Error {
  if (error instanceof WorkError) {
    return new Error(`${error.code}: ${error.message}`);
  }
  if (error instanceof Error) {
    return error;
  }
  return new Error(String(error));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireObjectArgs(raw: unknown, toolName: string): Record<string, unknown> {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (!isRecord(raw)) {
    invalidArg(`${toolName} arguments must be a JSON object`);
  }
  return raw;
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      invalidArg(`${context} contains unknown property "${key}"`);
    }
  }
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    invalidArg(`${field} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    invalidArg(`${field} must not be empty`);
  }
  return trimmed;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    invalidArg(`${field} must be a string`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optionalRawString(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    invalidArg(`${field} must be a string`);
  }
  return value;
}

function optionalNullableString(
  value: unknown,
  field: string,
): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value !== "string") {
    invalidArg(`${field} must be a string or null`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    invalidArg(`${field} must be a boolean`);
  }
  return value;
}

function optionalBoundedInt(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    invalidArg(`${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function optionalStringArray(
  value: unknown,
  field: string,
): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    invalidArg(`${field} must be an array of strings`);
  }
  const result: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (typeof entry !== "string") {
      invalidArg(`${field}[${i}] must be a string`);
    }
    const trimmed = entry.trim();
    if (trimmed.length > 0) {
      result.push(trimmed);
    }
  }
  return result;
}

function optionalIntArray(value: unknown, field: string): number[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    invalidArg(`${field} must be an array of integers`);
  }
  const result: number[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 0) {
      invalidArg(`${field}[${i}] must be a non-negative integer`);
    }
    result.push(entry);
  }
  return result;
}

function optionalItemStates(
  value: unknown,
  field: string,
): ItemState[] | undefined {
  const list = optionalStringArray(value, field);
  if (list === undefined) {
    return undefined;
  }
  for (const state of list) {
    if (!VALID_ITEM_STATES.has(state as ItemState)) {
      invalidArg(`Invalid state "${state}" in ${field}`);
    }
  }
  return list as ItemState[];
}

function optionalItemKind(value: unknown, field: string): ItemKind | undefined {
  const kind = optionalString(value, field);
  if (kind === undefined) {
    return undefined;
  }
  if (!VALID_ITEM_KINDS.has(kind as ItemKind)) {
    invalidArg(`${field} must be "goal" or "task"`);
  }
  return kind as ItemKind;
}

function optionalReviewPolicy(
  value: unknown,
  field: string,
): ReviewPolicy | undefined {
  const policy = optionalString(value, field);
  if (policy === undefined) {
    return undefined;
  }
  if (!VALID_REVIEW_POLICIES.has(policy as ReviewPolicy)) {
    invalidArg(`${field} must be "auto" or "human"`);
  }
  return policy as ReviewPolicy;
}

function optionalPriority(
  value: unknown,
  field: string,
): ItemPriority | undefined {
  const priority = optionalString(value, field);
  if (priority === undefined) {
    return undefined;
  }
  if (!VALID_PRIORITIES.has(priority as ItemPriority)) {
    invalidArg(`${field} must be one of p0, p1, p2, p3`);
  }
  return priority as ItemPriority;
}

function optionalRefs(value: unknown, field: string): ItemRef[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    invalidArg(`${field} must be an array of ref objects`);
  }
  const refs: ItemRef[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (!isRecord(entry)) {
      invalidArg(`${field}[${i}] must be an object`);
    }
    assertAllowedKeys(entry, new Set(["kind", "target", "label"]), `${field}[${i}]`);
    const kind = requireNonEmptyString(entry.kind, `${field}[${i}].kind`);
    if (!VALID_REF_KINDS.has(kind as ItemRefKind)) {
      invalidArg(`${field}[${i}].kind must be one of file, doc, url, item, commit`);
    }
    const target = requireNonEmptyString(entry.target, `${field}[${i}].target`);
    const label = optionalString(entry.label, `${field}[${i}].label`);
    const ref: ItemRef = { kind: kind as ItemRefKind, target };
    if (label !== undefined) {
      ref.label = label;
    }
    refs.push(ref);
  }
  return refs;
}

function optionalVerificationSpec(
  value: unknown,
  field: string,
): VerificationSpec | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    invalidArg(`${field} must be an object`);
  }
  const kind = requireNonEmptyString(value.kind, `${field}.kind`);
  switch (kind) {
    case "none":
      assertAllowedKeys(value, new Set(["kind"]), field);
      return { kind: "none" };
    case "artifact": {
      assertAllowedKeys(
        value,
        new Set(["kind", "requiredNames", "minCount"]),
        field,
      );
      const spec: Extract<VerificationSpec, { kind: "artifact" }> = {
        kind: "artifact",
      };
      const requiredNames = optionalStringArray(
        value.requiredNames,
        `${field}.requiredNames`,
      );
      if (requiredNames !== undefined) {
        spec.requiredNames = requiredNames;
      }
      const minCount = optionalBoundedInt(
        value.minCount,
        `${field}.minCount`,
        0,
        10_000,
      );
      if (minCount !== undefined) {
        spec.minCount = minCount;
      }
      return spec;
    }
    case "command": {
      assertAllowedKeys(value, new Set(["kind", "run", "cwd", "timeoutSec"]), field);
      const run = requireNonEmptyString(value.run, `${field}.run`);
      const spec: Extract<VerificationSpec, { kind: "command" }> = {
        kind: "command",
        run,
      };
      const cwd = optionalString(value.cwd, `${field}.cwd`);
      if (cwd !== undefined) {
        spec.cwd = cwd;
      }
      if (value.timeoutSec !== undefined) {
        if (
          typeof value.timeoutSec !== "number"
          || !Number.isFinite(value.timeoutSec)
          || value.timeoutSec <= 0
        ) {
          invalidArg(`${field}.timeoutSec must be a positive finite number`);
        }
        spec.timeoutSec = value.timeoutSec;
      }
      return spec;
    }
    case "git": {
      assertAllowedKeys(
        value,
        new Set(["kind", "command", "timeoutSec", "isolated", "allowDirty"]),
        field,
      );
      const spec: Extract<VerificationSpec, { kind: "git" }> = { kind: "git" };
      const command = optionalString(value.command, `${field}.command`);
      if (command !== undefined) {
        spec.command = command;
      }
      if (value.timeoutSec !== undefined) {
        if (
          typeof value.timeoutSec !== "number"
          || !Number.isFinite(value.timeoutSec)
          || value.timeoutSec <= 0
        ) {
          invalidArg(`${field}.timeoutSec must be a positive finite number`);
        }
        spec.timeoutSec = value.timeoutSec;
      }
      const isolated = optionalBoolean(value.isolated, `${field}.isolated`);
      if (isolated !== undefined) {
        spec.isolated = isolated;
      }
      const allowDirty = optionalBoolean(value.allowDirty, `${field}.allowDirty`);
      if (allowDirty !== undefined) {
        spec.allowDirty = allowDirty;
      }
      return spec;
    }
    default:
      invalidArg(`${field}.kind must be one of none, artifact, command, git`);
  }
}

interface ToolPlanInput {
  summary?: string;
  scope?: string[];
  estimatedScale?: EstimatedSize;
  steps?: WorkPlanStep[];
  verification?: VerificationSpec;
}

function optionalPlanInput(
  value: unknown,
  field: string,
): ToolPlanInput | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    invalidArg(`${field} must be an object`);
  }
  assertAllowedKeys(
    value,
    new Set([
      "summary",
      "scope",
      "expectedScope",
      "estimatedScale",
      "estimatedSize",
      "steps",
      "verification",
    ]),
    field,
  );

  const plan: ToolPlanInput = {};
  const summary = optionalString(value.summary, `${field}.summary`);
  if (summary !== undefined) {
    plan.summary = summary;
  }

  const rawScope = value.scope !== undefined ? value.scope : value.expectedScope;
  const scope = optionalStringArray(rawScope, `${field}.scope`);
  if (scope !== undefined) {
    plan.scope = scope;
  }

  const rawScale = value.estimatedScale !== undefined
    ? value.estimatedScale
    : value.estimatedSize;
  const scale = optionalString(rawScale, `${field}.estimatedScale`);
  if (scale !== undefined) {
    if (!VALID_ESTIMATED_SIZES.has(scale as EstimatedSize)) {
      invalidArg(`${field}.estimatedScale must be "small", "medium", or "large"`);
    }
    plan.estimatedScale = scale as EstimatedSize;
  }

  if (value.steps !== undefined) {
    if (!Array.isArray(value.steps)) {
      invalidArg(`${field}.steps must be an array`);
    }
    const steps: WorkPlanStep[] = [];
    for (let i = 0; i < value.steps.length; i += 1) {
      const entry = value.steps[i];
      if (typeof entry === "string") {
        const text = requireNonEmptyString(entry, `${field}.steps[${i}]`);
        steps.push({ text, done: false });
        continue;
      }
      if (!isRecord(entry)) {
        invalidArg(`${field}.steps[${i}] must be a string or { text, done? } object`);
      }
      assertAllowedKeys(entry, new Set(["text", "done"]), `${field}.steps[${i}]`);
      const text = requireNonEmptyString(entry.text, `${field}.steps[${i}].text`);
      const done = optionalBoolean(entry.done, `${field}.steps[${i}].done`) ?? false;
      steps.push({ text, done });
    }
    plan.steps = steps;
  }

  const verification = optionalVerificationSpec(
    value.verification,
    `${field}.verification`,
  );
  if (verification !== undefined) {
    plan.verification = verification;
  }

  return plan;
}

function buildUpdatePlanInput(
  existingPlan: WorkPlan | null,
  fallbackSummary: string,
  planInput: ToolPlanInput,
  updatedBy: string,
): UpdatePlanInput {
  const summary = planInput.summary
    ?? existingPlan?.summary
    ?? fallbackSummary;
  const expectedScope = planInput.scope
    ?? existingPlan?.expectedScope
    ?? [];
  const steps = planInput.steps
    ?? existingPlan?.steps
    ?? [];
  const update: UpdatePlanInput = {
    summary,
    steps,
    expectedScope,
    updatedBy,
  };
  const estimatedSize = planInput.estimatedScale ?? existingPlan?.estimatedSize;
  if (estimatedSize !== undefined) {
    update.estimatedSize = estimatedSize;
  }
  const verification = planInput.verification ?? existingPlan?.verification;
  if (verification !== undefined) {
    update.verification = verification;
  }
  return update;
}

function decodeBase64Strict(raw: string, field: string): Uint8Array {
  const cleaned = raw.replace(/\s+/g, "");
  if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    invalidArg(`${field} must be valid base64`);
  }
  return Buffer.from(cleaned, "base64");
}

// ---------------------------------------------------------------------------
// Session / cwd / space resolution helpers
// ---------------------------------------------------------------------------

function getSessionId(exec?: RuntimeToolRunContext): string | null {
  const raw = exec?.agent?.id ?? exec?.agent?.session?.id;
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim();
  }
  return null;
}

function getActor(sessionId: string | null): string {
  return sessionId !== null ? `agent:${sessionId}` : "agent";
}

function getSessionCwd(
  ctx: RuntimeContext,
  agent?: RuntimeAgent,
): string | null {
  const session = agent?.session;
  if (session !== undefined) {
    try {
      const fromService = ctx.workingDirectory?.get?.(session);
      if (typeof fromService === "string" && fromService.trim().length > 0) {
        return fromService.trim();
      }
    } catch {
      // Fall through to header.cwd if workingDirectory service is unavailable for this session.
    }
    const fromHeader = session.header?.cwd;
    if (typeof fromHeader === "string" && fromHeader.trim().length > 0) {
      return fromHeader.trim();
    }
  }
  return null;
}

async function resolveTargetSpace(
  engine: WorkEngine,
  ctx: RuntimeContext,
  exec: RuntimeToolRunContext,
  selector: {
    spaceId?: string;
    global?: boolean;
    cwd?: string;
  },
): Promise<Space> {
  if (selector.spaceId !== undefined) {
    const existing = engine.getSpace(selector.spaceId);
    if (existing !== null) {
      return existing;
    }
    if (selector.spaceId === GLOBAL_SPACE_ID) {
      return engine.resolveSpace({ global: true });
    }
    throw new WorkError(
      "work/space-not-found",
      `Space ${selector.spaceId} does not exist`,
      { spaceId: selector.spaceId },
    );
  }
  if (selector.global === true) {
    return engine.resolveSpace({ global: true });
  }
  const cwd = selector.cwd ?? getSessionCwd(ctx, exec.agent);
  if (cwd !== null) {
    try {
      return await engine.resolveSpace({ path: cwd });
    } catch {
      // Fall back to global space if cwd cannot be resolved (e.g., deleted temp dir).
    }
  }
  return engine.resolveSpace({ global: true });
}

// ---------------------------------------------------------------------------
// Shared JSON Schema fragments (strictly inside d-sh's enforced subset)
// ---------------------------------------------------------------------------

const JSON_OBJECT_OPEN: JsonSchemaNode = {
  type: "object",
  additionalProperties: true,
};

const JSON_NULLABLE_OBJECT_OPEN: JsonSchemaNode = {
  oneOf: [JSON_OBJECT_OPEN, { type: "null" }],
};

const ITEM_STATE_SCHEMA: JsonSchemaNode = {
  type: "string",
  enum: ["inbox", "todo", "in_progress", "review", "done", "deferred", "dropped"],
};

const ITEM_KIND_SCHEMA: JsonSchemaNode = {
  type: "string",
  enum: ["goal", "task"],
};

const REVIEW_POLICY_SCHEMA: JsonSchemaNode = {
  type: "string",
  enum: ["auto", "human"],
};

const PRIORITY_SCHEMA: JsonSchemaNode = {
  type: "string",
  enum: ["p0", "p1", "p2", "p3"],
};

const ESTIMATED_SCALE_SCHEMA: JsonSchemaNode = {
  type: "string",
  enum: ["small", "medium", "large"],
};

const REF_INPUT_SCHEMA: JsonSchemaNode = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["file", "doc", "url", "item", "commit"] },
    target: { type: "string" },
    label: { type: "string" },
  },
  required: ["kind", "target"],
  additionalProperties: false,
};

const VERIFICATION_INPUT_SCHEMA: JsonSchemaNode = {
  oneOf: [
    {
      type: "object",
      properties: {
        kind: { type: "string", const: "none" },
      },
      required: ["kind"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        kind: { type: "string", const: "artifact" },
        requiredNames: { type: "array", items: { type: "string" } },
        minCount: { type: "integer" },
      },
      required: ["kind"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        kind: { type: "string", const: "command" },
        run: { type: "string" },
        cwd: { type: "string" },
        timeoutSec: { type: "number" },
      },
      required: ["kind", "run"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: {
        kind: { type: "string", const: "git" },
        command: { type: "string" },
        timeoutSec: { type: "number" },
        isolated: { type: "boolean" },
        allowDirty: { type: "boolean" },
      },
      required: ["kind"],
      additionalProperties: false,
    },
  ],
};

const PLAN_STEP_INPUT_SCHEMA: JsonSchemaNode = {
  oneOf: [
    { type: "string" },
    {
      type: "object",
      properties: {
        text: { type: "string" },
        done: { type: "boolean" },
      },
      required: ["text"],
      additionalProperties: false,
    },
  ],
};

const PLAN_INPUT_SCHEMA: JsonSchemaNode = {
  type: "object",
  description: "Execution-time dynamic plan",
  properties: {
    summary: { type: "string" },
    scope: { type: "array", items: { type: "string" } },
    estimatedScale: ESTIMATED_SCALE_SCHEMA,
    steps: { type: "array", items: PLAN_STEP_INPUT_SCHEMA },
    verification: VERIFICATION_INPUT_SCHEMA,
  },
  additionalProperties: false,
};

const DELIVER_ARTIFACT_INPUT_SCHEMA: JsonSchemaNode = {
  type: "object",
  properties: {
    name: { type: "string" },
    filePath: { type: "string" },
    content: { type: "string" },
    contentBase64: { type: "string" },
    mimeType: { type: "string" },
  },
  required: ["name"],
  additionalProperties: false,
};

const SPLIT_TASK_INPUT_SCHEMA: JsonSchemaNode = {
  type: "object",
  properties: {
    title: { type: "string" },
    why: { type: "string" },
    goal: { type: "string" },
    reviewPolicy: REVIEW_POLICY_SCHEMA,
    refs: { type: "array", items: REF_INPUT_SCHEMA },
    tags: { type: "array", items: { type: "string" } },
    priority: PRIORITY_SCHEMA,
    verification: VERIFICATION_INPUT_SCHEMA,
    dependsOn: { type: "array", items: { type: "string" } },
    dependsOnIndexes: { type: "array", items: { type: "integer" } },
    relatedTo: { type: "array", items: { type: "string" } },
    batchId: { oneOf: [{ type: "string" }, { type: "null" }] },
    outOfScope: { type: "boolean" },
  },
  required: ["title"],
  additionalProperties: false,
};

function renderJsonOutput(_args: unknown, value: unknown): TextContentBlock[] {
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}

// ---------------------------------------------------------------------------
// Tool definitions (9 focused Agent tools; zero owner-only mutation tools)
// ---------------------------------------------------------------------------

function createWorkTools(
  ctx: RuntimeContext,
  engine: WorkEngine,
  onExplicitHandoffOrDeliver: (sessionId: string | null, itemId: string) => void,
): RuntimeToolDefinition[] {
  const workListTool: RuntimeToolDefinition = {
    name: "work_list",
    description:
      "List work items and status overview for the current space (or an explicit/global space). Defaults to active non-done items.",
    parameters: {
      type: "object",
      properties: {
        spaceId: { type: "string", description: "Explicit space id." },
        global: { type: "boolean", description: "Target the global Personal space." },
        cwd: { type: "string", description: "Directory used to resolve the workspace space." },
        states: {
          type: "array",
          items: ITEM_STATE_SCHEMA,
          description: "Filter to exact item states.",
        },
        includeDone: { type: "boolean", description: "Include completed (`done`) items." },
        includeArchived: {
          type: "boolean",
          description: "Include `deferred` and `dropped` items.",
        },
        parentId: {
          oneOf: [{ type: "string" }, { type: "null" }],
          description: "Filter by parent Goal id (or null for top-level items).",
        },
        batchId: {
          oneOf: [{ type: "string" }, { type: "null" }],
          description: "Filter by Batch id (or null for unbatched items).",
        },
        kind: ITEM_KIND_SCHEMA,
        limit: {
          type: "integer",
          description: `Maximum number of items returned (1-${MAX_LIST_LIMIT}, default ${DEFAULT_LIST_LIMIT}).`,
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          space: JSON_OBJECT_OPEN,
          counts: JSON_OBJECT_OPEN,
          nextActions: { type: "array", items: JSON_OBJECT_OPEN },
          suggestedBatches: { type: "array", items: JSON_OBJECT_OPEN },
          totalMatching: { type: "integer" },
          truncated: { type: "boolean" },
          items: { type: "array", items: JSON_OBJECT_OPEN },
        },
        required: [
          "space",
          "counts",
          "nextActions",
          "suggestedBatches",
          "totalMatching",
          "truncated",
          "items",
        ],
        additionalProperties: false,
      },
      render: renderJsonOutput,
    },
    isConcurrencySafe: () => true,
    async execute(rawArgs, exec) {
      try {
        const args = requireObjectArgs(rawArgs, "work_list");
        assertAllowedKeys(
          args,
          new Set([
            "spaceId",
            "global",
            "cwd",
            "states",
            "includeDone",
            "includeArchived",
            "parentId",
            "batchId",
            "kind",
            "limit",
          ]),
          "work_list",
        );

        const spaceIdArg = optionalString(args.spaceId, "spaceId");
        const globalArg = optionalBoolean(args.global, "global");
        const cwdArg = optionalString(args.cwd, "cwd");
        const states = optionalItemStates(args.states, "states");
        const includeDone = optionalBoolean(args.includeDone, "includeDone");
        const includeArchived = optionalBoolean(args.includeArchived, "includeArchived");
        const parentId = optionalNullableString(args.parentId, "parentId");
        const batchId = optionalNullableString(args.batchId, "batchId");
        const kind = optionalItemKind(args.kind, "kind");
        const limit = optionalBoundedInt(args.limit, "limit", 1, MAX_LIST_LIMIT)
          ?? DEFAULT_LIST_LIMIT;

        const selector: { spaceId?: string; global?: boolean; cwd?: string } = {};
        if (spaceIdArg !== undefined) selector.spaceId = spaceIdArg;
        if (globalArg !== undefined) selector.global = globalArg;
        if (cwdArg !== undefined) selector.cwd = cwdArg;

        const space = await resolveTargetSpace(engine, ctx, exec, selector);
        const overview = engine.statusOverview(space.id);

        const filter: EngineListItemsFilter = { spaceId: space.id };
        if (states !== undefined) filter.states = states;
        if (includeDone !== undefined) filter.includeDone = includeDone;
        if (includeArchived !== undefined) filter.includeArchived = includeArchived;
        if (parentId !== undefined) filter.parentId = parentId;
        if (batchId !== undefined) filter.batchId = batchId;
        if (kind !== undefined) filter.kind = kind;

        const allItems = engine.listItems(filter);
        const items = allItems.slice(0, limit);

        return {
          space,
          counts: overview.counts,
          nextActions: overview.nextActions,
          suggestedBatches: overview.suggestedBatches,
          totalMatching: allItems.length,
          truncated: allItems.length > items.length,
          items,
        };
      } catch (error) {
        throw formatError(error);
      }
    },
  };

  const workGetTool: RuntimeToolDefinition = {
    name: "work_get",
    description:
      "Fetch complete details for a work item by id, including Intent, Plan, Handoffs, Deliveries, Artifacts, child tasks, and linked Batch.",
    parameters: {
      type: "object",
      properties: {
        itemId: { type: "string", description: "Work item id (e.g. T-1 or G-1)." },
      },
      required: ["itemId"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          item: JSON_OBJECT_OPEN,
          handoffs: { type: "array", items: JSON_OBJECT_OPEN },
          deliveries: { type: "array", items: JSON_OBJECT_OPEN },
          artifacts: { type: "array", items: JSON_OBJECT_OPEN },
          children: { type: "array", items: JSON_OBJECT_OPEN },
          batch: JSON_NULLABLE_OBJECT_OPEN,
        },
        required: [
          "item",
          "handoffs",
          "deliveries",
          "artifacts",
          "children",
          "batch",
        ],
        additionalProperties: false,
      },
      render: renderJsonOutput,
    },
    isConcurrencySafe: () => true,
    async execute(rawArgs) {
      try {
        const args = requireObjectArgs(rawArgs, "work_get");
        assertAllowedKeys(args, new Set(["itemId"]), "work_get");
        const itemId = requireNonEmptyString(args.itemId, "itemId");
        return engine.getItemDetail(itemId);
      } catch (error) {
        throw formatError(error);
      }
    },
  };

  const workSearchTool: RuntimeToolDefinition = {
    name: "work_search",
    description:
      "Search active and historical work items (titles, why, goals, plans, handoffs, deliveries, tags) using FTS5 and filters to support retrospectives before deciding.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query text or item id prefix." },
        spaceId: { type: "string", description: "Restrict search to a specific space id." },
        global: { type: "boolean", description: "Search across the global Personal space." },
        cwd: { type: "string", description: "Directory used to resolve the workspace space." },
        allSpaces: {
          type: "boolean",
          description: "When true, search across all spaces instead of only the current space.",
        },
        states: {
          type: "array",
          items: ITEM_STATE_SCHEMA,
          description: "Explicit item states to search.",
        },
        includeDone: {
          type: "boolean",
          description: "Include `done` items when `states` is omitted (default true).",
        },
        includeArchived: {
          type: "boolean",
          description: "Include `deferred` and `dropped` items when `states` is omitted (default false).",
        },
        tags: { type: "array", items: { type: "string" } },
        limit: {
          type: "integer",
          description: `Maximum number of hits (1-${MAX_SEARCH_LIMIT}, default ${DEFAULT_SEARCH_LIMIT}).`,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          query: { type: "string" },
          spaceId: { oneOf: [{ type: "string" }, { type: "null" }] },
          hits: { type: "array", items: JSON_OBJECT_OPEN },
        },
        required: ["query", "spaceId", "hits"],
        additionalProperties: false,
      },
      render: renderJsonOutput,
    },
    isConcurrencySafe: () => true,
    async execute(rawArgs, exec) {
      try {
        const args = requireObjectArgs(rawArgs, "work_search");
        assertAllowedKeys(
          args,
          new Set([
            "query",
            "spaceId",
            "global",
            "cwd",
            "allSpaces",
            "states",
            "includeDone",
            "includeArchived",
            "tags",
            "limit",
          ]),
          "work_search",
        );

        const queryText = requireNonEmptyString(args.query, "query");
        const allSpaces = optionalBoolean(args.allSpaces, "allSpaces") ?? false;
        const spaceIdArg = optionalString(args.spaceId, "spaceId");
        const globalArg = optionalBoolean(args.global, "global");
        const cwdArg = optionalString(args.cwd, "cwd");
        const explicitStates = optionalItemStates(args.states, "states");
        const includeDone = optionalBoolean(args.includeDone, "includeDone") ?? true;
        const includeArchived = optionalBoolean(args.includeArchived, "includeArchived") ?? false;
        const tags = optionalStringArray(args.tags, "tags");
        const limit = optionalBoundedInt(args.limit, "limit", 1, MAX_SEARCH_LIMIT)
          ?? DEFAULT_SEARCH_LIMIT;

        let resolvedSpaceId: string | undefined;
        if (!allSpaces) {
          const selector: { spaceId?: string; global?: boolean; cwd?: string } = {};
          if (spaceIdArg !== undefined) selector.spaceId = spaceIdArg;
          if (globalArg !== undefined) selector.global = globalArg;
          if (cwdArg !== undefined) selector.cwd = cwdArg;
          const space = await resolveTargetSpace(engine, ctx, exec, selector);
          resolvedSpaceId = space.id;
        }

        const searchQuery: SearchQuery = {
          query: queryText,
          limit,
        };
        if (resolvedSpaceId !== undefined) {
          searchQuery.spaceId = resolvedSpaceId;
        }
        if (explicitStates !== undefined) {
          searchQuery.states = explicitStates;
        } else {
          const states: ItemState[] = ["inbox", "todo", "in_progress", "review"];
          if (includeDone) {
            states.push("done");
          }
          if (includeArchived) {
            states.push("deferred", "dropped");
          }
          searchQuery.states = states;
        }
        if (tags !== undefined && tags.length > 0) {
          searchQuery.tags = tags;
        }

        const hits = engine.search(searchQuery);
        return {
          query: queryText,
          spaceId: resolvedSpaceId ?? null,
          hits,
        };
      } catch (error) {
        throw formatError(error);
      }
    },
  };

  const workProposeTool: RuntimeToolDefinition = {
    name: "work_propose",
    description:
      "Propose a new Goal or Task as an agent. Top-level items always enter `inbox`; child tasks under an approved Goal inherit `todo` unless `outOfScope: true`.",
    parameters: {
      type: "object",
      properties: {
        spaceId: { type: "string" },
        global: { type: "boolean" },
        cwd: { type: "string" },
        kind: ITEM_KIND_SCHEMA,
        title: { type: "string" },
        why: { type: "string" },
        goal: { type: "string" },
        parentId: { oneOf: [{ type: "string" }, { type: "null" }] },
        batchId: { oneOf: [{ type: "string" }, { type: "null" }] },
        reviewPolicy: REVIEW_POLICY_SCHEMA,
        priority: PRIORITY_SCHEMA,
        refs: { type: "array", items: REF_INPUT_SCHEMA },
        tags: { type: "array", items: { type: "string" } },
        verification: VERIFICATION_INPUT_SCHEMA,
        dependsOn: { type: "array", items: { type: "string" } },
        relatedTo: { type: "array", items: { type: "string" } },
        outOfScope: {
          type: "boolean",
          description:
            "Set true if a child task exceeds the parent Goal's approved scope so it enters `inbox` for owner triage.",
        },
        inbox: {
          type: "boolean",
          description: "Explicitly place a child task in `inbox` instead of inheriting `todo`.",
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          space: JSON_OBJECT_OPEN,
          item: JSON_OBJECT_OPEN,
        },
        required: ["space", "item"],
        additionalProperties: false,
      },
      render: renderJsonOutput,
    },
    async execute(rawArgs, exec) {
      try {
        const args = requireObjectArgs(rawArgs, "work_propose");
        assertAllowedKeys(
          args,
          new Set([
            "spaceId",
            "global",
            "cwd",
            "kind",
            "title",
            "why",
            "goal",
            "parentId",
            "batchId",
            "reviewPolicy",
            "priority",
            "refs",
            "tags",
            "verification",
            "dependsOn",
            "relatedTo",
            "outOfScope",
            "inbox",
          ]),
          "work_propose",
        );

        const title = requireNonEmptyString(args.title, "title");
        const kind = optionalItemKind(args.kind, "kind") ?? "task";
        const parentId = optionalNullableString(args.parentId, "parentId");
        const batchId = optionalNullableString(args.batchId, "batchId");
        const why = optionalRawString(args.why, "why");
        const goal = optionalRawString(args.goal, "goal");
        const reviewPolicy = optionalReviewPolicy(args.reviewPolicy, "reviewPolicy");
        const priority = optionalPriority(args.priority, "priority");
        const refs = optionalRefs(args.refs, "refs");
        const tags = optionalStringArray(args.tags, "tags");
        const verification = optionalVerificationSpec(args.verification, "verification");
        const dependsOn = optionalStringArray(args.dependsOn, "dependsOn");
        const relatedTo = optionalStringArray(args.relatedTo, "relatedTo");
        const outOfScope = optionalBoolean(args.outOfScope, "outOfScope") ?? false;
        const explicitInbox = optionalBoolean(args.inbox, "inbox") ?? false;

        const spaceIdArg = optionalString(args.spaceId, "spaceId");
        const globalArg = optionalBoolean(args.global, "global");
        const cwdArg = optionalString(args.cwd, "cwd");

        let space: Space;
        if (
          spaceIdArg === undefined
          && globalArg === undefined
          && cwdArg === undefined
          && parentId !== undefined
          && parentId !== null
        ) {
          const parentItem = engine.getItem(parentId);
          if (parentItem !== null) {
            const parentSpace = engine.getSpace(parentItem.spaceId);
            space = parentSpace ?? await resolveTargetSpace(engine, ctx, exec, {});
          } else {
            space = await resolveTargetSpace(engine, ctx, exec, {});
          }
        } else {
          const selector: { spaceId?: string; global?: boolean; cwd?: string } = {};
          if (spaceIdArg !== undefined) selector.spaceId = spaceIdArg;
          if (globalArg !== undefined) selector.global = globalArg;
          if (cwdArg !== undefined) selector.cwd = cwdArg;
          space = await resolveTargetSpace(engine, ctx, exec, selector);
        }

        const sessionId = getSessionId(exec);
        const actor = getActor(sessionId);

        const input: CreateItemInput = {
          spaceId: space.id,
          kind,
          title,
          actor,
          createdBy: actor,
          principal: "agent",
          approve: false,
          inScope: !(outOfScope || explicitInbox),
        };
        if (parentId !== undefined) input.parentId = parentId;
        if (batchId !== undefined) input.batchId = batchId;
        if (why !== undefined) input.why = why;
        if (goal !== undefined) input.goal = goal;
        if (reviewPolicy !== undefined) input.reviewPolicy = reviewPolicy;
        if (priority !== undefined) input.priority = priority;
        if (refs !== undefined) input.refs = refs;
        if (tags !== undefined) input.tags = tags;
        if (verification !== undefined) input.verification = verification;
        if (dependsOn !== undefined) input.dependsOn = dependsOn;
        if (relatedTo !== undefined) input.relatedTo = relatedTo;

        const created = engine.createItem(input);
        const view = engine.getItemView(created.id);
        return { space, item: view };
      } catch (error) {
        throw formatError(error);
      }
    },
  };

  const workStartTool: RuntimeToolDefinition = {
    name: "work_start",
    description:
      "Claim and start a ready `todo` (or refresh your own `in_progress`) work item, binding this session's lease and optionally recording or updating its execution-time Plan.",
    parameters: {
      type: "object",
      properties: {
        itemId: { type: "string", description: "Work item id to start." },
        ttlMs: { type: "integer", description: "Optional lease TTL in milliseconds." },
        plan: PLAN_INPUT_SCHEMA,
      },
      required: ["itemId"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          item: JSON_OBJECT_OPEN,
        },
        required: ["item"],
        additionalProperties: false,
      },
      render: renderJsonOutput,
    },
    async execute(rawArgs, exec) {
      try {
        const args = requireObjectArgs(rawArgs, "work_start");
        assertAllowedKeys(args, new Set(["itemId", "ttlMs", "plan"]), "work_start");
        const itemId = requireNonEmptyString(args.itemId, "itemId");
        const ttlMs = optionalBoundedInt(args.ttlMs, "ttlMs", 1, 24 * 60 * 60 * 1000);
        const planInput = optionalPlanInput(args.plan, "plan");

        const sessionId = getSessionId(exec);
        const actor = getActor(sessionId);

        const startInput: { actor: string; sessionId: string | null; ttlMs?: number } = {
          actor,
          sessionId,
        };
        if (ttlMs !== undefined) {
          startInput.ttlMs = ttlMs;
        }

        let item: WorkItem = engine.startItem(itemId, startInput);
        if (planInput !== undefined) {
          const update = buildUpdatePlanInput(
            item.plan,
            item.intent.title,
            planInput,
            actor,
          );
          item = engine.updatePlan(item.id, update);
        }

        return { item: engine.getItemView(item.id) };
      } catch (error) {
        throw formatError(error);
      }
    },
  };

  const workHandoffTool: RuntimeToolDefinition = {
    name: "work_handoff",
    description:
      "Record a structured handoff checkpoint (summary, decisions, pitfalls, nextStep, changedPaths), optionally update the execution Plan, and optionally release the lease.",
    parameters: {
      type: "object",
      properties: {
        itemId: { type: "string", description: "Work item id." },
        summary: { type: "string", description: "Concise progress and current state summary." },
        decisions: { type: "array", items: { type: "string" } },
        pitfalls: { type: "array", items: { type: "string" } },
        nextStep: { oneOf: [{ type: "string" }, { type: "null" }] },
        changedPaths: { type: "array", items: { type: "string" } },
        releaseLease: {
          type: "boolean",
          description: "Release the active lease and return `in_progress` back to `todo`.",
        },
        plan: PLAN_INPUT_SCHEMA,
      },
      required: ["itemId", "summary"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          handoff: JSON_OBJECT_OPEN,
          item: JSON_OBJECT_OPEN,
        },
        required: ["handoff", "item"],
        additionalProperties: false,
      },
      render: renderJsonOutput,
    },
    async execute(rawArgs, exec) {
      try {
        const args = requireObjectArgs(rawArgs, "work_handoff");
        assertAllowedKeys(
          args,
          new Set([
            "itemId",
            "summary",
            "decisions",
            "pitfalls",
            "nextStep",
            "changedPaths",
            "releaseLease",
            "plan",
          ]),
          "work_handoff",
        );

        const itemId = requireNonEmptyString(args.itemId, "itemId");
        const summary = requireNonEmptyString(args.summary, "summary");
        const decisions = optionalStringArray(args.decisions, "decisions");
        const pitfalls = optionalStringArray(args.pitfalls, "pitfalls");
        const nextStep = optionalNullableString(args.nextStep, "nextStep");
        const changedPaths = optionalStringArray(args.changedPaths, "changedPaths");
        const releaseLease = optionalBoolean(args.releaseLease, "releaseLease");
        const planInput = optionalPlanInput(args.plan, "plan");

        const sessionId = getSessionId(exec);
        const actor = getActor(sessionId);

        const existing = engine.getItem(itemId);
        if (
          releaseLease === true
          && existing !== null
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

        if (planInput !== undefined) {
          if (existing === null) {
            throw new WorkError("work/not-found", `Item ${itemId} does not exist`, {
              itemId,
            });
          }
          const update = buildUpdatePlanInput(
            existing.plan,
            existing.intent.title,
            planInput,
            actor,
          );
          engine.updatePlan(itemId, update);
        }

        const handoffInput: {
          kind: "handoff";
          actor: string;
          sessionId: string | null;
          summary: string;
          decisions?: string[];
          pitfalls?: string[];
          nextStep?: string | null;
          changedPaths?: string[];
          releaseLease?: boolean;
        } = {
          kind: "handoff",
          actor,
          sessionId,
          summary,
        };
        if (decisions !== undefined) handoffInput.decisions = decisions;
        if (pitfalls !== undefined) handoffInput.pitfalls = pitfalls;
        if (nextStep !== undefined) handoffInput.nextStep = nextStep;
        if (changedPaths !== undefined) handoffInput.changedPaths = changedPaths;
        if (releaseLease !== undefined) handoffInput.releaseLease = releaseLease;

        const handoff = engine.recordHandoff(itemId, handoffInput);
        onExplicitHandoffOrDeliver(sessionId, itemId);

        return {
          handoff,
          item: engine.getItemView(itemId),
        };
      } catch (error) {
        throw formatError(error);
      }
    },
  };

  const workDeliverTool: RuntimeToolDefinition = {
    name: "work_deliver",
    description:
      "Deliver an `in_progress` work item with a summary, concrete `howToExperience` instructions, optional artifacts, and optional verification override.",
    parameters: {
      type: "object",
      properties: {
        itemId: { type: "string", description: "Work item id to deliver." },
        summary: { type: "string", description: "Summary of what was completed." },
        howToExperience: {
          type: "string",
          description: "Concrete steps for the owner to experience or verify the delivery.",
        },
        artifacts: {
          type: "array",
          items: DELIVER_ARTIFACT_INPUT_SCHEMA,
          description: "Optional delivery artifacts (each provides filePath, content, or contentBase64).",
        },
        verificationOverride: VERIFICATION_INPUT_SCHEMA,
      },
      required: ["itemId", "summary", "howToExperience"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          item: JSON_OBJECT_OPEN,
          delivery: JSON_OBJECT_OPEN,
          artifacts: { type: "array", items: JSON_OBJECT_OPEN },
        },
        required: ["item", "delivery", "artifacts"],
        additionalProperties: false,
      },
      render: renderJsonOutput,
    },
    async execute(rawArgs, exec) {
      try {
        const args = requireObjectArgs(rawArgs, "work_deliver");
        assertAllowedKeys(
          args,
          new Set([
            "itemId",
            "summary",
            "howToExperience",
            "artifacts",
            "verificationOverride",
          ]),
          "work_deliver",
        );

        const itemId = requireNonEmptyString(args.itemId, "itemId");
        const summary = requireNonEmptyString(args.summary, "summary");
        const howToExperience = requireNonEmptyString(
          args.howToExperience,
          "howToExperience",
        );
        const verificationOverride = optionalVerificationSpec(
          args.verificationOverride,
          "verificationOverride",
        );

        let artifacts: DeliverArtifactInput[] | undefined;
        if (args.artifacts !== undefined) {
          if (!Array.isArray(args.artifacts)) {
            invalidArg("artifacts must be an array");
          }
          artifacts = args.artifacts.map((raw, index) => {
            if (!isRecord(raw)) {
              invalidArg(`artifacts[${index}] must be an object`);
            }
            assertAllowedKeys(
              raw,
              new Set(["name", "filePath", "content", "contentBase64", "mimeType"]),
              `artifacts[${index}]`,
            );
            const name = requireNonEmptyString(raw.name, `artifacts[${index}].name`);
            const filePath = optionalString(raw.filePath, `artifacts[${index}].filePath`);
            const mimeType = optionalString(raw.mimeType, `artifacts[${index}].mimeType`);
            const hasContent = raw.content !== undefined;
            const hasBase64 = raw.contentBase64 !== undefined;
            const sourceCount = (filePath !== undefined ? 1 : 0)
              + (hasContent ? 1 : 0)
              + (hasBase64 ? 1 : 0);
            if (sourceCount !== 1) {
              invalidArg(
                `artifacts[${index}] must specify exactly one of filePath, content, or contentBase64`,
              );
            }
            const mapped: DeliverArtifactInput = { name };
            if (mimeType !== undefined) {
              mapped.mimeType = mimeType;
            }
            if (filePath !== undefined) {
              mapped.filePath = filePath;
            } else if (hasBase64) {
              if (typeof raw.contentBase64 !== "string") {
                invalidArg(`artifacts[${index}].contentBase64 must be a string`);
              }
              mapped.content = decodeBase64Strict(
                raw.contentBase64,
                `artifacts[${index}].contentBase64`,
              );
            } else {
              if (typeof raw.content !== "string") {
                invalidArg(`artifacts[${index}].content must be a string`);
              }
              mapped.content = raw.content;
            }
            return mapped;
          });
        }

        const sessionId = getSessionId(exec);
        const actor = getActor(sessionId);

        if (artifacts !== undefined && artifacts.some((art) => art.filePath !== undefined)) {
          const item = engine.getItem(itemId);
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
                engine,
                item,
                art.filePath,
                `artifacts[${i}].filePath`,
              );
            }
          }
        }

        const deliverInput: DeliverItemInput = {
          actor,
          sessionId,
          summary,
          howToExperience,
        };
        if (artifacts !== undefined) {
          deliverInput.artifacts = artifacts;
        }
        if (verificationOverride !== undefined) {
          deliverInput.verificationOverride = verificationOverride;
        }
        if (exec.signal !== undefined) {
          deliverInput.signal = exec.signal;
        }

        const result = await engine.deliverItem(itemId, deliverInput);
        if (result.delivery.status !== "verification_failed") {
          onExplicitHandoffOrDeliver(sessionId, itemId);
        }

        return {
          item: engine.getItemView(result.item.id),
          delivery: result.delivery,
          artifacts: result.artifacts,
        };
      } catch (error) {
        throw formatError(error);
      }
    },
  };

  const workSplitTool: RuntimeToolDefinition = {
    name: "work_split",
    description:
      "Split a top-level Goal into child Tasks (preserving the two-level hierarchy cap). Child tasks under an approved Goal inherit `todo` unless `outOfScope: true`.",
    parameters: {
      type: "object",
      properties: {
        goalId: { type: "string", description: "Top-level Goal id to split." },
        tasks: {
          type: "array",
          items: SPLIT_TASK_INPUT_SCHEMA,
          description: "Non-empty list of child Task definitions.",
        },
      },
      required: ["goalId", "tasks"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          goalId: { type: "string" },
          tasks: { type: "array", items: JSON_OBJECT_OPEN },
        },
        required: ["goalId", "tasks"],
        additionalProperties: false,
      },
      render: renderJsonOutput,
    },
    async execute(rawArgs, exec) {
      try {
        const args = requireObjectArgs(rawArgs, "work_split");
        assertAllowedKeys(args, new Set(["goalId", "tasks"]), "work_split");
        const goalId = requireNonEmptyString(args.goalId, "goalId");
        if (!Array.isArray(args.tasks) || args.tasks.length === 0) {
          invalidArg("tasks must be a non-empty array");
        }

        const tasks: SplitGoalTaskInput[] = args.tasks.map((raw, index) => {
          if (!isRecord(raw)) {
            invalidArg(`tasks[${index}] must be an object`);
          }
          assertAllowedKeys(
            raw,
            new Set([
              "title",
              "why",
              "goal",
              "reviewPolicy",
              "refs",
              "tags",
              "priority",
              "verification",
              "dependsOn",
              "dependsOnIndexes",
              "relatedTo",
              "batchId",
              "outOfScope",
            ]),
            `tasks[${index}]`,
          );

          const task: SplitGoalTaskInput = {
            title: requireNonEmptyString(raw.title, `tasks[${index}].title`),
          };
          const why = optionalRawString(raw.why, `tasks[${index}].why`);
          if (why !== undefined) task.why = why;
          const goal = optionalRawString(raw.goal, `tasks[${index}].goal`);
          if (goal !== undefined) task.goal = goal;
          const reviewPolicy = optionalReviewPolicy(
            raw.reviewPolicy,
            `tasks[${index}].reviewPolicy`,
          );
          if (reviewPolicy !== undefined) task.reviewPolicy = reviewPolicy;
          const refs = optionalRefs(raw.refs, `tasks[${index}].refs`);
          if (refs !== undefined) task.refs = refs;
          const tags = optionalStringArray(raw.tags, `tasks[${index}].tags`);
          if (tags !== undefined) task.tags = tags;
          const priority = optionalPriority(raw.priority, `tasks[${index}].priority`);
          if (priority !== undefined) task.priority = priority;
          const verification = optionalVerificationSpec(
            raw.verification,
            `tasks[${index}].verification`,
          );
          if (verification !== undefined) task.verification = verification;
          const dependsOn = optionalStringArray(
            raw.dependsOn,
            `tasks[${index}].dependsOn`,
          );
          if (dependsOn !== undefined) task.dependsOn = dependsOn;
          const dependsOnIndexes = optionalIntArray(
            raw.dependsOnIndexes,
            `tasks[${index}].dependsOnIndexes`,
          );
          if (dependsOnIndexes !== undefined) task.dependsOnIndexes = dependsOnIndexes;
          const relatedTo = optionalStringArray(
            raw.relatedTo,
            `tasks[${index}].relatedTo`,
          );
          if (relatedTo !== undefined) task.relatedTo = relatedTo;
          const batchId = optionalNullableString(raw.batchId, `tasks[${index}].batchId`);
          if (batchId !== undefined) task.batchId = batchId;
          const outOfScope = optionalBoolean(
            raw.outOfScope,
            `tasks[${index}].outOfScope`,
          );
          if (outOfScope !== undefined) {
            task.inScope = !outOfScope;
          }
          return task;
        });

        const sessionId = getSessionId(exec);
        const actor = getActor(sessionId);

        const created = engine.splitGoal(goalId, {
          tasks,
          actor,
          principal: "agent",
        });

        return {
          goalId,
          tasks: created.map((item) => engine.getItemView(item.id)),
        };
      } catch (error) {
        throw formatError(error);
      }
    },
  };

  const workBatchSuggestTool: RuntimeToolDefinition = {
    name: "work_batch_suggest",
    description:
      "Suggest a lateral Batch grouping related items with a shared approach for owner review. Never activates batches or mutates item bindings directly.",
    parameters: {
      type: "object",
      properties: {
        spaceId: { type: "string" },
        global: { type: "boolean" },
        cwd: { type: "string" },
        title: { type: "string" },
        rationale: { type: "string" },
        sharedApproach: { type: "string" },
        itemIds: {
          type: "array",
          items: { type: "string" },
          description: "Candidate item ids to group when the owner accepts this batch.",
        },
      },
      required: ["title", "rationale", "sharedApproach"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          space: JSON_OBJECT_OPEN,
          batch: JSON_OBJECT_OPEN,
        },
        required: ["space", "batch"],
        additionalProperties: false,
      },
      render: renderJsonOutput,
    },
    async execute(rawArgs, exec) {
      try {
        const args = requireObjectArgs(rawArgs, "work_batch_suggest");
        assertAllowedKeys(
          args,
          new Set([
            "spaceId",
            "global",
            "cwd",
            "title",
            "rationale",
            "sharedApproach",
            "itemIds",
          ]),
          "work_batch_suggest",
        );

        const title = requireNonEmptyString(args.title, "title");
        const rationale = requireNonEmptyString(args.rationale, "rationale");
        const sharedApproach = requireNonEmptyString(
          args.sharedApproach,
          "sharedApproach",
        );
        const itemIds = optionalStringArray(args.itemIds, "itemIds");

        const spaceIdArg = optionalString(args.spaceId, "spaceId");
        const globalArg = optionalBoolean(args.global, "global");
        const cwdArg = optionalString(args.cwd, "cwd");

        let space: Space;
        if (
          spaceIdArg === undefined
          && globalArg === undefined
          && cwdArg === undefined
          && itemIds !== undefined
          && itemIds.length > 0
          && itemIds[0] !== undefined
        ) {
          const firstItem = engine.getItem(itemIds[0]);
          const firstSpace = firstItem !== null
            ? engine.getSpace(firstItem.spaceId)
            : null;
          space = firstSpace ?? await resolveTargetSpace(engine, ctx, exec, {});
        } else {
          const selector: { spaceId?: string; global?: boolean; cwd?: string } = {};
          if (spaceIdArg !== undefined) selector.spaceId = spaceIdArg;
          if (globalArg !== undefined) selector.global = globalArg;
          if (cwdArg !== undefined) selector.cwd = cwdArg;
          space = await resolveTargetSpace(engine, ctx, exec, selector);
        }

        const sessionId = getSessionId(exec);
        const proposedBy = getActor(sessionId);

        const batchInput: {
          spaceId: string;
          title: string;
          rationale: string;
          sharedApproach: string;
          itemIds?: string[];
          proposedBy: string;
        } = {
          spaceId: space.id,
          title,
          rationale,
          sharedApproach,
          proposedBy,
        };
        if (itemIds !== undefined) {
          batchInput.itemIds = itemIds;
        }

        const batch = engine.suggestBatch(batchInput);
        return { space, batch };
      } catch (error) {
        throw formatError(error);
      }
    },
  };

  return [
    workListTool,
    workGetTool,
    workSearchTool,
    workProposeTool,
    workStartTool,
    workHandoffTool,
    workDeliverTool,
    workSplitTool,
    workBatchSuggestTool,
  ];
}

// ---------------------------------------------------------------------------
// Dynamic active-item context rendering (`agent/pre-step`)
// ---------------------------------------------------------------------------

function createWorkContextMessage(text: string): RuntimeUserMessage {
  const message: RuntimeUserMessage = {
    id: randomUUID(),
    role: "user",
    content: Object.freeze([Object.freeze({ type: "text", text })]),
    source: Object.freeze({
      kind: "metis-work-context",
      form: "snapshot",
      sections: Object.freeze([
        Object.freeze({ name: "metis-work-context", text }),
      ]),
    }),
  };
  return Object.freeze(message);
}

function summarizePlanProgress(item: ItemView): string {
  if (item.plan === null) {
    return "";
  }
  const total = item.plan.steps.length;
  if (total === 0) {
    return ` | plan: ${item.plan.summary}`;
  }
  const done = item.plan.steps.filter((s) => s.done).length;
  return ` | plan: ${done}/${total} steps`;
}

async function buildActiveWorkContext(
  engine: WorkEngine,
  ctx: RuntimeContext,
  agent: RuntimeAgent | undefined,
): Promise<{ fingerprint: string; text: string } | null> {
  const sessionId = agent?.id ?? agent?.session?.id ?? null;
  if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
    return null;
  }

  const cwd = getSessionCwd(ctx, agent);
  let space: Space | null = null;
  if (cwd !== null) {
    try {
      space = await engine.resolveSpace({ path: cwd });
    } catch {
      space = null;
    }
  }
  if (space === null) {
    space = engine.getSpace(GLOBAL_SPACE_ID);
  }

  const allInProgress = engine.listItems({ states: ["in_progress"] });
  const ownedItems = allInProgress.filter(
    (item) => item.lease?.sessionId === sessionId,
  );

  const overview = space !== null ? engine.statusOverview(space.id) : null;
  const reviewCount = overview?.counts.review ?? 0;
  const inProgressCount = overview?.counts.inProgress ?? 0;
  const readyTodoCount = overview?.counts.readyTodo ?? 0;

  // Avoid injecting empty noise when the session has no leased items and the
  // space has no active work.
  if (
    ownedItems.length === 0
    && reviewCount === 0
    && inProgressCount === 0
    && readyTodoCount === 0
  ) {
    return null;
  }

  const lines: string[] = [];
  if (overview !== null) {
    lines.push(
      `Space "${overview.space.name}" (${overview.space.id}): `
        + `review=${reviewCount}, in_progress=${inProgressCount}, ready_todo=${readyTodoCount}`,
    );
  }
  if (ownedItems.length > 0) {
    lines.push("Active items leased by this session:");
    for (const item of ownedItems) {
      const nextStep = item.latestHandoff?.nextStep
        ? ` | next: ${item.latestHandoff.nextStep}`
        : "";
      lines.push(
        `- ${item.id} (${item.kind}, ${item.state}): ${item.intent.title}`
          + `${summarizePlanProgress(item)}${nextStep}`,
      );
    }
  }

  const body = lines
    .join("\n")
    .replace(/<\/system-reminder\s*>/gi, (tag) => `<\\${tag.slice(1)}`);
  const text = `<system-reminder>\n[Metis Work Context]\n${body}\n</system-reminder>`;
  const fingerprint = JSON.stringify({
    spaceId: overview?.space.id ?? null,
    counts: overview !== null
      ? [reviewCount, inProgressCount, readyTodoCount]
      : null,
    owned: ownedItems.map((item) => ({
      id: item.id,
      updatedAt: item.updatedAt,
      state: item.state,
      planUpdatedAt: item.plan?.updatedAt ?? null,
      handoffId: item.latestHandoff?.id ?? null,
    })),
  });

  return { fingerprint, text };
}

// ---------------------------------------------------------------------------
// Zero-token `turn/end` auto-trace buffer & helpers
// ---------------------------------------------------------------------------

interface TurnTraceBuffer {
  readonly sessionId: string;
  readonly turn: number;
  readonly tools: Set<string>;
  readonly paths: Set<string>;
  readonly explicitlyHandedOffItems: Set<string>;
  lastAssistantSnippet: string;
}

const PATH_ARG_KEYS = ["path", "file_path", "filePath", "paths", "target"] as const;

function addPathHint(paths: Set<string>, raw: unknown): void {
  if (paths.size >= MAX_TRACE_PATHS) {
    return;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && trimmed.length <= 512) {
      paths.add(trimmed);
    }
    return;
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (paths.size >= MAX_TRACE_PATHS) {
        break;
      }
      if (typeof entry === "string") {
        const trimmed = entry.trim();
        if (trimmed.length > 0 && trimmed.length <= 512) {
          paths.add(trimmed);
        }
      }
    }
  }
}

function extractPathHints(rawArguments: unknown, paths: Set<string>): void {
  if (paths.size >= MAX_TRACE_PATHS) {
    return;
  }
  let parsed: unknown = rawArguments;
  if (typeof rawArguments === "string") {
    const trimmed = rawArguments.trim();
    if (trimmed.length === 0) {
      return;
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
  }
  if (!isRecord(parsed)) {
    return;
  }
  for (const key of PATH_ARG_KEYS) {
    if (Object.hasOwn(parsed, key)) {
      addPathHint(paths, parsed[key]);
    }
  }
}

function extractAssistantSnippet(data: unknown): string {
  if (!isRecord(data) || !isRecord(data.message)) {
    return "";
  }
  const content = data.message.content;
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      const trimmed = block.text.trim();
      if (trimmed.length > 0) {
        parts.push(trimmed);
      }
    }
  }
  if (parts.length === 0) {
    return "";
  }
  const collapsed = parts.join(" ").replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_TRACE_SNIPPET_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_TRACE_SNIPPET_CHARS - 1)}…`;
}

function formatTurnTraceSummary(buffer: TurnTraceBuffer): string {
  const parts: string[] = [`Turn ${buffer.turn}`];
  if (buffer.tools.size > 0) {
    const toolList = [...buffer.tools].slice(0, 12).join(", ");
    parts.push(`tools: ${toolList}`);
  }
  if (buffer.paths.size > 0) {
    const pathPreview = [...buffer.paths].slice(0, 5).join(", ");
    const extra = buffer.paths.size > 5 ? ` (+${buffer.paths.size - 5} more)` : "";
    parts.push(`paths: ${pathPreview}${extra}`);
  }
  if (buffer.lastAssistantSnippet.length > 0) {
    parts.push(`note: ${buffer.lastAssistantSnippet}`);
  }
  return parts.join(" | ");
}

function extractEventTurn(data: unknown): number | null {
  if (!isRecord(data)) {
    return null;
  }
  const turn = data.turn;
  if (typeof turn === "number" && Number.isInteger(turn) && turn >= 0) {
    return turn;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Cordis plugin entrypoint
// ---------------------------------------------------------------------------

export const WorkPlugin = {
  name: "metis-work-plugin",
  apply(ctx: Context): void {
    // Track per-turn auto-trace buffers keyed by `${sessionId}:${turn}`.
    const turnBuffers = new Map<string, TurnTraceBuffer>();
    // Track latest active turn per session so explicit tool calls can mark their item.
    const latestTurnBySession = new Map<string, number>();
    // Deduplicate dynamic context injection per session.
    const lastContextFingerprint = new Map<string, string>();

    const getOrCreateTurnBuffer = (
      sessionId: string,
      turn: number,
    ): TurnTraceBuffer => {
      const key = `${sessionId}:${turn}`;
      let existing = turnBuffers.get(key);
      if (existing !== undefined) {
        return existing;
      }
      if (turnBuffers.size >= MAX_TURN_BUFFERS) {
        const oldestKey = turnBuffers.keys().next().value;
        if (oldestKey !== undefined) {
          const evicted = turnBuffers.get(oldestKey);
          turnBuffers.delete(oldestKey);
          if (
            evicted !== undefined
            && latestTurnBySession.get(evicted.sessionId) === evicted.turn
          ) {
            latestTurnBySession.delete(evicted.sessionId);
          }
        }
      }
      existing = {
        sessionId,
        turn,
        tools: new Set(),
        paths: new Set(),
        explicitlyHandedOffItems: new Set(),
        lastAssistantSnippet: "",
      };
      turnBuffers.set(key, existing);
      latestTurnBySession.set(sessionId, turn);
      return existing;
    };

    const markExplicitHandoffOrDeliver = (
      sessionId: string | null,
      itemId: string,
    ): void => {
      if (sessionId === null) {
        return;
      }
      const turn = latestTurnBySession.get(sessionId);
      if (turn === undefined) {
        return;
      }
      const buffer = turnBuffers.get(`${sessionId}:${turn}`);
      if (buffer !== undefined) {
        buffer.explicitlyHandedOffItems.add(itemId);
      }
    };

    ctx.effect(() => () => {
      turnBuffers.clear();
      latestTurnBySession.clear();
      lastContextFingerprint.clear();
    }, "metisWorkPlugin:cleanup");

    // 1. Register static concise work contract in system prompt.
    ctx.inject(["systemPrompt"], (innerCtx) => {
      const promptService = (innerCtx as RuntimeContext).systemPrompt;
      if (promptService === undefined) {
        return;
      }
      const disposeSection = promptService.section({
        name: WORK_CONTRACT_SECTION_NAME,
        order: WORK_CONTRACT_SECTION_ORDER,
        text: WORK_AGENT_CONTRACT,
        interpolate: false,
      });
      innerCtx.effect(() => () => {
        disposeSection();
      }, "metisWorkPlugin:systemPrompt");
    });

    // 2. Register the 9 Agent Work tools against the shared WorkEngine.
    ctx.inject(["metisWork", "tools"], (innerCtx) => {
      const rt = innerCtx as RuntimeContext;
      const workService = rt.metisWork;
      const toolsService = rt.tools;
      if (workService === undefined || toolsService === undefined) {
        return;
      }
      const engine = workService.getEngine();
      const definitions = createWorkTools(
        rt,
        engine,
        markExplicitHandoffOrDeliver,
      );
      const disposers = definitions.map((def) => toolsService.register(def));
      innerCtx.effect(() => () => {
        for (const dispose of disposers) {
          dispose();
        }
      }, "metisWorkPlugin:tools");
    });

    // 3. Dynamic active-item context injection (`agent/pre-step`) and
    //    zero-token `turn/end` auto-trace (`session/event`).
    ctx.inject(["metisWork"], (innerCtx) => {
      const rt = innerCtx as RuntimeContext;
      const workService = rt.metisWork;
      if (workService === undefined) {
        return;
      }
      const engine = workService.getEngine();

      rt.on(
        "agent/pre-step",
        async (
          payload: RuntimePreStepPayload,
          next: () => Promise<RuntimePreStepDecision>,
        ): Promise<RuntimePreStepDecision> => {
          const decision = await next();
          if (
            decision.kind !== "enter"
            || (payload.step === 1 && decision.messages.length === 0)
          ) {
            return decision;
          }

          try {
            const sessionId = payload.agent?.id ?? payload.agent?.session?.id ?? null;
            if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
              return decision;
            }
            const built = await buildActiveWorkContext(engine, rt, payload.agent);
            if (payload.signal?.aborted) {
              return decision;
            }
            if (built === null) {
              lastContextFingerprint.delete(sessionId);
              return decision;
            }
            if (lastContextFingerprint.get(sessionId) === built.fingerprint) {
              return decision;
            }
            if (
              !lastContextFingerprint.has(sessionId)
              && lastContextFingerprint.size >= MAX_CONTEXT_FINGERPRINTS
            ) {
              const oldestSession = lastContextFingerprint.keys().next().value;
              if (oldestSession !== undefined) {
                lastContextFingerprint.delete(oldestSession);
              }
            }
            lastContextFingerprint.set(sessionId, built.fingerprint);
            const contextMessage = createWorkContextMessage(built.text);
            return {
              ...decision,
              messages: [...decision.messages, contextMessage],
            };
          } catch {
            // Context injection must never break an agent step.
            return decision;
          }
        },
      );

      rt.on("session/event", (session: RuntimeSession, event: RuntimeSessionEvent) => {
        try {
          const sessionId = session?.id;
          if (typeof sessionId !== "string" || sessionId.length === 0) {
            return;
          }
          const eventType = event?.type;
          if (typeof eventType !== "string") {
            return;
          }

          if (eventType === "turn/start") {
            const turn = extractEventTurn(event.data);
            if (turn !== null) {
              // Reset any stale buffer for the same (session, turn).
              turnBuffers.delete(`${sessionId}:${turn}`);
              getOrCreateTurnBuffer(sessionId, turn);
            }
            return;
          }

          if (eventType === "tool/call") {
            const turn = extractEventTurn(event.data)
              ?? latestTurnBySession.get(sessionId);
            if (turn === undefined || !isRecord(event.data)) {
              return;
            }
            const buffer = getOrCreateTurnBuffer(sessionId, turn);
            const toolName = typeof event.data.name === "string"
              ? event.data.name
              : "";
            if (toolName.length > 0) {
              buffer.tools.add(toolName);
            }
            extractPathHints(event.data.arguments, buffer.paths);
            return;
          }

          if (eventType === "assistant/message") {
            const turn = extractEventTurn(event.data)
              ?? latestTurnBySession.get(sessionId);
            if (turn === undefined) {
              return;
            }
            const snippet = extractAssistantSnippet(event.data);
            if (snippet.length > 0) {
              const buffer = getOrCreateTurnBuffer(sessionId, turn);
              buffer.lastAssistantSnippet = snippet;
            }
            return;
          }

          if (eventType === "turn/end") {
            const turn = extractEventTurn(event.data)
              ?? latestTurnBySession.get(sessionId);
            if (turn === undefined) {
              return;
            }
            const key = `${sessionId}:${turn}`;
            const buffer = turnBuffers.get(key);
            turnBuffers.delete(key);
            if (latestTurnBySession.get(sessionId) === turn) {
              latestTurnBySession.delete(sessionId);
            }

            if (buffer === undefined) {
              return;
            }
            const hasActivity = buffer.tools.size > 0
              || buffer.paths.size > 0
              || buffer.lastAssistantSnippet.length > 0;
            if (!hasActivity) {
              return;
            }

            const ownedItems = engine
              .listItems({ states: ["in_progress"] })
              .filter((item) => item.lease?.sessionId === sessionId);

            if (ownedItems.length === 0) {
              return;
            }

            const summary = formatTurnTraceSummary(buffer);
            const changedPaths = [...buffer.paths];

            for (const item of ownedItems) {
              try {
                const actor = item.lease?.actor ?? getActor(sessionId);
                if (buffer.explicitlyHandedOffItems.has(item.id)) {
                  // An explicit work_handoff already captured richer notes this turn;
                  // refresh the lease heartbeat if the item is still in_progress.
                  engine.heartbeat(item.id, { actor, sessionId });
                  continue;
                }
                engine.recordHandoff(item.id, {
                  kind: "turn_trace",
                  actor,
                  sessionId,
                  summary,
                  changedPaths,
                });
              } catch {
                // Ignore races where the item was concurrently released/completed.
              }
            }
          }
        } catch {
          // Never let session/event auto-trace crash host event dispatch.
        }
      });

      rt.on("session/disposed", (session: RuntimeSession) => {
        const sessionId = session?.id;
        if (typeof sessionId !== "string" || sessionId.length === 0) {
          return;
        }
        latestTurnBySession.delete(sessionId);
        lastContextFingerprint.delete(sessionId);
        const prefix = `${sessionId}:`;
        for (const key of turnBuffers.keys()) {
          if (key.startsWith(prefix)) {
            turnBuffers.delete(key);
          }
        }
      });
    });
  },
};

export type { JsonSchemaNode as WorkToolJsonSchemaNode };
