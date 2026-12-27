import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FileInput,
  Globe,
  HelpCircle,
  Loader2,
  PenLine,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import type { HostElicitationFieldSchema } from "@metis/protocol/runtime";
import {
  formatMultiQuestionSemanticPayload,
  type FormattedSemanticQuestionAnswer,
  type QuestionAnswerDraft,
} from "../bridge/ask-question-semantics";
import { useMetisBridge } from "../bridge/context";
import { formatApprovalToolName } from "../bridge/tool-display-utils";
import type {
  ApprovalDecision,
  ElicitationReplyPayload,
  PendingApproval,
  PendingInteractionTarget,
  PendingQuestion,
} from "../bridge/types";
import type { PendingQuestionItem } from "../bridge/types-session";
import { useKeyboard } from "../keyboard/context";
import {
  createApprovalCommands,
  createQuestionCommands,
  formatBinding,
  getCommandPrimaryBinding,
} from "../keyboard/registry";
import { findNextPendingAttention } from "./attention-summary";
import {
  applyQuestionCustomInput,
  applyQuestionOptionToggle,
  buildInitialElicitationValues,
  hasElicitationFormInput,
  inspectElicitationUrl,
  resolveQuestionCustomPlaceholder,
  resolveQuestionSubmitCopy,
  shouldUseSingleColumnQuestionOptions,
  validateElicitationForm,
  type ElicitationFormValues,
} from "./elicitation-utils";
import { MetisSelect, MetisSwitch } from "./primitives/index";
import { HighlightedDiffView, buildDualGutterDiffRows } from "./ToolCallCards";

export {
  applyQuestionCustomInput,
  applyQuestionOptionToggle,
  resolveQuestionCustomPlaceholder,
  resolveQuestionSubmitCopy,
  shouldUseSingleColumnQuestionOptions,
};

function inferDiffLanguagePath(unifiedDiff: string): string | undefined {
  const match = /^\+\+\+\s+(?:b\/)?([^\t\r\n]+)/m.exec(unifiedDiff);
  const raw = match?.[1]?.trim();
  if (!raw || raw === "/dev/null") return undefined;
  return raw;
}

interface BottomDockProps {
  approval: PendingApproval | null;
  question: PendingQuestion | null;
  onResolveApproval: (
    id: string,
    decision: "allow" | "deny",
    redirectNote?: string,
  ) => void | Promise<void | boolean>;
  onAnswerQuestion: (
    id: string,
    answer: string,
  ) => void | Promise<void | boolean>;
  onRespondApproval?: (
    id: string,
    decision: ApprovalDecision,
    redirectNote?: string,
  ) => void | Promise<void | boolean>;
  onRespondQuestion?: (
    id: string,
    answer: string,
    target?: PendingInteractionTarget,
  ) => void | Promise<void | boolean>;
  onRespondElicitation?: (
    id: string,
    reply: ElicitationReplyPayload,
  ) => void | Promise<void | boolean>;
  onOpenExternalUrl?: (
    url: string,
  ) => Promise<{ ok: boolean; error?: string } | void> | void;
  otherPendingCount?: number;
  onJumpNextAttention?: () => void;
}

function isFormControlElement(el: EventTarget | null): el is HTMLElement {
  return (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement
  );
}

function resolveStringInputType(
  field: HostElicitationFieldSchema,
  revealed: boolean,
): string {
  if (field.format === "password") return revealed ? "text" : "password";
  if (field.format === "email") return "email";
  if (field.format === "uri") return "url";
  if (field.format === "date") return "date";
  if (field.format === "date-time") return "datetime-local";
  return "text";
}

type DraftQuestionAnswer = QuestionAnswerDraft;

export function resolveQuestionItems(
  question: PendingQuestion | null,
): readonly PendingQuestionItem[] {
  if (!question) return [];
  if (question.questions && question.questions.length > 0) {
    return question.questions.map((item, idx) => ({
      ...item,
      id: item.id || `${question.id}-${idx + 1}`,
      options: item.options.map((opt, optIdx) => ({
        key: opt.key || String(optIdx + 1),
        label: opt.label,
        detail: opt.detail ?? "",
      })),
    }));
  }
  return [
    {
      id: question.id,
      question: question.prompt,
      ...(question.header ? { header: question.header } : {}),
      ...(question.detail ? { detail: question.detail } : {}),
      options: question.options.map((opt, optIdx) => ({
        key: opt.key || String(optIdx + 1),
        label: opt.label,
        detail: opt.detail ?? "",
      })),
      ...(question.multiSelect ? { multiSelect: true } : {}),
    },
  ];
}

function isQuestionDraftAnswered(
  draft: DraftQuestionAnswer | undefined,
): boolean {
  return Boolean(
    draft && (draft.selected.length > 0 || draft.custom.trim().length > 0),
  );
}

export function findNextUnansweredQuestionIndex(
  items: readonly PendingQuestionItem[],
  answersById: Readonly<Record<string, DraftQuestionAnswer>>,
  currentIdx: number,
): number {
  const afterCurrent = items.findIndex(
    (item, idx) =>
      idx > currentIdx && !isQuestionDraftAnswered(answersById[item.id]),
  );
  if (afterCurrent >= 0) return afterCurrent;
  return items.findIndex(
    (item) => !isQuestionDraftAnswered(answersById[item.id]),
  );
}

export interface QuestionSubmissionBundle {
  readonly wireAnswer: string;
  readonly answers: readonly FormattedSemanticQuestionAnswer[];
  readonly summaryText: string;
}

export function buildQuestionSubmissionBundle(
  question: PendingQuestion,
  items: readonly PendingQuestionItem[],
  answersById: Readonly<Record<string, DraftQuestionAnswer>>,
): QuestionSubmissionBundle {
  const semantic = formatMultiQuestionSemanticPayload(items, answersById);
  const isAcpChannel =
    question.source === "acp" ||
    Boolean(question.acpFieldMap && question.acpFieldMap.length > 0);

  if (isAcpChannel) {
    return {
      wireAnswer: semantic.summaryText,
      answers: semantic.answers,
      summaryText: semantic.summaryText,
    };
  }

  const structuredAnswers = items.map((item) => {
    const draft = answersById[item.id];
    const selected = [...(draft?.selected ?? [])];
    const custom = draft?.custom.trim() || undefined;
    return {
      id: item.id,
      selected,
      ...(custom !== undefined ? { custom } : {}),
    };
  });

  if (items.length === 1) {
    const firstItem = items[0]!;
    const firstAns = structuredAnswers[0]!;
    const hasBoth = firstAns.selected.length > 0 && Boolean(firstAns.custom);
    const needsStructuredDsh =
      question.source === "dsh" ||
      Boolean(question.questions && question.questions.length > 0);
    if (!firstItem.multiSelect && !hasBoth && !needsStructuredDsh) {
      return {
        wireAnswer:
          semantic.summaryText || firstAns.selected[0] || firstAns.custom || "",
        answers: semantic.answers,
        summaryText: semantic.summaryText,
      };
    }
  }

  return {
    wireAnswer: JSON.stringify({ answers: structuredAnswers }),
    answers: semantic.answers,
    summaryText: semantic.summaryText,
  };
}

export function buildQuestionSubmissionAnswer(
  question: PendingQuestion,
  items: readonly PendingQuestionItem[],
  answersById: Readonly<Record<string, DraftQuestionAnswer>>,
): string {
  return buildQuestionSubmissionBundle(question, items, answersById).wireAnswer;
}

export function BottomDock({
  approval,
  question,
  onResolveApproval,
  onAnswerQuestion,
  onRespondApproval,
  onRespondQuestion,
  onRespondElicitation,
  onOpenExternalUrl,
  otherPendingCount,
  onJumpNextAttention,
}: BottomDockProps) {
  const { bridge, snapshot } = useMetisBridge();
  const kb = useKeyboard();
  const [redirectNote, setRedirectNote] = useState("");
  const [answersById, setAnswersById] = useState<
    Record<string, DraftQuestionAnswer>
  >({});
  const [activeStepIdx, setActiveStepIdx] = useState(0);
  const [folded, setFolded] = useState(false);
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [submittingDecision, setSubmittingDecision] = useState<string | null>(
    null,
  );
  // Elicitation form & url state
  const [formValues, setFormValues] = useState<ElicitationFormValues>(() =>
    buildInitialElicitationValues(question?.schema),
  );
  const [formErrors, setFormErrors] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [revealedFields, setRevealedFields] = useState<Record<string, boolean>>(
    {},
  );
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [openedExternally, setOpenedExternally] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [externalOpenError, setExternalOpenError] = useState<string | null>(
    null,
  );
  const [dockWidth, setDockWidth] = useState<number | undefined>(undefined);

  const submittingRef = useRef<string | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const redirectInputRef = useRef<HTMLInputElement | null>(null);
  const customInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const el = dockRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const updateWidth = (w: number) => {
      if (w > 0) setDockWidth(Math.round(w));
    };
    updateWidth(el.getBoundingClientRect().width);
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) updateWidth(entry.contentRect.width);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, [approval?.id, question?.id]);

  const questionItems = useMemo(
    () => resolveQuestionItems(question),
    [question],
  );
  const safeStepIdx =
    questionItems.length > 0
      ? Math.min(Math.max(0, activeStepIdx), questionItems.length - 1)
      : 0;
  const activeQuestionItem = questionItems[safeStepIdx] ?? null;
  const activeQuestionOptions = activeQuestionItem?.options;

  const stateRef = useRef({
    approval,
    question,
    questionItems,
    answersById,
    activeStepIdx: safeStepIdx,
    redirectNote,
    folded,
    onResolveApproval,
    onAnswerQuestion,
    onRespondApproval,
    onRespondQuestion,
    onRespondElicitation,
    onOpenExternalUrl,
  });
  stateRef.current = {
    approval,
    question,
    questionItems,
    answersById,
    activeStepIdx: safeStepIdx,
    redirectNote,
    folded,
    onResolveApproval,
    onAnswerQuestion,
    onRespondApproval,
    onRespondQuestion,
    onRespondElicitation,
    onOpenExternalUrl,
  };

  useEffect(() => {
    setRedirectNote("");
    submittingRef.current = null;
    setSubmittingId(null);
    setSubmittingDecision(null);
  }, [approval?.id]);

  const questionSchemaSignature = useMemo(
    () => (question?.schema ? JSON.stringify(question.schema) : ""),
    [question?.schema],
  );

  useEffect(() => {
    setAnswersById({});
    setActiveStepIdx(0);
    setFolded(false);
    setFormValues(buildInitialElicitationValues(stateRef.current.question?.schema));
    setFormErrors({});
    setRevealedFields({});
    setConfirmCancel(false);
    setOpenedExternally(false);
    setCopiedUrl(false);
    setExternalOpenError(null);
    submittingRef.current = null;
    setSubmittingId(null);
    setSubmittingDecision(null);
  }, [question?.id, questionSchemaSignature]);

  const emitAttentionResolved = (
    sessionId: string | undefined,
    kind: "approval" | "question",
  ) => {
    if (!sessionId || typeof window === "undefined") return;
    window.dispatchEvent(
      new CustomEvent("metis:attention-resolved", {
        detail: { sessionId, kind },
      }),
    );
  };

  const submitApproval = async (
    id: string,
    decision: ApprovalDecision,
    note?: string,
  ) => {
    if (submittingRef.current === id) return;
    const s = stateRef.current;
    const sessionId = s.approval?.sessionId;
    submittingRef.current = id;
    setSubmittingId(id);
    setSubmittingDecision(decision);
    try {
      const res = await (s.onRespondApproval
        ? s.onRespondApproval(id, decision, note)
        : s.onResolveApproval(
            id,
            decision === "deny" ? "deny" : "allow",
            note,
          ));
      if (res === false) {
        if (submittingRef.current === id) {
          submittingRef.current = null;
          setSubmittingId(null);
          setSubmittingDecision(null);
        }
        return;
      }
      emitAttentionResolved(sessionId, "approval");
    } catch {
      if (submittingRef.current === id) {
        submittingRef.current = null;
        setSubmittingId(null);
        setSubmittingDecision(null);
      }
    }
  };

  const submitQuestion = async (
    id: string,
    answer: string,
    answers?: readonly FormattedSemanticQuestionAnswer[],
  ) => {
    if (submittingRef.current === id) return;
    const s = stateRef.current;
    const sessionId = s.question?.sessionId;
    submittingRef.current = id;
    setSubmittingId(id);
    setSubmittingDecision("submit");
    const target: PendingInteractionTarget | undefined =
      sessionId || (answers && answers.length > 0)
        ? {
            ...(sessionId ? { sessionId } : {}),
            ...(answers && answers.length > 0 ? { answers } : {}),
          }
        : undefined;
    try {
      const res = await (s.onRespondQuestion
        ? s.onRespondQuestion(id, answer, target)
        : s.onAnswerQuestion(id, answer));
      if (res === false) {
        if (submittingRef.current === id) {
          submittingRef.current = null;
          setSubmittingId(null);
          setSubmittingDecision(null);
        }
        return;
      }
      emitAttentionResolved(sessionId, "question");
    } catch {
      if (submittingRef.current === id) {
        submittingRef.current = null;
        setSubmittingId(null);
        setSubmittingDecision(null);
      }
    }
  };

  const submitElicitation = async (
    id: string,
    reply: ElicitationReplyPayload,
  ) => {
    if (submittingRef.current === id) return;
    const s = stateRef.current;
    const sessionId = s.question?.sessionId;
    submittingRef.current = id;
    setSubmittingId(id);
    setSubmittingDecision(reply.action);
    try {
      const handler =
        s.onRespondElicitation ??
        (bridge.respondElicitation
          ? (reqId: string, r: ElicitationReplyPayload) =>
              bridge.respondElicitation!(reqId, r)
          : undefined);
      const res = handler
        ? await handler(id, reply)
        : await (s.onRespondQuestion
            ? s.onRespondQuestion(
                id,
                reply.action === "accept"
                  ? JSON.stringify(reply.content ?? {})
                  : reply.action,
              )
            : s.onAnswerQuestion(
                id,
                reply.action === "accept"
                  ? JSON.stringify(reply.content ?? {})
                  : reply.action,
              ));
      if (res === false) {
        if (submittingRef.current === id) {
          submittingRef.current = null;
          setSubmittingId(null);
          setSubmittingDecision(null);
        }
        return;
      }
      emitAttentionResolved(sessionId, "question");
    } catch {
      if (submittingRef.current === id) {
        submittingRef.current = null;
        setSubmittingId(null);
        setSubmittingDecision(null);
      }
    }
  };

  const currentSessionId =
    approval?.sessionId ??
    question?.sessionId ??
    snapshot?.activeSessionId ??
    null;
  const nextOther = useMemo(() => {
    if (!snapshot) return null;
    return findNextPendingAttention(
      snapshot.sessions,
      snapshot.pendingApprovalsBySession,
      snapshot.pendingQuestionsBySession,
      currentSessionId,
    );
  }, [snapshot, currentSessionId]);
  const queuedCount = otherPendingCount ?? nextOther?.remainingCount ?? 0;
  const nextAttentionKey =
    getCommandPrimaryBinding(
      kb.commands,
      "approval.next",
      kb.isMac,
      "mod+shift+a",
    ) ?? formatBinding("mod+shift+a", kb.isMac);
  const canJumpNext = Boolean(onJumpNextAttention || nextOther);
  const handleJumpNext = () => {
    if (onJumpNextAttention) {
      onJumpNextAttention();
      return;
    }
    const cmd = kb.commands.find((c) => c.id === "approval.next");
    if (cmd) {
      cmd.run();
      return;
    }
    if (nextOther) {
      void bridge.selectSession(nextOther.sessionId);
    }
  };
  const queueDotTone =
    nextOther?.riskLevel === "destructive"
      ? "destructive"
      : nextOther?.kind === "question"
        ? "question"
        : "approval";
  const queueBadge =
    queuedCount > 0 ? (
      canJumpNext ? (
        <button
          type="button"
          className="dock-queue-badge clickable"
          onClick={handleJumpNext}
          title={
            nextOther
              ? `下一个：${nextOther.hostName} / ${nextOther.title} (${nextAttentionKey})`
              : `跳转到下一个待处理 (${nextAttentionKey})`
          }
          data-testid="dock-queue-badge"
        >
          <span
            className={`dock-queue-dot ${queueDotTone}`}
            aria-hidden="true"
          />
          <span className="tnum">另有 {queuedCount} 项待处理</span>
          <span className="dock-queue-sep" aria-hidden="true">
            ·
          </span>
          <kbd className="dock-queue-kbd mono">{nextAttentionKey}</kbd>
        </button>
      ) : (
        <span className="dock-queue-badge" data-testid="dock-queue-badge">
          <span
            className={`dock-queue-dot ${queueDotTone}`}
            aria-hidden="true"
          />
          <span className="tnum">另有 {queuedCount} 项待处理</span>
          <span className="dock-queue-sep" aria-hidden="true">
            ·
          </span>
          <kbd className="dock-queue-kbd mono">{nextAttentionKey}</kbd>
        </span>
      )
    ) : null;

  const approvalId = approval?.id ?? null;
  const approvalIsDestructive =
    approval?.riskLevel === "destructive" || approval?.strict === true;

  useEffect(() => {
    if (!approvalId) return;
    const cmds = createApprovalCommands({
      isDestructive: approvalIsDestructive,
      onAllowOnce: () => {
        const cur = stateRef.current.approval;
        if (cur) submitApproval(cur.id, "allow_once");
      },
      onAllowSession: () => {
        const cur = stateRef.current.approval;
        if (cur) submitApproval(cur.id, "allow_session");
      },
      onDeny: () => {
        const s = stateRef.current;
        if (s.approval) submitApproval(s.approval.id, "deny", s.redirectNote);
      },
      onFocusRedirect: () => {
        redirectInputRef.current?.focus();
      },
    });
    return kb.registerCommands(cmds);
  }, [approvalId, approvalIsDestructive, kb.registerCommands]);

  const questionId = question?.id ?? null;
  const questionMode = question?.mode ?? "choice";

  useEffect(() => {
    if (!questionId || questionMode !== "choice" || !activeQuestionOptions) return;
    const cmds = createQuestionCommands({
      options: activeQuestionOptions,
      isFolded: () => stateRef.current.folded,
      hasSelectedOption: () => {
        const s = stateRef.current;
        if (s.questionItems.length === 0) return false;
        const allReady = s.questionItems.every((item) =>
          isQuestionDraftAnswered(s.answersById[item.id]),
        );
        if (allReady) return true;
        if (s.questionItems.length > 1) {
          const cur = s.questionItems[s.activeStepIdx];
          return cur ? isQuestionDraftAnswered(s.answersById[cur.id]) : false;
        }
        return false;
      },
      onToggleFold: () => setFolded((v) => !v),
      onSelectOption: (opt) => {
        const s = stateRef.current;
        const cur = s.questionItems[s.activeStepIdx];
        if (!cur) return;
        setAnswersById((prev) => {
          const existing = prev[cur.id] ?? { selected: [], custom: "" };
          return {
            ...prev,
            [cur.id]: applyQuestionOptionToggle(
              existing,
              opt.label,
              Boolean(cur.multiSelect),
            ),
          };
        });
      },
      onFocusCustom: () => {
        customInputRef.current?.focus();
      },
      onSubmit: () => {
        const s = stateRef.current;
        if (!s.question || s.questionItems.length === 0) return;
        const allReady = s.questionItems.every((item) =>
          isQuestionDraftAnswered(s.answersById[item.id]),
        );
        if (allReady) {
          const bundle = buildQuestionSubmissionBundle(
            s.question,
            s.questionItems,
            s.answersById,
          );
          void submitQuestion(s.question.id, bundle.wireAnswer, bundle.answers);
          return;
        }
        if (s.questionItems.length > 1) {
          const nextIdx = findNextUnansweredQuestionIndex(
            s.questionItems,
            s.answersById,
            s.activeStepIdx,
          );
          if (nextIdx >= 0) setActiveStepIdx(nextIdx);
        }
      },
    });
    return kb.registerCommands(cmds);
  }, [
    kb.registerCommands,
    questionId,
    questionMode,
    activeQuestionOptions,
    safeStepIdx,
  ]);

  const approvalDiffPreviewText = useMemo(() => {
    if (!approval) return null;
    if (approval.diffPreview && approval.diffPreview.trim().length > 0) {
      return approval.diffPreview;
    }
    if (
      approval.command &&
      /^--- /m.test(approval.command) &&
      /^\+\+\+ /m.test(approval.command)
    ) {
      return approval.command;
    }
    return null;
  }, [approval]);

  const approvalDiffRows = useMemo(
    () =>
      approvalDiffPreviewText
        ? buildDualGutterDiffRows({ unified: approvalDiffPreviewText })
        : [],
    [approvalDiffPreviewText],
  );

  const approvalDiffLanguagePath = useMemo(
    () =>
      approvalDiffPreviewText
        ? inferDiffLanguagePath(approvalDiffPreviewText)
        : undefined,
    [approvalDiffPreviewText],
  );

  if (approval) {
    const isStrict = approval.strict === true;
    const isDestructive = approval.riskLevel === "destructive" || isStrict;
    const isSubmitting = submittingId === approval.id;
    const showCommandCode =
      Boolean(approval.command) && approvalDiffPreviewText !== approval.command;
    return (
      <div
        ref={dockRef}
        className={`dock-card approval${isDestructive ? " destructive" : ""}${isStrict ? " strict" : ""}`}
        data-testid="approval-dock"
        data-strict={isStrict ? "true" : undefined}
        data-focus-region="bottom-dock"
        data-region-active={
          kb.activeRegion === "bottom-dock" ? "true" : undefined
        }
        tabIndex={-1}
      >
        <div className="dock-head">
          <div
            className={`dock-title approval${isDestructive ? " destructive" : ""}`}
          >
            <ShieldAlert size={15} />
            <span title={approval.toolName}>
              {isStrict
                ? `权限审批 · 严格确认 (${formatApprovalToolName(approval.toolName) || approval.toolName})`
                : `${isDestructive ? "权限审批 · 高危" : "权限审批 · 写入"} (${formatApprovalToolName(approval.toolName) || approval.toolName})`}
            </span>
            {isStrict && (
              <span
                className="dock-strict-note"
                data-testid="approval-strict-badge"
              >
                单次生效 · 不可缓存
              </span>
            )}
          </div>
          <div className="dock-head-right">
            <span className="dock-stamp mono">
              {approval.hostName} · {approval.cwd}
            </span>
            {queueBadge}
          </div>
        </div>

        {showCommandCode && (
          <pre className="msg-code mono">{approval.command}</pre>
        )}
        {approvalDiffRows.length > 0 && (
          <div className="dock-diff-wrap" data-testid="approval-diff-preview">
            <HighlightedDiffView
              rows={approvalDiffRows}
              languageOrPath={approvalDiffLanguagePath}
            />
          </div>
        )}
        <div className="dock-reason">{approval.reason}</div>

        <div className="dock-actions">
          <div className="dock-input-wrap">
            <input
              ref={redirectInputRef}
              type="text"
              className="dock-input"
              value={redirectNote}
              disabled={isSubmitting}
              onChange={(e) => setRedirectNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  e.currentTarget.blur();
                  dockRef.current?.focus({ preventScroll: true });
                  return;
                }
                if (e.key === "Enter" && !isSubmitting) {
                  e.preventDefault();
                  e.stopPropagation();
                  void submitApproval(approval.id, "deny", redirectNote);
                }
              }}
              placeholder="拒绝并补充指引（可选）…"
            />
            <span className="kbd mono" title="按 R 聚焦指引输入框">
              R
            </span>
          </div>
          <button
            type="button"
            className="btn-secondary"
            disabled={isSubmitting}
            onClick={() =>
              void submitApproval(approval.id, "deny", redirectNote)
            }
          >
            <X size={13} />
            <span>
              {isSubmitting && submittingDecision === "deny"
                ? "提交中…"
                : redirectNote.trim()
                  ? "拒绝并补充指引"
                  : "拒绝"}
            </span>
            <kbd className="dock-kbd">N</kbd>
          </button>
          {!isDestructive && (
            <button
              type="button"
              className="btn-secondary"
              disabled={isSubmitting}
              onClick={() => void submitApproval(approval.id, "allow_session")}
            >
              <ShieldCheck size={13} />
              <span>
                {isSubmitting && submittingDecision === "allow_session"
                  ? "提交中…"
                  : "本会话允许"}
              </span>
              <kbd className="dock-kbd">2</kbd>
            </button>
          )}
          <button
            type="button"
            className={isDestructive ? "btn-danger" : "btn-primary"}
            disabled={isSubmitting}
            onClick={() => void submitApproval(approval.id, "allow_once")}
          >
            <Check size={13} />
            <span>
              {isSubmitting && submittingDecision === "allow_once"
                ? "提交中…"
                : "允许一次"}
            </span>
            <kbd className="dock-kbd">{isDestructive ? "⇧↵" : "1"}</kbd>
          </button>
        </div>
      </div>
    );
  }

  if (question && questionMode === "form") {
    const isSubmitting = submittingId === question.id;
    const schema = question.schema;
    const fields = Object.entries(schema?.properties ?? {});
    const requiredSet = new Set(schema?.required ?? []);
    const modEnterHint = kb.isMac ? "⌘↵" : "Ctrl+↵";
    const isDirty = hasElicitationFormInput(schema, formValues);
    const title = question.title || schema?.title || "需要补充信息";
    const description =
      question.message || question.prompt || schema?.description || "";

    const updateFieldValue = (key: string, nextVal: unknown) => {
      setFormValues((prev) => ({ ...prev, [key]: nextVal }));
      setConfirmCancel(false);
      setFormErrors((prev) => {
        if (!prev[key]) return prev;
        const copy = { ...prev };
        delete copy[key];
        return copy;
      });
    };

    const handleFormSubmit = () => {
      if (isSubmitting) return;
      const validation = validateElicitationForm(schema, formValues);
      if (!validation.valid) {
        setFormErrors(validation.errors);
        return;
      }
      setFormErrors({});
      void submitElicitation(question.id, {
        action: "accept",
        content: validation.content,
      });
    };

    const requestCancel = () => {
      if (isSubmitting) return;
      if (isDirty && !confirmCancel) {
        setConfirmCancel(true);
        return;
      }
      void submitElicitation(question.id, { action: "cancel" });
    };

    return (
      <div
        ref={dockRef}
        className="dock-card elicitation"
        data-testid="elicitation-form-dock"
        data-focus-region="bottom-dock"
        data-region-active={
          kb.activeRegion === "bottom-dock" ? "true" : undefined
        }
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          const inControl = isFormControlElement(e.target);
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            handleFormSubmit();
            return;
          }
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            if (inControl) {
              (e.target as HTMLElement).blur();
              dockRef.current?.focus({ preventScroll: true });
              return;
            }
            requestCancel();
            return;
          }
          if (
            e.key === "Tab" &&
            !e.shiftKey &&
            !inControl &&
            e.target === dockRef.current
          ) {
            e.preventDefault();
            setFolded((v) => !v);
          }
        }}
      >
        <div className="dock-head">
          <div className="dock-title question">
            <FileInput size={15} aria-hidden="true" />
            <span>{title}</span>
          </div>
          <div className="dock-head-right">
            {queueBadge}
            <button
              type="button"
              className="dock-fold-btn"
              onClick={() => setFolded((v) => !v)}
              aria-label={folded ? "展开 (Tab)" : "收起以查看对话 (Tab)"}
              title={folded ? "展开 (Tab)" : "收起以查看对话 (Tab)"}
            >
              <span className="kbd mono">Tab</span>
              {folded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>
          </div>
        </div>

        {description && <div className="elicitation-message">{description}</div>}

        {!folded && (
          <>
            <div
              className="elicitation-form-body"
              data-testid="elicitation-form-body"
            >
              {fields.map(([key, field]) => {
                const label = field.title || key;
                const isReq = requiredSet.has(key);
                const val = formValues[key];
                const error = formErrors[key];
                const fieldId = `elicit-${question.id}-${key}`;

                if (field.type === "boolean") {
                  const checked = Boolean(val);
                  return (
                    <div
                      key={key}
                      className="elicitation-field elicitation-field-inline"
                      data-field-key={key}
                    >
                      <div className="elicitation-field-copy">
                        <label
                          htmlFor={fieldId}
                          className="elicitation-field-label"
                        >
                          <span>{label}</span>
                          {isReq && (
                            <span className="elicitation-req" aria-hidden="true">
                              *
                            </span>
                          )}
                        </label>
                        {field.description && (
                          <span className="elicitation-field-desc">
                            {field.description}
                          </span>
                        )}
                      </div>
                      <MetisSwitch
                        id={fieldId}
                        checked={checked}
                        disabled={isSubmitting}
                        ariaLabel={label}
                        onChange={(nextChecked) =>
                          updateFieldValue(key, nextChecked)
                        }
                      />
                    </div>
                  );
                }

                if (
                  field.type === "string" &&
                  field.enum &&
                  field.enum.length > 0 &&
                  field.enum.length <= 4
                ) {
                  const selected = typeof val === "string" ? val : "";
                  return (
                    <div
                      key={key}
                      className="elicitation-field"
                      data-field-key={key}
                    >
                      <div className="elicitation-field-label">
                        <span>{label}</span>
                        {isReq && (
                          <span className="elicitation-req" aria-hidden="true">
                            *
                          </span>
                        )}
                      </div>
                      {field.description && (
                        <div className="elicitation-field-desc">
                          {field.description}
                        </div>
                      )}
                      <div className="elicitation-chips" role="radiogroup" aria-label={label}>
                        {field.enum.map((optVal, idx) => {
                          const optLabel = field.enumNames?.[idx] ?? optVal;
                          const active = selected === optVal;
                          return (
                            <button
                              key={optVal}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              disabled={isSubmitting}
                              className={`elicitation-chip${active ? " selected" : ""}`}
                              onClick={() => updateFieldValue(key, optVal)}
                            >
                              {optLabel}
                            </button>
                          );
                        })}
                      </div>
                      {error && (
                        <div className="elicitation-field-error" role="alert">
                          {error}
                        </div>
                      )}
                    </div>
                  );
                }

                if (
                  field.type === "string" &&
                  field.enum &&
                  field.enum.length > 4
                ) {
                  const selected = typeof val === "string" ? val : "";
                  return (
                    <div
                      key={key}
                      className="elicitation-field"
                      data-field-key={key}
                    >
                      <label
                        htmlFor={fieldId}
                        className="elicitation-field-label"
                      >
                        <span>{label}</span>
                        {isReq && (
                          <span className="elicitation-req" aria-hidden="true">
                            *
                          </span>
                        )}
                      </label>
                      {field.description && (
                        <div className="elicitation-field-desc">
                          {field.description}
                        </div>
                      )}
                      <MetisSelect
                        id={fieldId}
                        size="md"
                        className={`elicitation-select${error ? " has-error" : ""}`}
                        value={selected}
                        disabled={isSubmitting}
                        placeholder="请选择…"
                        ariaLabel={label}
                        options={field.enum.map((optVal, idx) => ({
                          value: optVal,
                          label: field.enumNames?.[idx] ?? optVal,
                        }))}
                        onChange={(nextVal) => updateFieldValue(key, nextVal)}
                        testId={`elicitation-select-${key}`}
                      />
                      {error && (
                        <div className="elicitation-field-error" role="alert">
                          {error}
                        </div>
                      )}
                    </div>
                  );
                }

                if (field.type === "array") {
                  const choices = field.items?.enum ?? [];
                  const selectedArr = Array.isArray(val)
                    ? val.filter((v): v is string => typeof v === "string")
                    : [];
                  const toggleItem = (optVal: string) => {
                    const next = selectedArr.includes(optVal)
                      ? selectedArr.filter((v) => v !== optVal)
                      : [...selectedArr, optVal];
                    updateFieldValue(key, next);
                  };
                  return (
                    <div
                      key={key}
                      className="elicitation-field"
                      data-field-key={key}
                    >
                      <div className="elicitation-field-label">
                        <span>{label}</span>
                        {isReq && (
                          <span className="elicitation-req" aria-hidden="true">
                            *
                          </span>
                        )}
                      </div>
                      {field.description && (
                        <div className="elicitation-field-desc">
                          {field.description}
                        </div>
                      )}
                      <div className="elicitation-chips" role="group" aria-label={label}>
                        {choices.map((optVal, idx) => {
                          const optLabel =
                            field.items?.enumNames?.[idx] ?? optVal;
                          const active = selectedArr.includes(optVal);
                          return (
                            <button
                              key={optVal}
                              type="button"
                              aria-pressed={active}
                              disabled={isSubmitting}
                              className={`elicitation-chip${active ? " selected" : ""}`}
                              onClick={() => toggleItem(optVal)}
                            >
                              {optLabel}
                            </button>
                          );
                        })}
                      </div>
                      {error && (
                        <div className="elicitation-field-error" role="alert">
                          {error}
                        </div>
                      )}
                    </div>
                  );
                }

                if (field.type === "number" || field.type === "integer") {
                  const numStr =
                    typeof val === "number"
                      ? String(val)
                      : typeof val === "string"
                        ? val
                        : "";
                  return (
                    <div
                      key={key}
                      className="elicitation-field"
                      data-field-key={key}
                    >
                      <label
                        htmlFor={fieldId}
                        className="elicitation-field-label"
                      >
                        <span>{label}</span>
                        {isReq && (
                          <span className="elicitation-req" aria-hidden="true">
                            *
                          </span>
                        )}
                      </label>
                      {field.description && (
                        <div className="elicitation-field-desc">
                          {field.description}
                        </div>
                      )}
                      <div
                        className={`dock-input-wrap elicitation-input-wrap${error ? " has-error" : ""}`}
                      >
                        <input
                          id={fieldId}
                          type="number"
                          className="dock-input tnum"
                          value={numStr}
                          disabled={isSubmitting}
                          min={field.minimum}
                          max={field.maximum}
                          step={field.type === "integer" ? 1 : "any"}
                          onChange={(e) => updateFieldValue(key, e.target.value)}
                          placeholder={
                            field.minimum !== undefined &&
                            field.maximum !== undefined
                              ? `${field.minimum} – ${field.maximum}`
                              : "输入数值…"
                          }
                        />
                      </div>
                      {error && (
                        <div className="elicitation-field-error" role="alert">
                          {error}
                        </div>
                      )}
                    </div>
                  );
                }

                // string input (including password with reveal toggle)
                const isPassword = field.format === "password";
                const revealed = Boolean(revealedFields[key]);
                const textVal = typeof val === "string" ? val : "";
                return (
                  <div
                    key={key}
                    className="elicitation-field"
                    data-field-key={key}
                  >
                    <label
                      htmlFor={fieldId}
                      className="elicitation-field-label"
                    >
                      <span>{label}</span>
                      {isReq && (
                        <span className="elicitation-req" aria-hidden="true">
                          *
                        </span>
                      )}
                    </label>
                    {field.description && (
                      <div className="elicitation-field-desc">
                        {field.description}
                      </div>
                    )}
                    <div
                      className={`dock-input-wrap elicitation-input-wrap${error ? " has-error" : ""}`}
                    >
                      <input
                        id={fieldId}
                        type={resolveStringInputType(field, revealed)}
                        className="dock-input"
                        value={textVal}
                        disabled={isSubmitting}
                        minLength={field.minLength}
                        maxLength={field.maxLength}
                        autoComplete={isPassword ? "off" : undefined}
                        onChange={(e) => updateFieldValue(key, e.target.value)}
                        placeholder={field.description ?? `输入 ${label}…`}
                      />
                      {isPassword && (
                        <button
                          type="button"
                          className="elicitation-eye-btn"
                          onClick={() =>
                            setRevealedFields((prev) => ({
                              ...prev,
                              [key]: !prev[key],
                            }))
                          }
                          aria-label={revealed ? "隐藏内容" : "显示内容"}
                          title={revealed ? "隐藏内容" : "显示内容"}
                        >
                          {revealed ? (
                            <EyeOff size={13} aria-hidden="true" />
                          ) : (
                            <Eye size={13} aria-hidden="true" />
                          )}
                        </button>
                      )}
                    </div>
                    {error && (
                      <div className="elicitation-field-error" role="alert">
                        {error}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {confirmCancel && (
              <div
                className="elicitation-confirm-cancel"
                role="alert"
                data-testid="elicitation-cancel-confirm"
              >
                <span>已填写内容尚未提交，确认取消本次请求？</span>
                <div className="elicitation-confirm-actions">
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => setConfirmCancel(false)}
                  >
                    继续填写
                  </button>
                  <button
                    type="button"
                    className="btn-danger"
                    disabled={isSubmitting}
                    onClick={() =>
                      void submitElicitation(question.id, { action: "cancel" })
                    }
                  >
                    确认取消
                  </button>
                </div>
              </div>
            )}

            <div className="dock-actions elicitation-footer">
              <button
                type="button"
                className="btn-secondary"
                disabled={isSubmitting}
                onClick={requestCancel}
                data-testid="elicitation-cancel-btn"
              >
                <span>取消</span>
                <kbd className="dock-kbd">Esc</kbd>
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={isSubmitting}
                onClick={() =>
                  void submitElicitation(question.id, { action: "decline" })
                }
                data-testid="elicitation-decline-btn"
              >
                <X size={13} aria-hidden="true" />
                <span>
                  {isSubmitting && submittingDecision === "decline"
                    ? "提交中…"
                    : "拒绝"}
                </span>
              </button>
              <div className="elicitation-footer-spacer" />
              <button
                type="button"
                className="btn-primary"
                disabled={isSubmitting}
                onClick={handleFormSubmit}
                data-testid="elicitation-submit-btn"
              >
                <Check size={13} aria-hidden="true" />
                <span>
                  {isSubmitting && submittingDecision === "accept"
                    ? "提交中…"
                    : "提交"}
                </span>
                <kbd className="dock-kbd">{modEnterHint}</kbd>
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  if (question && questionMode === "url") {
    const isSubmitting = submittingId === question.id;
    const urlInfo = inspectElicitationUrl(question.url);
    const title = question.title || "外部验证 / 授权";
    const description = question.message || question.prompt || "";

    const handleOpenExternal = async () => {
      if (!urlInfo.safe || !urlInfo.url) return;
      setExternalOpenError(null);
      try {
        const res = onOpenExternalUrl
          ? await onOpenExternalUrl(urlInfo.url)
          : await bridge.openExternalUrl?.(urlInfo.url);
        if (res && typeof res === "object" && "ok" in res && !res.ok) {
          setExternalOpenError(res.error ?? "无法在浏览器中打开此链接");
          return;
        }
        setOpenedExternally(true);
      } catch (err) {
        setExternalOpenError(
          err instanceof Error ? err.message : "无法在浏览器中打开此链接",
        );
      }
    };

    const handleCopyUrl = async () => {
      if (!urlInfo.safe || !urlInfo.url) return;
      try {
        await navigator.clipboard?.writeText(urlInfo.url);
        setCopiedUrl(true);
        window.setTimeout(() => setCopiedUrl(false), 1800);
      } catch {
        // Ignore clipboard errors in restricted contexts
      }
    };

    return (
      <div
        ref={dockRef}
        className="dock-card elicitation"
        data-testid="elicitation-url-dock"
        data-focus-region="bottom-dock"
        data-region-active={
          kb.activeRegion === "bottom-dock" ? "true" : undefined
        }
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            void submitElicitation(question.id, { action: "cancel" });
            return;
          }
          if (e.key === "Tab" && !e.shiftKey && e.target === dockRef.current) {
            e.preventDefault();
            setFolded((v) => !v);
          }
        }}
      >
        <div className="dock-head">
          <div className="dock-title question">
            <Globe size={15} aria-hidden="true" />
            <span>{title}</span>
          </div>
          <div className="dock-head-right">
            {queueBadge}
            <button
              type="button"
              className="dock-fold-btn"
              onClick={() => setFolded((v) => !v)}
              aria-label={folded ? "展开 (Tab)" : "收起以查看对话 (Tab)"}
              title={folded ? "展开 (Tab)" : "收起以查看对话 (Tab)"}
            >
              <span className="kbd mono">Tab</span>
              {folded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>
          </div>
        </div>

        {description && <div className="elicitation-message">{description}</div>}

        {!folded && (
          <>
            {!urlInfo.safe ? (
              <div
                className="elicitation-url-blocked"
                role="alert"
                data-testid="elicitation-url-blocked"
              >
                <ShieldAlert size={15} aria-hidden="true" />
                <div>
                  <div className="elicitation-url-blocked-title">
                    不安全的外部链接已被拦截
                  </div>
                  <div className="elicitation-url-blocked-reason">
                    {urlInfo.reason}
                  </div>
                </div>
              </div>
            ) : (
              <>
                <div
                  className="elicitation-url-box mono"
                  data-testid="elicitation-url-box"
                >
                  <div className="elicitation-url-text">
                    <span
                      className="elicitation-url-origin"
                      data-testid="elicitation-url-origin"
                    >
                      {urlInfo.origin}
                    </span>
                    {urlInfo.remainder && (
                      <span className="elicitation-url-path">
                        {urlInfo.remainder}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="elicitation-copy-btn"
                    onClick={() => void handleCopyUrl()}
                    aria-label={copiedUrl ? "已复制链接" : "复制链接"}
                    title={copiedUrl ? "已复制链接" : "复制链接"}
                    data-testid="elicitation-url-copy"
                  >
                    {copiedUrl ? (
                      <Check size={13} aria-hidden="true" />
                    ) : (
                      <Copy size={13} aria-hidden="true" />
                    )}
                  </button>
                </div>

                {urlInfo.isLocalhost && (
                  <div
                    className="elicitation-localhost-warn"
                    role="note"
                    data-testid="elicitation-localhost-warning"
                  >
                    <AlertTriangle size={14} aria-hidden="true" />
                    <span>
                      本地回调地址（非 HTTPS），仅在确认来自当前运行的引擎时打开。
                    </span>
                  </div>
                )}

                {openedExternally && (
                  <div
                    className="elicitation-url-waiting"
                    role="status"
                    data-testid="elicitation-url-waiting"
                  >
                    <Loader2
                      size={13}
                      className="elicitation-spin"
                      aria-hidden="true"
                    />
                    <span>等待外部确认…</span>
                  </div>
                )}

                {externalOpenError && (
                  <div className="elicitation-field-error" role="alert">
                    {externalOpenError}
                  </div>
                )}
              </>
            )}

            <div className="dock-actions elicitation-footer">
              <button
                type="button"
                className="btn-secondary"
                disabled={isSubmitting}
                onClick={() =>
                  void submitElicitation(question.id, { action: "cancel" })
                }
                data-testid="elicitation-cancel-btn"
              >
                <span>取消</span>
                <kbd className="dock-kbd">Esc</kbd>
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={isSubmitting}
                onClick={() =>
                  void submitElicitation(question.id, { action: "decline" })
                }
                data-testid="elicitation-decline-btn"
              >
                <X size={13} aria-hidden="true" />
                <span>
                  {isSubmitting && submittingDecision === "decline"
                    ? "提交中…"
                    : "拒绝"}
                </span>
              </button>
              <div className="elicitation-footer-spacer" />
              {urlInfo.safe && (
                <button
                  type="button"
                  className={openedExternally ? "btn-secondary" : "btn-primary"}
                  disabled={isSubmitting}
                  onClick={() => void handleOpenExternal()}
                  data-testid="elicitation-url-open-btn"
                >
                  <span>
                    {openedExternally ? "重新打开" : "在浏览器中打开"}
                  </span>
                  <ExternalLink size={13} aria-hidden="true" />
                </button>
              )}
            </div>
          </>
        )}
      </div>
    );
  }

  if (question && activeQuestionItem) {
    const isSubmitting = submittingId === question.id;
    const isBatch = questionItems.length > 1;
    const activeDraft: DraftQuestionAnswer = answersById[
      activeQuestionItem.id
    ] ?? { selected: [], custom: "" };
    const activeOptions = activeQuestionItem.options;
    const isMultiSelect = Boolean(activeQuestionItem.multiSelect);
    const hasOptions = activeOptions.length > 0;
    const optionKeys = activeOptions
      .map((o) => o.key)
      .filter((k) => /^[1-9]$/.test(k));
    const optionRangeHint =
      optionKeys.length > 1
        ? `${optionKeys[0]}–${optionKeys[optionKeys.length - 1]}`
        : optionKeys[0];
    const subhintText = hasOptions
      ? optionRangeHint
        ? `${optionRangeHint} ${isMultiSelect ? "多选" : "选择"} · O 自定义`
        : `${isMultiSelect ? "点选多项" : "点击选择"} · O 自定义`
      : "输入回答 · ↵ 提交";
    const answeredCount = questionItems.filter((item) =>
      isQuestionDraftAnswered(answersById[item.id]),
    ).length;
    const allAnswered =
      questionItems.length > 0 && answeredCount === questionItems.length;
    const currentAnswered = isQuestionDraftAnswered(activeDraft);

    const toggleOption = (label: string) => {
      setAnswersById((prev) => {
        const existing = prev[activeQuestionItem.id] ?? {
          selected: [],
          custom: "",
        };
        return {
          ...prev,
          [activeQuestionItem.id]: applyQuestionOptionToggle(
            existing,
            label,
            isMultiSelect,
          ),
        };
      });
    };

    const updateCustomInput = (val: string) => {
      setAnswersById((prev) => {
        const existing = prev[activeQuestionItem.id] ?? {
          selected: [],
          custom: "",
        };
        return {
          ...prev,
          [activeQuestionItem.id]: applyQuestionCustomInput(existing, val),
        };
      });
    };

    const handleSubmitAll = () => {
      if (!allAnswered || isSubmitting) return;
      const bundle = buildQuestionSubmissionBundle(
        question,
        questionItems,
        answersById,
      );
      void submitQuestion(question.id, bundle.wireAnswer, bundle.answers);
    };

    const useSingleColumn = shouldUseSingleColumnQuestionOptions(
      activeOptions,
      dockWidth,
    );
    const submitState = resolveQuestionSubmitCopy(activeDraft, isMultiSelect);
    const customPlaceholder = resolveQuestionCustomPlaceholder(
      hasOptions,
      activeDraft.selected.length,
    );

    return (
      <div
        ref={dockRef}
        className="dock-card question"
        data-testid="question-dock"
        data-focus-region="bottom-dock"
        data-region-active={
          kb.activeRegion === "bottom-dock" ? "true" : undefined
        }
        tabIndex={-1}
      >
        <div className="dock-head">
          <div className="dock-title question">
            <HelpCircle size={15} />
            <span>需要确认</span>
            {!isBatch && activeQuestionItem.header && (
              <span
                className="dock-q-header-badge"
                data-testid="question-header-badge"
              >
                {activeQuestionItem.header}
              </span>
            )}
            {isMultiSelect && (
              <span
                className="dock-q-mode-badge"
                data-testid="question-multiselect-badge"
              >
                可多选
              </span>
            )}
            <span className="dock-subhint" data-testid="question-subhint">
              {subhintText}
            </span>
          </div>
          <div className="dock-head-right">
            {queueBadge}
            <button
              type="button"
              className="dock-fold-btn"
              onClick={() => setFolded((v) => !v)}
              aria-label={folded ? "展开 (Tab)" : "收起以查看对话 (Tab)"}
              title={folded ? "展开 (Tab)" : "收起以查看对话 (Tab)"}
            >
              <span className="kbd mono">Tab</span>
              {folded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>
          </div>
        </div>

        {isBatch && (
          <div
            className="dock-q-tabs"
            role="tablist"
            aria-label="问题步骤"
            data-testid="question-step-tabs"
          >
            {questionItems.map((item, idx) => {
              const isCurrent = idx === safeStepIdx;
              const isDone = isQuestionDraftAnswered(answersById[item.id]);
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={isCurrent}
                  className={`dock-q-tab${isCurrent ? " is-active" : ""}${isDone ? " is-answered" : ""}`}
                  data-testid={`question-step-tab-${idx}`}
                  onClick={() => setActiveStepIdx(idx)}
                >
                  <span
                    className={`dock-q-tab-dot${isDone ? " is-answered" : ""}`}
                    aria-hidden="true"
                  />
                  <span>
                    {item.header || `问题 ${idx + 1}/${questionItems.length}`}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        <div className="dock-q-prompt-wrap">
          <div className="dock-q-prompt">{activeQuestionItem.question}</div>
          {activeQuestionItem.detail && (
            <div className="dock-q-detail" data-testid="question-detail">
              {activeQuestionItem.detail}
            </div>
          )}
        </div>

        {!folded && (
          <>
            {hasOptions && (
              <div
                className={`dock-options ${useSingleColumn ? "is-single-col" : "is-two-col"}`}
                role={isMultiSelect ? "group" : "radiogroup"}
                aria-label={activeQuestionItem.question}
                data-layout={useSingleColumn ? "single-col" : "two-col"}
              >
                {activeOptions.map((opt) => {
                  const isSelected = activeDraft.selected.includes(opt.label);
                  return (
                    <button
                      key={`${opt.key}-${opt.label}`}
                      type="button"
                      role={isMultiSelect ? "checkbox" : "radio"}
                      aria-checked={isSelected}
                      className={`dock-option${isSelected ? " selected" : ""}${isMultiSelect ? " is-multi" : ""}`}
                      disabled={isSubmitting}
                      onClick={() => toggleOption(opt.label)}
                    >
                      {isMultiSelect ? (
                        <span
                          className={`dock-opt-check${isSelected ? " checked" : ""}`}
                          aria-hidden="true"
                        >
                          {isSelected ? <Check size={11} /> : null}
                        </span>
                      ) : (
                        <span
                          className={`dock-opt-radio${isSelected ? " is-selected" : ""}`}
                          aria-hidden="true"
                        />
                      )}
                      <span className="dock-opt-copy">
                        <span className="dock-opt-label">{opt.label}</span>
                        {opt.detail && (
                          <span className="dock-opt-detail">{opt.detail}</span>
                        )}
                      </span>
                      {opt.key && (
                        <span className="dock-opt-kbd kbd mono" aria-hidden="true">
                          {opt.key}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="dock-actions dock-q-actions">
              <div className="dock-input-wrap dock-q-custom-wrap">
                <PenLine
                  size={13}
                  className="dock-q-custom-icon"
                  aria-hidden="true"
                />
                <input
                  ref={customInputRef}
                  type="text"
                  className="dock-input"
                  value={activeDraft.custom}
                  disabled={isSubmitting}
                  data-testid="question-custom-input"
                  onChange={(e) => updateCustomInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      e.currentTarget.blur();
                      dockRef.current?.focus({ preventScroll: true });
                      return;
                    }
                    if (e.key === "Enter" && !isSubmitting) {
                      if (allAnswered) {
                        e.preventDefault();
                        e.stopPropagation();
                        handleSubmitAll();
                      } else if (isBatch && currentAnswered) {
                        const nextIdx = findNextUnansweredQuestionIndex(
                          questionItems,
                          answersById,
                          safeStepIdx,
                        );
                        if (nextIdx >= 0) {
                          e.preventDefault();
                          e.stopPropagation();
                          setActiveStepIdx(nextIdx);
                        }
                      }
                    }
                  }}
                  placeholder={customPlaceholder}
                />
                <span className="kbd mono" title="按 O 聚焦自定义回答">
                  O
                </span>
              </div>
              {isBatch && safeStepIdx > 0 && (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={isSubmitting}
                  data-testid="question-prev-btn"
                  onClick={() => setActiveStepIdx((idx) => Math.max(0, idx - 1))}
                >
                  <span>上一题</span>
                </button>
              )}
              {isBatch && safeStepIdx < questionItems.length - 1 && (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={isSubmitting}
                  data-testid="question-next-btn"
                  onClick={() =>
                    setActiveStepIdx((idx) =>
                      Math.min(questionItems.length - 1, idx + 1),
                    )
                  }
                >
                  <span>下一题</span>
                </button>
              )}
              <button
                type="button"
                className="btn-primary"
                disabled={!allAnswered || isSubmitting}
                data-testid={
                  isBatch ? "question-submit-all-btn" : "question-submit-btn"
                }
                onClick={handleSubmitAll}
              >
                <span>
                  {isSubmitting
                    ? "提交中…"
                    : isBatch
                      ? `提交全部 (${answeredCount}/${questionItems.length})`
                      : submitState.label}
                </span>
                <kbd className="dock-kbd">↵</kbd>
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  return null;
}
