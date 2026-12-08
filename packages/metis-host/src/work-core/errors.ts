export type WorkErrorCode =
  | "work/not-found"
  | "work/space-not-found"
  | "work/invalid-input"
  | "work/invalid-transition"
  | "work/hierarchy-violation"
  | "work/dependency-cycle"
  | "work/blocked"
  | "work/leased"
  | "work/not-leased"
  | "work/owner-required"
  | "work/verification-failed"
  | "work/artifact-not-found"
  | "work/git-failed"
  | "work/storage-error";

export class WorkError extends Error {
  readonly code: WorkErrorCode;
  readonly details: Record<string, unknown>;

  constructor(
    code: WorkErrorCode,
    message: string,
    details: Record<string, unknown> = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "WorkError";
    this.code = code;
    this.details = details;
  }
}

export function isWorkError(
  error: unknown,
  code?: WorkErrorCode,
): error is WorkError {
  if (!(error instanceof WorkError)) {
    return false;
  }
  return code === undefined || error.code === code;
}
