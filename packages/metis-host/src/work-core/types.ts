export type SpaceKind = "git" | "directory" | "global";

export interface Space {
  id: string;
  kind: SpaceKind;
  name: string;
  rootPath: string | null;
  gitCommonDir: string | null;
  integrationBranch: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Two-level hierarchy cap: `goal` is always top-level; `task` is either a
 * standalone top-level card or a leaf child under a `goal`.
 */
export type ItemKind = "goal" | "task";

export type ItemState =
  | "inbox"
  | "todo"
  | "in_progress"
  | "review"
  | "done"
  | "deferred"
  | "dropped";

export type ReviewPolicy = "auto" | "human";

export type VerificationKind = "none" | "artifact" | "command" | "git";

export type VerificationSpec =
  | {
    kind: "none";
  }
  | {
    kind: "artifact";
    requiredNames?: string[];
    minCount?: number;
  }
  | {
    kind: "command";
    run: string;
    cwd?: string;
    timeoutSec?: number;
  }
  | {
    kind: "git";
    command?: string;
    timeoutSec?: number;
    /** Run checks against an ephemeral/reusable isolated view of HEAD. */
    isolated?: boolean;
    allowDirty?: boolean;
  };

export type ItemRefKind = "file" | "doc" | "url" | "item" | "commit";

export interface ItemRef {
  kind: ItemRefKind;
  target: string;
  label?: string;
}

export type ItemPriority = "p0" | "p1" | "p2" | "p3";

export interface ItemIntent {
  title: string;
  why: string;
  goal: string;
  reviewPolicy: ReviewPolicy;
  refs: ItemRef[];
  tags: string[];
  priority?: ItemPriority;
}

export interface WorkPlanStep {
  text: string;
  done: boolean;
}

export type EstimatedSize = "small" | "medium" | "large";

export interface WorkPlan {
  summary: string;
  steps: WorkPlanStep[];
  expectedScope: string[];
  estimatedSize?: EstimatedSize;
  verification?: VerificationSpec;
  updatedAt: string;
  updatedBy: string;
}

export interface WorkLease {
  actor: string;
  sessionId: string | null;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
}

export interface WorkItem {
  id: string;
  spaceId: string;
  kind: ItemKind;
  parentId: string | null;
  batchId: string | null;
  state: ItemState;
  intent: ItemIntent;
  verification: VerificationSpec;
  dependsOn: string[];
  /** Links follow-up cards created during post-delivery investigation back to an origin card. */
  relatedTo: string[];
  plan: WorkPlan | null;
  lease: WorkLease | null;
  /** Rationale recorded on deferred, dropped, reopen, or reject transitions. */
  stateReason: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export type BatchState = "suggested" | "active" | "completed" | "dismissed";

export interface WorkBatch {
  id: string;
  spaceId: string;
  title: string;
  rationale: string;
  sharedApproach: string;
  state: BatchState;
  suggestedItemIds?: readonly string[];
  proposedBy: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Distinguishes zero-token automatic `turn/end` traces from model-authored
 * structured handoff notes.
 */
export type HandoffKind = "turn_trace" | "handoff";

export interface HandoffEntry {
  id: string;
  itemId: string;
  kind: HandoffKind;
  actor: string;
  sessionId: string | null;
  summary: string;
  decisions: string[];
  pitfalls: string[];
  nextStep: string | null;
  changedPaths: string[];
  createdAt: string;
}

export interface ArtifactRecord {
  id: string;
  itemId: string;
  deliveryId: string | null;
  name: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  sourcePath: string | null;
  createdAt: string;
}

export type VerificationStatus = "running" | "passed" | "failed" | "error";

export interface GitDiffSummary {
  baseRef: string;
  headCommit: string;
  filesChanged: number;
  insertions: number;
  deletions: number;
  files: string[];
  isolated: boolean;
}

export interface VerificationResult {
  status: VerificationStatus;
  kind: VerificationKind;
  command: string | null;
  exitCode: number | null;
  durationMs: number;
  outputSummary: string;
  outputSha256: string | null;
  gitDiffSummary: GitDiffSummary | null;
  startedAt: string;
  finishedAt: string | null;
}

export type DeliveryStatus =
  | "verifying"
  | "needs_review"
  | "accepted"
  | "rejected"
  | "verification_failed";

export interface DeliveryRecord {
  id: string;
  itemId: string;
  attempt: number;
  actor: string;
  sessionId: string | null;
  summary: string;
  howToExperience: string;
  artifactIds: string[];
  verification: VerificationResult | null;
  status: DeliveryStatus;
  reviewNote: string | null;
  reviewedBy: string | null;
  createdAt: string;
  finalizedAt: string | null;
}

export interface ChildSummary {
  total: number;
  done: number;
}

export interface ItemView extends WorkItem {
  blocked: boolean;
  blockedBy: string[];
  childSummary: ChildSummary | null;
  latestHandoff: HandoffEntry | null;
  latestDelivery: DeliveryRecord | null;
}

export interface WorkChangeEvent {
  seq: number;
  spaceId: string;
  type: string;
  itemId?: string;
  batchId?: string;
  at: string;
}

export interface StatusCounts {
  inbox: number;
  todo: number;
  readyTodo: number;
  blockedTodo: number;
  inProgress: number;
  review: number;
  done: number;
  deferred: number;
  dropped: number;
}

export interface NextActionHint {
  action: string;
  itemId?: string;
  batchId?: string;
  summary: string;
}

export interface StatusOverview {
  space: Space;
  counts: StatusCounts;
  needsReview: ItemView[];
  inbox: ItemView[];
  inProgress: ItemView[];
  readyTodo: ItemView[];
  blockedTodo: ItemView[];
  recentDoneCount: number;
  suggestedBatches: WorkBatch[];
  nextActions: NextActionHint[];
}

export interface SearchQuery {
  spaceId?: string;
  query: string;
  states?: ItemState[];
  tags?: string[];
  createdAfter?: string;
  createdBefore?: string;
  limit?: number;
}

export type SearchMatchField =
  | "title"
  | "why"
  | "goal"
  | "plan"
  | "handoff"
  | "delivery"
  | "tags";

export interface SearchHit {
  item: ItemView;
  snippet: string;
  matchedIn: SearchMatchField[];
}
