export type WorkErrorCode =
  | "work/not-found"
  | "work/not-accepted"
  | "work/not-ready"
  | "work/already-claimed"
  | "work/not-claimed"
  | "work/already-done"
  | "work/no-checkpoint"
  | "work/no-check"
  | "work/dirty-tree"
  | "work/outside-writes"
  | "work/over-budget"
  | "work/ledger-invalid"
  | "work/invalid-item"
  | "work/owner-required"
  | "work/git-failed";

export class WorkError extends Error {
  constructor(
    readonly code: WorkErrorCode,
    message: string,
    readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = "WorkError";
  }
}
