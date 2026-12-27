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
  readonly strict: boolean;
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

function isStructuredQuestionPayload(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (Array.isArray(value.answers)) {
    return (
      value.answers.length > 0 &&
      value.answers.every(
        (item) =>
          isRecord(item) &&
          (typeof item.id === "string" ||
            Array.isArray(item.selected) ||
            typeof item.custom === "string"),
      )
    );
  }
  if (Array.isArray(value.selected)) {
    return value.selected.every((s) => typeof s === "string");
  }
  return false;
}

function mapSelectionsForQuestion(
  rawSelected: readonly string[],
  rawCustom: string | undefined,
  optionLabels: readonly string[],
): { readonly selected: string[]; readonly custom?: string } {
  if (optionLabels.length === 0) {
    const deduped: string[] = [];
    for (const s of rawSelected) {
      if (s.length > 0 && !deduped.includes(s)) deduped.push(s);
    }
    return {
      selected: deduped,
      ...(rawCustom !== undefined && rawCustom.length > 0 ? { custom: rawCustom } : {}),
    };
  }
  const selected: string[] = [];
  const unmatched: string[] = [];
  for (const s of rawSelected) {
    if (s.length === 0) continue;
    if (optionLabels.includes(s)) {
      if (!selected.includes(s)) selected.push(s);
    } else if (!unmatched.includes(s)) {
      unmatched.push(s);
    }
  }
  const customParts: string[] = [];
  if (rawCustom !== undefined && rawCustom.length > 0) customParts.push(rawCustom);
  for (const extra of unmatched) {
    if (!customParts.includes(extra)) customParts.push(extra);
  }
  const custom = customParts.length > 0 ? customParts.join("; ") : undefined;
  return {
    selected,
    ...(custom !== undefined ? { custom } : {}),
  };
}

function normalizeSingleAnswerItem(
  r: Record<string, unknown>,
  fallbackId: string,
  optionLabels: readonly string[],
  forceId?: string,
): QuestionAnswerItem {
  const id = forceId ?? nonEmptyStr(r.id) ?? fallbackId;
  const rawSelected = Array.isArray(r.selected)
    ? r.selected.filter((s): s is string => typeof s === "string")
    : [];
  const rawCustom =
    typeof r.custom === "string" && r.custom.length > 0 ? r.custom : undefined;
  if (rawSelected.length === 0 && rawCustom === undefined && typeof r.answer === "string") {
    const answerText = r.answer;
    if (optionLabels.includes(answerText)) {
      return { id, selected: [answerText] };
    }
    return { id, selected: [], ...(answerText.length > 0 ? { custom: answerText } : {}) };
  }
  const mapped = mapSelectionsForQuestion(rawSelected, rawCustom, optionLabels);
  return {
    id,
    selected: mapped.selected,
    ...(mapped.custom !== undefined ? { custom: mapped.custom } : {}),
  };
}

function parseSemanticPrefixString(
  raw: string,
): { readonly selected: string[]; readonly custom?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const customOnlyPrefix = "[Custom Answer — No Preset Option Selected]:";
  if (trimmed.startsWith(customOnlyPrefix)) {
    const custom = trimmed.slice(customOnlyPrefix.length).trim();
    return custom ? { selected: [], custom } : null;
  }
  const singlePrefix = "[Selected Option]:";
  const multiPrefix = "[Selected Options]:";
  const supplementMarker = "[Additional User Supplement / Constraint]:";
  let rest = "";
  let isMulti = false;
  if (trimmed.startsWith(singlePrefix)) {
    rest = trimmed.slice(singlePrefix.length);
  } else if (trimmed.startsWith(multiPrefix)) {
    rest = trimmed.slice(multiPrefix.length);
    isMulti = true;
  } else {
    return null;
  }
  const suppIdx = rest.indexOf(supplementMarker);
  const selPart = (suppIdx >= 0 ? rest.slice(0, suppIdx) : rest).trim();
  const customPart =
    suppIdx >= 0
      ? rest.slice(suppIdx + supplementMarker.length).trim()
      : undefined;
  const selected = isMulti
    ? selPart
        .split(/\s*[,，]\s*/)
        .map((s) => s.trim())
        .filter(Boolean)
    : selPart
      ? [selPart]
      : [];
  if (selected.length === 0 && !customPart) return null;
  return {
    selected,
    ...(customPart ? { custom: customPart } : {}),
  };
}

export function normalizeQuestionAnswer(
  questionId: string,
  rawAnswer: unknown,
  questions: readonly QuestionMeta[] = [],
): StructuredQuestionAnswer {
  let input: unknown = rawAnswer;
  if (typeof rawAnswer === "string") {
    const trimmed = rawAnswer.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isStructuredQuestionPayload(parsed)) {
          input = parsed;
        }
      } catch {
        // Keep raw string as plain custom answer text.
      }
    }
  }

  const defaultId = questions[0]?.id ?? questionId;
  const firstOptionLabels = questions[0]?.optionLabels ?? [];

  if (isRecord(input) && Array.isArray(input.answers)) {
    const rawItems = input.answers.filter(isRecord);
    if (questions.length > 0) {
      const byId = new Map<string, Record<string, unknown>>();
      for (const item of rawItems) {
        const itemId = nonEmptyStr(item.id);
        if (itemId && !byId.has(itemId)) {
          byId.set(itemId, item);
        }
      }
      const answers = questions.map((meta, idx) => {
        const matched =
          byId.get(meta.id) ??
          (rawItems[idx] && !nonEmptyStr(rawItems[idx]!.id) ? rawItems[idx] : undefined) ??
          (questions.length === 1 && rawItems.length === 1 ? rawItems[0] : undefined);
        if (!matched) {
          return { id: meta.id, selected: [] };
        }
        return normalizeSingleAnswerItem(matched, meta.id, meta.optionLabels, meta.id);
      });
      return { answers };
    }
    const seenIds = new Set<string>();
    const answers: QuestionAnswerItem[] = [];
    for (let i = 0; i < rawItems.length; i += 1) {
      const item = normalizeSingleAnswerItem(
        rawItems[i]!,
        i === 0 ? defaultId : `${defaultId}-${i + 1}`,
        [],
      );
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      answers.push(item);
    }
    return { answers };
  }

  if (isRecord(input)) {
    if (questions.length > 1) {
      const targetId = nonEmptyStr(input.id) ?? questions[0]!.id;
      return {
        answers: questions.map((meta) =>
          meta.id === targetId
            ? normalizeSingleAnswerItem(input, meta.id, meta.optionLabels, meta.id)
            : { id: meta.id, selected: [] },
        ),
      };
    }
    return {
      answers: [normalizeSingleAnswerItem(input, defaultId, firstOptionLabels, questions[0]?.id)],
    };
  }

  if (Array.isArray(input)) {
    const strs = input.filter((s): s is string => typeof s === "string");
    const mapped = mapSelectionsForQuestion(strs, undefined, firstOptionLabels);
    const firstItem: QuestionAnswerItem = {
      id: defaultId,
      selected: mapped.selected,
      ...(mapped.custom !== undefined ? { custom: mapped.custom } : {}),
    };
    if (questions.length > 1) {
      return {
        answers: [
          firstItem,
          ...questions.slice(1).map((meta) => ({ id: meta.id, selected: [] })),
        ],
      };
    }
    return { answers: [firstItem] };
  }

  const text = typeof input === "string" ? input : String(input ?? "");
  const semanticParsed = parseSemanticPrefixString(text);
  let firstItem: QuestionAnswerItem;
  if (semanticParsed) {
    const mapped = mapSelectionsForQuestion(
      semanticParsed.selected,
      semanticParsed.custom,
      firstOptionLabels,
    );
    firstItem = {
      id: defaultId,
      selected: mapped.selected,
      ...(mapped.custom !== undefined ? { custom: mapped.custom } : {}),
    };
  } else {
    firstItem = firstOptionLabels.includes(text)
      ? { id: defaultId, selected: [text] }
      : { id: defaultId, selected: [], ...(text.length > 0 ? { custom: text } : {}) };
  }
  if (questions.length > 1) {
    return {
      answers: [
        firstItem,
        ...questions.slice(1).map((meta) => ({ id: meta.id, selected: [] })),
      ],
    };
  }
  return { answers: [firstItem] };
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
          .map((opt) =>
            typeof opt === "string"
              ? nonEmptyStr(opt)
              : isRecord(opt)
                ? nonEmptyStr(opt.label) ?? nonEmptyStr(opt.title)
                : undefined,
          )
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
    const isStrict =
      rec.strict === true ||
      (typeof rec.reason === "string" && rec.reason.includes("[ask_strict]"));
    const grantKey = this.approvalGrantKey(sessionId, toolName);
    if (
      !isStrict &&
      grantKey !== undefined &&
      this.sessionApprovalGrants.has(grantKey)
    ) {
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
        strict: isStrict,
        resolve,
        cleanup: () => meta.signal?.removeEventListener("abort", onAbort),
      });

      const displayReason = isRecord(rec.displayReason)
        ? toCloneableJson(rec.displayReason)
        : undefined;
      const diffPreview =
        typeof rec.diffPreview === "string" && rec.diffPreview.length > 0
          ? rec.diffPreview
          : undefined;
      const command = nonEmptyStr(rec.command);
      const title = nonEmptyStr(rec.title);
      const capability = nonEmptyStr(rec.capability);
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
          strict: isStrict,
          ...(typeof rec.reason === "string" ? { reason: rec.reason } : {}),
          ...(displayReason !== undefined ? { displayReason } : {}),
          ...(diffPreview !== undefined ? { diffPreview } : {}),
          ...(command !== undefined ? { command } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(capability !== undefined ? { capability } : {}),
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

  clearSessionApprovalGrants(sessionId: string): void {
    const trimmed = sessionId.trim();
    if (!trimmed) return;
    const prefix = `${trimmed}\0`;
    for (const key of this.sessionApprovalGrants) {
      if (key.startsWith(prefix)) {
        this.sessionApprovalGrants.delete(key);
      }
    }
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
      !entry.strict &&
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
