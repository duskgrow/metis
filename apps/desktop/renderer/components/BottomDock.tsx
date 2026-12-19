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
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import type { HostElicitationFieldSchema } from "@metis/protocol/runtime";
import { useMetisBridge } from "../bridge/context";
import type {
  ApprovalDecision,
  ElicitationReplyPayload,
  PendingApproval,
  PendingQuestion,
} from "../bridge/types";
import { useKeyboard } from "../keyboard/context";
import {
  createApprovalCommands,
  createQuestionCommands,
  formatBinding,
  getCommandPrimaryBinding,
} from "../keyboard/registry";
import { findNextPendingAttention } from "./attention-summary";
import {
  buildInitialElicitationValues,
  hasElicitationFormInput,
  inspectElicitationUrl,
  validateElicitationForm,
  type ElicitationFormValues,
} from "./elicitation-utils";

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
  const [customAnswer, setCustomAnswer] = useState("");
  const [selectedOpt, setSelectedOpt] = useState<string | null>(null);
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

  const submittingRef = useRef<string | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const redirectInputRef = useRef<HTMLInputElement | null>(null);
  const customInputRef = useRef<HTMLInputElement | null>(null);

  const stateRef = useRef({
    approval,
    question,
    redirectNote,
    folded,
    selectedOpt,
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
    redirectNote,
    folded,
    selectedOpt,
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
    setCustomAnswer("");
    setSelectedOpt(null);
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

  const submitQuestion = async (id: string, answer: string) => {
    if (submittingRef.current === id) return;
    const s = stateRef.current;
    const sessionId = s.question?.sessionId;
    submittingRef.current = id;
    setSubmittingId(id);
    setSubmittingDecision("submit");
    try {
      const res = await (s.onRespondQuestion
        ? s.onRespondQuestion(id, answer)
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
  const approvalIsDestructive = approval?.riskLevel === "destructive";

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
  const questionOptions = question?.options;

  useEffect(() => {
    if (!questionId || questionMode !== "choice" || !questionOptions) return;
    const cmds = createQuestionCommands({
      options: questionOptions,
      isFolded: () => stateRef.current.folded,
      hasSelectedOption: () => Boolean(stateRef.current.selectedOpt),
      onToggleFold: () => setFolded((v) => !v),
      onSelectOption: (opt) => {
        setSelectedOpt(opt.label);
        setCustomAnswer("");
      },
      onFocusCustom: () => {
        customInputRef.current?.focus();
      },
      onSubmit: () => {
        const s = stateRef.current;
        if (s.question && s.selectedOpt)
          submitQuestion(s.question.id, s.selectedOpt);
      },
    });
    return kb.registerCommands(cmds);
  }, [kb.registerCommands, questionId, questionMode, questionOptions]);

  if (approval) {
    const isDestructive = approval.riskLevel === "destructive";
    const isSubmitting = submittingId === approval.id;
    return (
      <div
        ref={dockRef}
        className={`dock-card approval${isDestructive ? " destructive" : ""}`}
        data-testid="approval-dock"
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
            <span>
              {isDestructive ? "权限审批 · 高危" : "权限审批 · 写入"} (
              {approval.toolName})
            </span>
          </div>
          <div className="dock-head-right">
            <span className="dock-stamp mono">
              {approval.hostName} · {approval.cwd}
            </span>
            {queueBadge}
          </div>
        </div>

        <pre className="msg-code mono">{approval.command}</pre>
        <div style={{ fontSize: 12, color: "var(--metis-text-secondary)" }}>
          {approval.reason}
        </div>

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
                      <button
                        id={fieldId}
                        type="button"
                        role="switch"
                        aria-checked={checked}
                        aria-label={label}
                        disabled={isSubmitting}
                        className={`elicitation-switch${checked ? " is-on" : ""}`}
                        onClick={() => updateFieldValue(key, !checked)}
                      >
                        <span className="elicitation-switch-thumb" />
                      </button>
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
                      <select
                        id={fieldId}
                        className={`elicitation-select${error ? " has-error" : ""}`}
                        value={selected}
                        disabled={isSubmitting}
                        onChange={(e) => updateFieldValue(key, e.target.value)}
                      >
                        <option value="">请选择…</option>
                        {field.enum.map((optVal, idx) => (
                          <option key={optVal} value={optVal}>
                            {field.enumNames?.[idx] ?? optVal}
                          </option>
                        ))}
                      </select>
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

  if (question) {
    const chosen = selectedOpt ?? customAnswer.trim();
    const isSubmitting = submittingId === question.id;
    const optionKeys = question.options
      .map((o) => o.key)
      .filter((k) => /^[1-9]$/.test(k));
    const optionRangeHint =
      optionKeys.length > 1
        ? `${optionKeys[0]}–${optionKeys[optionKeys.length - 1]}`
        : (optionKeys[0] ?? "1–4");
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
            <span className="dock-subhint">
              {optionRangeHint} 选择 · O 自定义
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

        <div style={{ fontSize: 13, fontWeight: 500 }}>{question.prompt}</div>

        {!folded && (
          <>
            <div className="dock-options">
              {question.options.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  className={`dock-option ${selectedOpt === opt.label ? "selected" : ""}`}
                  disabled={isSubmitting}
                  onClick={() => {
                    setSelectedOpt(opt.label);
                    setCustomAnswer("");
                  }}
                >
                  <span className="kbd mono">{opt.key}</span>
                  <span className="dock-opt-copy">
                    <span style={{ fontWeight: 500 }}>{opt.label}</span>
                    <span className="dock-opt-detail">{opt.detail}</span>
                  </span>
                </button>
              ))}
            </div>

            <div className="dock-actions">
              <div className="dock-input-wrap">
                <input
                  ref={customInputRef}
                  type="text"
                  className="dock-input"
                  value={customAnswer}
                  disabled={isSubmitting}
                  onChange={(e) => {
                    setCustomAnswer(e.target.value);
                    if (e.target.value.trim()) setSelectedOpt(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      e.currentTarget.blur();
                      dockRef.current?.focus({ preventScroll: true });
                      return;
                    }
                    if (e.key === "Enter" && chosen && !isSubmitting) {
                      e.preventDefault();
                      e.stopPropagation();
                      void submitQuestion(question.id, chosen);
                    }
                  }}
                  placeholder="或输入自定义回答…"
                />
                <span className="kbd mono" title="按 O 聚焦自定义回答">
                  O
                </span>
              </div>
              <button
                type="button"
                className="btn-primary"
                disabled={!chosen || isSubmitting}
                onClick={() => {
                  if (chosen) void submitQuestion(question.id, chosen);
                }}
              >
                <span>{isSubmitting ? "提交中…" : "提交回答"}</span>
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
