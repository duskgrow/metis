/**
 * Work ledger Host service: the Metis side of the host ledger store.
 *
 * The ledger is the only list of known work, and it lives outside the project;
 * decisions belong to the maintainer, so `decide` is owner-only. Claims and
 * checkpoints live in the machine-level event log keyed by the project's git
 * common directory, so every worktree sees the same lease. See
 * `docs/work/CONTRACT.md`.
 */

import type { Context } from "@deepseek-ai/cordis";
import { Remote, RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";

import {
  cardView as itemCard,
  type Checkpoint,
  checkpointWork,
  type Claim,
  claimWork,
  closeWork,
  type Closure,
  type CycleView,
  decideWork,
  deleteWork,
  evaluate,
  inbox,
  type ItemView,
  releaseWork,
  ShellRunner,
  type StoreConfig,
  type SubmitResult,
  submitWork,
  type Summary,
  type WorkDecision,
} from "@metis/work";
import { WorkError as WorkFailure } from "@metis/work";

import { projectRoot } from "./project.js";

declare module "@deepseek-ai/dsh-typert-protocol" {
  interface RemoteErrorDetailsMap {
    "work/not-found": { readonly itemId: string };
    "work/not-accepted": {
      readonly itemId: string;
      readonly decision: string;
    };
    "work/not-ready": {
      readonly itemId: string;
      readonly blockedBy?: readonly string[];
    };
    "work/already-claimed": {
      readonly itemId: string;
      readonly agent: string;
    };
    "work/not-claimed": { readonly itemId: string };
    "work/already-done": { readonly itemId: string };
    "work/no-checkpoint": { readonly itemId: string };
    "work/no-check": { readonly itemId: string };
    "work/dirty-tree": { readonly itemId: string; readonly paths?: readonly string[] };
    "work/outside-writes": { readonly itemId: string; readonly paths?: readonly string[] };
    "work/over-budget": {
      readonly itemId: string;
      readonly files?: number;
      readonly lines?: number;
      readonly maxFiles?: number;
      readonly maxLines?: number;
    };
    "work/owner-required": Record<string, never>;
    "work/ledger-invalid": {
      readonly itemId?: string;
      readonly detail?: string;
    };
    "work/invalid-item": { readonly itemId?: string };
    "work/git-failed": { readonly detail?: string };
  }
}

export interface WorkRequest {
  readonly projectId: string;
}

export interface WorkItemRequest extends WorkRequest {
  readonly itemId: string;
}

export interface WorkDecideRequest extends WorkItemRequest {
  readonly decision: WorkDecision;
  readonly reason?: string;
}

export interface WorkClaimRequest extends WorkItemRequest {
  readonly agent: string;
  readonly sessionId?: string;
  readonly worktree?: string;
}

export interface WorkCheckpointRequest extends WorkItemRequest {
  readonly demo?: string;
  readonly note?: string;
}

export interface WorkSubmitRequest extends WorkItemRequest {
  readonly agent: string;
  readonly artifact?: string;
}

export interface WorkCloseRequest extends WorkItemRequest {
  readonly ref?: string;
  readonly note?: string;
}

export interface WorkReleaseRequest extends WorkItemRequest {
  readonly reason?: string;
}

export interface WorkStateValue {
  readonly store: string;
  readonly integration: string | null;
  readonly cycle: CycleView;
  readonly items: readonly ItemView[];
  readonly summary: Summary;
  readonly claims: Readonly<Record<string, Claim>>;
  readonly checkpoints: Readonly<Record<string, readonly Checkpoint[]>>;
}

export interface WorkInboxValue {
  readonly decide: readonly ItemView[];
  readonly blocking: readonly ItemView[];
  readonly active: readonly ItemView[];
  readonly done: readonly ItemView[];
  readonly later: readonly ItemView[];
  readonly stale: readonly ItemView[];
  readonly cycle: CycleView;
}

export type WorkCardValue = ReturnType<typeof itemCard>;
export type WorkConfigValue = StoreConfig;

export interface WorkCheckpointValue {
  readonly checkpoint: Checkpoint;
  readonly over: boolean;
  readonly reason: string;
}

function invalid(message: string): never {
  throw new RemoteError("gateway/bad-request", message, {});
}

function validProject(
  request: WorkRequest | undefined,
): request is WorkRequest {
  return (
    typeof request?.projectId === "string" && request.projectId.length > 0
  );
}

function validItem(
  request: WorkItemRequest | undefined,
): request is WorkItemRequest {
  return (
    request !== undefined
    && validProject(request)
    && typeof request.itemId === "string"
    && request.itemId.length > 0
  );
}

function fail(error: unknown): never {
  if (error instanceof WorkFailure) {
    // The core owns the error taxonomy; the Host only adds the transport
    // envelope. Details are already shaped per code in `core/errors`.
    throw new RemoteError(
      error.code as keyof import("@deepseek-ai/dsh-typert-protocol").RemoteErrorDetailsMap,
      error.message,
      error.details as never,
    );
  }
  throw error;
}

export class WorkService extends TypertRemoteService {
  static inject = ["typertGateway", "workspaceRegistry"];

  constructor(ctx: Context) {
    super(ctx, "metisWork", { namespace: "work" });
  }

  @Remote
  async state(request: WorkRequest): Promise<WorkStateValue> {
    if (!validProject(request)) invalid("work/state requires projectId");
    const root = await projectRoot(this.ctx, request.projectId);
    try {
      const value = evaluate(root);
      return {
        store: value.store,
        integration: value.integration,
        cycle: value.cycle,
        items: value.items,
        summary: value.summary,
        claims: value.claims,
        checkpoints: value.checkpoints,
      };
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  async inbox(request: WorkRequest): Promise<WorkInboxValue> {
    if (!validProject(request)) invalid("work/inbox requires projectId");
    const root = await projectRoot(this.ctx, request.projectId);
    try {
      return inbox(evaluate(root));
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  async card(request: WorkItemRequest): Promise<WorkCardValue> {
    if (!validItem(request)) {
      invalid("work/card requires projectId and itemId");
    }
    const root = await projectRoot(this.ctx, request.projectId);
    try {
      const value = evaluate(root);
      const view = value.items.find(
        (entry) => entry.item.id === request.itemId,
      );
      if (view === undefined) {
        throw new WorkFailure(
          "work/not-found",
          `work item "${request.itemId}" not found`,
          { itemId: request.itemId },
        );
      }
      return itemCard(view);
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  async decide(
    request: WorkDecideRequest,
  ): Promise<{ itemId: string; decision: WorkDecision }> {
    if (this.ctx.invocation?.peer.principal.kind !== "owner") {
      throw new RemoteError(
        "work/owner-required",
        "Only the Host owner may change a decision.",
        {},
      );
    }
    if (!validItem(request)) {
      invalid("work/decide requires projectId and itemId");
    }
    const root = await projectRoot(this.ctx, request.projectId);
    try {
      decideWork(root, request.itemId, request.decision, request.reason);
      return { itemId: request.itemId, decision: request.decision };
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  async claim(request: WorkClaimRequest): Promise<Claim> {
    if (!validItem(request)) {
      invalid("work/claim requires projectId and itemId");
    }
    if (typeof request.agent !== "string" || request.agent.length === 0) {
      invalid("work/claim requires a non-empty agent");
    }
    const root = await projectRoot(this.ctx, request.projectId);
    try {
      return claimWork(root, request.itemId, {
        actor: request.agent,
        ...(request.sessionId === undefined
          ? {}
          : { session: request.sessionId }),
        ...(request.worktree === undefined
          ? {}
          : { worktree: request.worktree }),
      });
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  async release(request: WorkReleaseRequest): Promise<Record<string, never>> {
    if (!validItem(request)) {
      invalid("work/release requires projectId and itemId");
    }
    const root = await projectRoot(this.ctx, request.projectId);
    try {
      releaseWork(root, request.itemId, {
        ...(request.reason === undefined
          ? {}
          : { reason: request.reason }),
      });
      return {};
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  async checkpoint(
    request: WorkCheckpointRequest,
  ): Promise<WorkCheckpointValue> {
    if (!validItem(request)) {
      invalid("work/checkpoint requires projectId and itemId");
    }
    if (request.demo !== undefined && typeof request.demo !== "string") {
      invalid("work/checkpoint demo must be a string");
    }
    if (request.note !== undefined && typeof request.note !== "string") {
      invalid("work/checkpoint note must be a string");
    }
    const root = await projectRoot(this.ctx, request.projectId);
    try {
      return checkpointWork(root, request.itemId, {
        ...(request.demo === undefined ? {} : { demo: request.demo }),
        ...(request.note === undefined ? {} : { note: request.note }),
      });
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  async submit(request: WorkSubmitRequest): Promise<SubmitResult> {
    if (!validItem(request)) {
      invalid("work/submit requires projectId and itemId");
    }
    if (typeof request.agent !== "string" || request.agent.length === 0) {
      invalid("work/submit requires a non-empty agent");
    }
    if (request.artifact !== undefined && typeof request.artifact !== "string") {
      invalid("work/submit artifact must be a string");
    }
    const root = await projectRoot(this.ctx, request.projectId);
    try {
      return submitWork(root, request.itemId, {
        actor: request.agent,
        runner: new ShellRunner(),
        ...(request.artifact === undefined
          ? {}
          : { artifact: request.artifact }),
      });
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  async close(request: WorkCloseRequest): Promise<Closure> {
    if (this.ctx.invocation?.peer.principal.kind !== "owner") {
      throw new RemoteError(
        "work/owner-required",
        "Only the Host owner may close a work item.",
        {},
      );
    }
    if (!validItem(request)) {
      invalid("work/close requires projectId and itemId");
    }
    if (request.ref !== undefined && typeof request.ref !== "string") {
      invalid("work/close ref must be a string");
    }
    if (request.note !== undefined && typeof request.note !== "string") {
      invalid("work/close note must be a string");
    }
    const root = await projectRoot(this.ctx, request.projectId);
    try {
      return closeWork(root, request.itemId, {
        ...(request.ref === undefined ? {} : { ref: request.ref }),
        ...(request.note === undefined ? {} : { note: request.note }),
      });
    } catch (error: unknown) {
      fail(error);
    }
  }

  @Remote
  async delete(request: WorkItemRequest): Promise<{ readonly deleted: boolean }> {
    if (this.ctx.invocation?.peer.principal.kind !== "owner") {
      throw new RemoteError(
        "work/owner-required",
        "Only the Host owner may delete a work item.",
        {},
      );
    }
    if (!validItem(request)) {
      invalid("work/delete requires projectId and itemId");
    }
    const root = await projectRoot(this.ctx, request.projectId);
    try {
      return { deleted: deleteWork(root, request.itemId) };
    } catch (error: unknown) {
      fail(error);
    }
  }
}
