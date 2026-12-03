/**
 * Work ledger data model.
 *
 * The store keeps judgment: an item's decision, exit criteria, check, write set
 * and dependency edges. Execution state (claims, checkpoints, submissions) and
 * proof (receipts) are separate, so no stored field has to guess what is true
 * now. The store lives outside every project; nothing here is a project file.
 */

export type Decision = "proposed" | "accepted" | "deferred" | "dropped";
export type WorkDecision = Decision;
export type Area = string;
export type Severity = string;
export type CheckKind = "demo" | "cmd" | "file" | "grep";
export type Phase =
  | Decision
  | "ready"
  | "blocked"
  | "claimed"
  | "checkpointed"
  | "submitted"
  | "rejected"
  | "verified"
  | "done";

export type Verdict = "runner" | "ci" | "owner";
export type Principal = "host" | "ci" | "owner";

export interface CheckSpec {
  readonly kind: CheckKind;
  readonly run?: string;
  readonly path?: string;
  readonly pattern?: string;
  readonly timeoutSeconds?: number;
  readonly script?: string;
}

export interface WorkItem {
  readonly schema: 1;
  readonly id: string;
  readonly title: string;
  readonly area: Area;
  readonly severity?: Severity;
  readonly decision: Decision;
  readonly owner: string;
  readonly opened: string;
  readonly decidedAt?: string;
  readonly reason?: string;
  readonly exit?: string;
  readonly check?: CheckSpec;
  readonly evidence: readonly string[];
  /** Paths the delivery may touch. Empty means "unrestricted". */
  readonly writes: readonly string[];
  readonly dependsOn: readonly string[];
  readonly reviewFiles?: number;
  readonly reviewLines?: number;
}

export interface Receipt {
  readonly schema: 1;
  readonly item: string;
  readonly commit: string;
  readonly checkHash: string;
  readonly kind: CheckKind;
  readonly exitCode: number;
  readonly outputSha256?: string;
  readonly durationMs?: number;
  readonly artifact?: string;
  readonly via: Verdict;
  readonly principal: Principal;
  readonly attempt: number;
  readonly at: string;
}

export interface Checkpoint {
  readonly id: string;
  readonly at: string;
  readonly actor: string;
  readonly base: string;
  readonly head: string | null;
  readonly files: number;
  readonly lines: number;
  readonly over: boolean;
  readonly overReason: "files" | "lines" | null;
  readonly demo: string | null;
  readonly note: string | null;
}

export interface Claim {
  readonly id: string;
  readonly actor: string;
  readonly session: string | null;
  readonly worktree: string | null;
  readonly base: string;
  readonly startedAt: string;
  readonly leaseUntil: number;
  readonly expired: boolean;
}

export interface Submission {
  readonly at: string;
  readonly commit: string;
  readonly attempt: number;
  /** `null` while the runner has not answered yet. */
  readonly rejected: boolean | null;
  readonly detail: string | null;
}

export interface Closure {
  readonly id: string;
  readonly at: string;
  readonly ref: string | null;
  readonly note: string | null;
}

export interface Gate {
  readonly over: boolean;
  readonly reason: "within-budget" | "files" | "lines" | "no-checkpoint";
  readonly latest: Checkpoint | null;
}

export interface ItemView {
  readonly item: WorkItem;
  readonly phase: Phase;
  readonly blockedBy: readonly string[];
  readonly receipt: Receipt | null;
  readonly closure: Closure | null;
  readonly checkState: "pass" | "fail" | "unrun" | "demo" | "none";
  readonly claim: Claim | null;
  readonly submission: Submission | null;
  readonly gate: Gate;
}

export interface Cycle {
  readonly schema: 1;
  readonly id: string;
  readonly horizon: string;
  readonly ids: readonly string[];
  readonly demo: readonly string[];
}

export interface CycleView {
  readonly cycle: Cycle | null;
  readonly done: readonly string[];
  readonly blocked: readonly string[];
  readonly remaining: readonly string[];
}

export interface Summary {
  readonly total: number;
  readonly byDecision: Readonly<Record<Decision, number>>;
  readonly byPhase: Readonly<Record<Phase, number>>;
  readonly cycleDone: number;
  readonly cycleTotal: number;
}

export interface StoreProject {
  readonly schema: 1;
  readonly root: string;
  readonly remote?: string;
  readonly firstCommit?: string;
  readonly integration?: string;
}

export type PolicyMode = "advisory" | "enforced";

export interface StoreConfig {
  readonly schema: 1;
  readonly areas: readonly string[];
  readonly severities: readonly string[];
  readonly budget: PolicyMode;
  readonly writes: PolicyMode;
  readonly runnerTimeout: number;
}

export interface RuntimeView {
  readonly claims: Readonly<Record<string, Claim>>;
  readonly checkpoints: Readonly<Record<string, readonly Checkpoint[]>>;
  readonly submissions: Readonly<Record<string, Submission>>;
  readonly attempts: Readonly<Record<string, number>>;
  readonly closures: Readonly<Record<string, Closure>>;
  readonly events: readonly RuntimeEvent[];
  readonly invalidLines: number;
}

export interface WorkState {
  readonly root: string;
  readonly store: string;
  readonly projectKey: string;
  readonly integration: string | null;
  readonly severityOrder: readonly string[];
  readonly cycle: CycleView;
  readonly items: readonly ItemView[];
  readonly summary: Summary;
  readonly claims: Readonly<Record<string, Claim>>;
  readonly checkpoints: Readonly<Record<string, readonly Checkpoint[]>>;
}

export interface Inbox {
  readonly decide: readonly ItemView[];
  readonly blocking: readonly ItemView[];
  readonly active: readonly ItemView[];
  readonly done: readonly ItemView[];
  readonly later: readonly ItemView[];
  readonly stale: readonly ItemView[];
  readonly cycle: CycleView;
}

export interface SubmitResult {
  readonly ok: boolean;
  readonly phase: Phase;
  readonly attempt: number;
  readonly detail: string;
  readonly receipt: Receipt | null;
}

export interface RunnerResult {
  readonly exitCode: number;
  readonly output: string;
  readonly durationMs: number;
}

export interface Runner {
  run(
    check: CheckSpec,
    options: { root: string; commit: string; timeoutSeconds: number },
  ): RunnerResult;
}

export interface StoreOptions {
  readonly storeRoot?: string;
  readonly integration?: string;
  readonly now?: Date;
}

export type EvaluateOptions = StoreOptions;
export type RuntimeOptions = StoreOptions;

export type RuntimeEvent =
  | {
    readonly type: "claim";
    readonly at: string;
    readonly id: string;
    readonly actor: string;
    readonly session: string | null;
    readonly worktree: string | null;
    readonly base: string;
    readonly leaseUntil: number;
  }
  | {
    readonly type: "heartbeat";
    readonly at: string;
    readonly id: string;
    readonly leaseUntil: number;
  }
  | { readonly type: "checkpoint"; readonly checkpoint: Checkpoint }
  | {
    readonly type: "submit";
    readonly at: string;
    readonly id: string;
    readonly commit: string;
    readonly attempt: number;
  }
  | {
    readonly type: "result";
    readonly at: string;
    readonly id: string;
    readonly attempt: number;
    readonly ok: boolean;
    readonly detail: string;
    readonly exitCode: number;
  }
  | {
    readonly type: "release";
    readonly at: string;
    readonly id: string;
    readonly reason: string | null;
  }
  | { readonly type: "expire"; readonly at: string; readonly id: string }
  | {
    readonly type: "close";
    readonly at: string;
    readonly id: string;
    readonly ref: string | null;
    readonly note: string | null;
  }
  | { readonly type: "delete"; readonly at: string; readonly id: string };
