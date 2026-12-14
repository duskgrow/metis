import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  HelpCircle,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type {
  ApprovalDecision,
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
  otherPendingCount?: number;
  onJumpNextAttention?: () => void;
}

export function BottomDock({
  approval,
  question,
  onResolveApproval,
  onAnswerQuestion,
  onRespondApproval,
  onRespondQuestion,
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
  };

  useEffect(() => {
    setRedirectNote("");
    submittingRef.current = null;
    setSubmittingId(null);
    setSubmittingDecision(null);
  }, [approval?.id]);
  useEffect(() => {
    setCustomAnswer("");
    setSelectedOpt(null);
    setFolded(false);
    submittingRef.current = null;
    setSubmittingId(null);
    setSubmittingDecision(null);
  }, [question?.id]);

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
  const questionOptions = question?.options;

  useEffect(() => {
    if (!questionId || !questionOptions) return;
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
  }, [kb.registerCommands, questionId, questionOptions]);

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
