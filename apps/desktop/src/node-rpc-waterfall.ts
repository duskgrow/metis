import type { MetisNodeHandle, MetisWaterfallMeta } from "@metis/dsh-adapter";
import type { IpcResult, StreamEvent } from "./ipc-contract.js";

export type ApprovalOutcome = "allowed-once" | "rejected" | "cancelled";
export interface QuestionAnswerItem {
  readonly id: string;
  readonly selected: string[];
  readonly custom?: string;
}
export interface StructuredQuestionAnswer {
  readonly answers: QuestionAnswerItem[];
}
interface QuestionMeta {
  readonly id: string;
  readonly optionLabels: readonly string[];
}
interface PendingApproval {
  readonly sessionId?: string;
  readonly toolName?: string;
  readonly resolve: (outcome: ApprovalOutcome) => void;
  readonly cleanup: () => void;
}
interface PendingQuestion {
  readonly sessionId?: string;
  readonly resolve: (answer: StructuredQuestionAnswer | undefined) => void;
  readonly questions: readonly QuestionMeta[];
  readonly cleanup: () => void;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmptyStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;

function toCloneableJson(value: unknown, depth = 0): unknown {
  if (
    depth > 8 ||
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  )
    return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value))
    return value.map((item) => toCloneableJson(item, depth + 1));
  if (!isRecord(value)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "agent" || k === "signal") continue;
    const clean = toCloneableJson(v, depth + 1);
    if (clean !== undefined) out[k] = clean;
  }
  return out;
}

export function mapApprovalDecision(
  decision: string,
): ApprovalOutcome | undefined {
  switch (decision.trim().toLowerCase()) {
    case "allow_once":
    case "allow_session":
    case "allow":
    case "approve":
    case "always":
    case "allowed-once":
      return "allowed-once";
    case "deny":
    case "reject":
    case "rejected":
      return "rejected";
    case "cancel":
    case "cancelled":
      return "cancelled";
    default:
      return undefined;
  }
}

export function normalizeQuestionAnswer(
  questionId: string,
  rawAnswer: unknown,
  questions: readonly QuestionMeta[] = [],
): StructuredQuestionAnswer {
  const defaultId = questions[0]?.id ?? questionId;
  const optionLabels = questions[0]?.optionLabels ?? [];
  const toItem = (r: Record<string, unknown>): QuestionAnswerItem => {
    const id = nonEmptyStr(r.id) ?? defaultId;
    const selected = Array.isArray(r.selected)
      ? r.selected.filter((s): s is string => typeof s === "string")
      : [];
    const custom =
      typeof r.custom === "string" && r.custom.length > 0
        ? r.custom
        : undefined;
    return { id, selected, ...(custom !== undefined ? { custom } : {}) };
  };
  if (isRecord(rawAnswer) && Array.isArray(rawAnswer.answers)) {
    return { answers: rawAnswer.answers.filter(isRecord).map(toItem) };
  }
  if (isRecord(rawAnswer)) return { answers: [toItem(rawAnswer)] };
  if (Array.isArray(rawAnswer)) {
    return {
      answers: [
        {
          id: defaultId,
          selected: rawAnswer.filter((s): s is string => typeof s === "string"),
        },
      ],
    };
  }
  const text =
    typeof rawAnswer === "string" ? rawAnswer : String(rawAnswer ?? "");
  return optionLabels.includes(text)
    ? { answers: [{ id: defaultId, selected: [text] }] }
    : { answers: [{ id: defaultId, selected: [], custom: text }] };
}

function extractQuestionMeta(rawQuestions: unknown): {
  readonly cleanQuestions: unknown[];
  readonly meta: QuestionMeta[];
} {
  if (!Array.isArray(rawQuestions)) return { cleanQuestions: [], meta: [] };
  const cleanQuestions: unknown[] = [];
  const meta: QuestionMeta[] = [];
  for (const item of rawQuestions) {
    if (!isRecord(item)) continue;
    const clean = toCloneableJson(item);
    if (clean !== undefined) cleanQuestions.push(clean);
    const id = nonEmptyStr(item.id);
    if (!id) continue;
    const optionLabels = Array.isArray(item.options)
      ? item.options
          .filter(isRecord)
          .map((opt) => nonEmptyStr(opt.label))
          .filter((l): l is string => l !== undefined)
      : [];
    meta.push({ id, optionLabels });
  }
  return { cleanQuestions, meta };
}

export class NodeWaterfallRegistry {
  private readonly nodeId: string;
  private readonly emit: (event: StreamEvent) => void;
  private readonly now: () => number;
  private readonly nextId: () => string;
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly sessionApprovalGrants = new Set<string>();
  private readonly unsubs: Array<() => void> = [];

  private approvalGrantKey(sessionId: string | undefined, toolName: string | undefined): string | undefined {
    if (!sessionId || !toolName) return undefined;
    return `${sessionId}\0${toolName}`;
  }

  constructor(
    nodeId: string,
    handle: MetisNodeHandle,
    emit: (event: StreamEvent) => void,
    now: () => number,
    nextId: () => string,
  ) {
    this.nodeId = nodeId;
    this.emit = emit;
    this.now = now;
    this.nextId = nextId;
    this.registerListeners(handle);
  }

  private disposeListeners(): void {
    for (const unsub of this.unsubs) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
    }
    this.unsubs.length = 0;
  }

  private registerListeners(handle: MetisNodeHandle): void {
    try {
      this.unsubs.push(
        handle.onWaterfall("approval/request", (payload, meta) =>
          this.handleApproval(payload, meta),
        ),
      );
      this.unsubs.push(
        handle.onWaterfall("user-questions/request", (payload, meta) =>
          this.handleQuestion(payload, meta),
        ),
      );
    } catch {
      /* remote event bus unavailable on degraded handles */
    }
  }

  /** Move waterfall registrations to a replacement node connection handle. */
  rebind(handle: MetisNodeHandle): void {
    this.cancelPending(true);
    this.disposeListeners();
    this.registerListeners(handle);
  }

  private cancelPending(emitResolved: boolean): void {
    for (const [callId, entry] of this.pendingApprovals) {
      entry.cleanup();
      entry.resolve("cancelled");
      if (emitResolved) {
        this.emitApprovalResolved(callId, entry.sessionId, "cancelled");
      }
    }
    this.pendingApprovals.clear();
    for (const [callId, entry] of this.pendingQuestions) {
      entry.cleanup();
      entry.resolve(undefined);
      if (emitResolved) {
        this.emitQuestionResolved(callId, entry.sessionId, "cancelled");
      }
    }
    this.pendingQuestions.clear();
  }

  private emitApprovalResolved(
    callId: string,
    sessionId: string | undefined,
    outcome: ApprovalOutcome,
  ): void {
    this.emit({
      type: "approval.resolved",
      nodeId: this.nodeId,
      ...(sessionId !== undefined ? { sessionId } : {}),
      timestamp: this.now(),
      payload: {
        id: callId,
        approvalId: callId,
        callId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        outcome,
      },
    });
  }

  private emitQuestionResolved(
    callId: string,
    sessionId: string | undefined,
    outcome: "answered" | "cancelled",
  ): void {
    this.emit({
      type: "question.resolved",
      nodeId: this.nodeId,
      ...(sessionId !== undefined ? { sessionId } : {}),
      timestamp: this.now(),
      payload: {
        id: callId,
        questionId: callId,
        callId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        outcome,
      },
    });
  }

  private handleApproval(
    payload: unknown,
    meta: MetisWaterfallMeta,
  ): Promise<ApprovalOutcome | undefined> {
    if (meta.signal?.aborted) return Promise.resolve("cancelled");
    const rec = isRecord(payload) ? payload : {};
    const sessionId = nonEmptyStr(meta.agentId) ?? nonEmptyStr(rec.sessionId);
    const callId =
      nonEmptyStr(rec.callId) ??
      nonEmptyStr(rec.approvalId) ??
      nonEmptyStr(rec.id) ??
      this.nextId();
    const toolName = nonEmptyStr(rec.toolName) ?? "tool";
    const grantKey = this.approvalGrantKey(sessionId, toolName);
    if (grantKey !== undefined && this.sessionApprovalGrants.has(grantKey)) {
      return Promise.resolve("allowed-once");
    }

    return new Promise<ApprovalOutcome | undefined>((resolve) => {
      const onAbort = (): void => {
        if (this.pendingApprovals.delete(callId)) {
          this.emitApprovalResolved(callId, sessionId, "cancelled");
          resolve("cancelled");
        }
      };
      meta.signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingApprovals.set(callId, {
        sessionId,
        toolName,
        resolve,
        cleanup: () => meta.signal?.removeEventListener("abort", onAbort),
      });

      const displayReason = isRecord(rec.displayReason)
        ? toCloneableJson(rec.displayReason)
        : undefined;
      this.emit({
        type: "approval.requested",
        nodeId: this.nodeId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        timestamp: this.now(),
        payload: {
          id: callId,
          approvalId: callId,
          callId,
          ...(sessionId !== undefined ? { sessionId } : {}),
          toolName,
          ...(typeof rec.reason === "string" ? { reason: rec.reason } : {}),
          ...(displayReason !== undefined ? { displayReason } : {}),
        },
      });
    });
  }

  private handleQuestion(
    payload: unknown,
    meta: MetisWaterfallMeta,
  ): Promise<StructuredQuestionAnswer | undefined> {
    if (meta.signal?.aborted) return Promise.resolve(undefined);
    const rec = isRecord(payload) ? payload : {};
    const sessionId = nonEmptyStr(meta.agentId) ?? nonEmptyStr(rec.sessionId);
    const wait = isRecord(rec.wait) ? rec.wait : undefined;
    const callId =
      nonEmptyStr(wait?.callId) ??
      nonEmptyStr(rec.callId) ??
      nonEmptyStr(rec.questionId) ??
      this.nextId();
    const { cleanQuestions, meta: questionMeta } = extractQuestionMeta(
      rec.questions,
    );

    return new Promise<StructuredQuestionAnswer | undefined>((resolve) => {
      const onAbort = (): void => {
        if (this.pendingQuestions.delete(callId)) {
          this.emitQuestionResolved(callId, sessionId, "cancelled");
          resolve(undefined);
        }
      };
      meta.signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingQuestions.set(callId, {
        sessionId,
        resolve,
        questions: questionMeta,
        cleanup: () => meta.signal?.removeEventListener("abort", onAbort),
      });

      const cleanWait = wait ? toCloneableJson(wait) : undefined;
      this.emit({
        type: "question.requested",
        nodeId: this.nodeId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        timestamp: this.now(),
        payload: {
          id: callId,
          questionId: callId,
          callId,
          ...(sessionId !== undefined ? { sessionId } : {}),
          questions: cleanQuestions,
          ...(cleanWait !== undefined ? { wait: cleanWait } : {}),
        },
      });
    });
  }

  hasPendingApproval(approvalId: string): boolean {
    return this.pendingApprovals.has(approvalId);
  }

  respondApproval(
    approvalId: string,
    decision: string,
    rememberSession?: boolean,
  ): IpcResult<{ readonly resolved: boolean }> {
    const outcome = mapApprovalDecision(decision);
    if (!outcome)
      return {
        ok: false,
        error: `invalid_approval_decision:${decision}`,
        code: "INVALID_REQUEST",
      };
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) return { ok: true, data: { resolved: false } };
    const normalizedDecision = decision.trim().toLowerCase();
    if (
      outcome === "allowed-once" &&
      (rememberSession === true ||
        normalizedDecision === "allow_session" ||
        normalizedDecision === "always")
    ) {
      const grantKey = this.approvalGrantKey(entry.sessionId, entry.toolName);
      if (grantKey !== undefined) this.sessionApprovalGrants.add(grantKey);
    }
    this.pendingApprovals.delete(approvalId);
    entry.cleanup();
    entry.resolve(outcome);
    this.emitApprovalResolved(approvalId, entry.sessionId, outcome);
    return { ok: true, data: { resolved: true } };
  }

  async respondQuestion(
    handle: MetisNodeHandle,
    sessionId: string,
    questionId: string,
    rawAnswer: unknown,
  ): Promise<IpcResult<unknown>> {
    const entry = this.pendingQuestions.get(questionId);
    const structured = normalizeQuestionAnswer(
      questionId,
      rawAnswer,
      entry?.questions,
    );
    if (entry) {
      this.pendingQuestions.delete(questionId);
      entry.cleanup();
      entry.resolve(structured);
      this.emitQuestionResolved(
        questionId,
        entry.sessionId ?? sessionId,
        "answered",
      );
      return { ok: true, data: { resolved: true } };
    }
    const data = await handle.invoke("userQuestions", "answer", [
      sessionId,
      questionId,
      structured,
    ]);
    this.emitQuestionResolved(questionId, sessionId, "answered");
    return { ok: true, data };
  }

  dispose(): void {
    this.disposeListeners();
    this.cancelPending(false);
  }
}
