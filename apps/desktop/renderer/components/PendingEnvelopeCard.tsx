import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  GitCompare,
  HelpCircle,
  MessageSquare,
  ShieldAlert,
  Terminal,
} from "lucide-react";
import type {
  HostElicitationFormSchema,
  HostQuestionOption,
} from "@metis/protocol/runtime";
import type { ParsedFileReference } from "../bridge/path-utils";
import { formatApprovalToolName } from "../bridge/tool-display-utils";
import type {
  ApprovalDecision,
  BridgePendingInteractionDto,
  ElicitationReplyPayload,
  WorkId,
} from "../bridge/types";
import {
  buildInitialElicitationValues,
  inspectElicitationUrl,
  validateElicitationForm,
  type ElicitationFormValues,
} from "./elicitation-utils";
import { MarkdownBody } from "./MarkdownBody";

export interface PendingEnvelopeCardProps {
  readonly item: BridgePendingInteractionDto;
  readonly busy?: boolean;
  readonly onOpenWork?: (workId: WorkId) => void;
  readonly onOpenSession?: (sessionId: string) => void;
  readonly onOpenSubagent?: (subagentId: string) => void;
  readonly onResolveWorkAction?: (
    item: BridgePendingInteractionDto,
    actionId: string,
    note: string,
  ) => void | Promise<void>;
  readonly onResolveApproval?: (
    requestId: string,
    sessionId: string,
    decision: ApprovalDecision,
    note?: string,
  ) => void | Promise<void>;
  readonly onAnswerQuestion?: (
    requestId: string,
    sessionId: string,
    answer: string,
  ) => void | Promise<void>;
  readonly onRespondElicitation?: (
    requestId: string,
    sessionId: string,
    reply: ElicitationReplyPayload,
  ) => void | Promise<void>;
  readonly onOpenExternalUrl?: (url: string) => void | Promise<void>;
  readonly onDefer?: (item: BridgePendingInteractionDto) => void;
  readonly onOpenFile?: (target: ParsedFileReference) => void;
}

interface ChoiceQuestionNormalized {
  readonly id: string;
  readonly question: string;
  readonly header?: string;
  readonly detail?: string;
  readonly multiSelect: boolean;
  readonly options: readonly {
    readonly key: string;
    readonly label: string;
    readonly detail?: string;
  }[];
}

interface ChoiceDraftState {
  readonly selected: readonly string[];
  readonly custom: string;
}

function extractChoiceQuestionsFromPayload(
  payload: BridgePendingInteractionDto["payload"],
): {
  readonly hasStructuredQuestions: boolean;
  readonly items: readonly ChoiceQuestionNormalized[];
} {
  if (payload.kind !== "choice") {
    return { hasStructuredQuestions: false, items: [] };
  }
  if (Array.isArray(payload.questions) && payload.questions.length > 0) {
    const items: ChoiceQuestionNormalized[] = payload.questions.map(
      (q, idx) => ({
        id: q.id || `${payload.requestId}-${idx + 1}`,
        question: q.question,
        ...(q.header ? { header: q.header } : {}),
        ...(q.detail ? { detail: q.detail } : {}),
        multiSelect: Boolean(q.multiSelect),
        options: (q.options ?? []).map(
          (opt: HostQuestionOption, optIdx: number) => ({
            key: opt.key ?? String(optIdx + 1),
            label: opt.label,
            ...(opt.detail ?? opt.description
              ? { detail: opt.detail ?? opt.description }
              : {}),
          }),
        ),
      }),
    );
    return { hasStructuredQuestions: true, items };
  }
  return {
    hasStructuredQuestions: false,
    items: [
      {
        id: payload.requestId,
        question: payload.prompt,
        ...(payload.header ? { header: payload.header } : {}),
        ...(payload.detail ? { detail: payload.detail } : {}),
        multiSelect: Boolean(payload.multiSelect),
        options: (payload.options ?? []).map((opt, optIdx) => ({
          key: opt.key || String(optIdx + 1),
          label: opt.label,
          ...(opt.detail ? { detail: opt.detail } : {}),
        })),
      },
    ],
  };
}

function buildInitialChoiceDrafts(
  payload: BridgePendingInteractionDto["payload"],
): Record<string, ChoiceDraftState> {
  const { items } = extractChoiceQuestionsFromPayload(payload);
  if (items.length === 1 && !items[0]!.multiSelect && items[0]!.options[0]) {
    return {
      [items[0]!.id]: {
        selected: [items[0]!.options[0]!.label],
        custom: "",
      },
    };
  }
  return {};
}

function isChoiceDraftReady(draft: ChoiceDraftState | undefined): boolean {
  return Boolean(
    draft && (draft.selected.length > 0 || draft.custom.trim().length > 0),
  );
}

export function PendingEnvelopeCard({
  item,
  busy = false,
  onOpenWork,
  onOpenSession,
  onOpenSubagent,
  onResolveWorkAction,
  onResolveApproval,
  onAnswerQuestion,
  onRespondElicitation,
  onOpenExternalUrl,
  onDefer,
  onOpenFile,
}: PendingEnvelopeCardProps) {
  const choiceMeta = useMemo(
    () => extractChoiceQuestionsFromPayload(item.payload),
    [item.payload],
  );
  const [rationaleOpen, setRationaleOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState("");
  const [choiceStepIdx, setChoiceStepIdx] = useState(0);
  const [choiceDrafts, setChoiceDrafts] = useState<
    Record<string, ChoiceDraftState>
  >(() => buildInitialChoiceDrafts(item.payload));
  const [formValues, setFormValues] = useState<ElicitationFormValues>(() =>
    item.payload.kind === "form"
      ? buildInitialElicitationValues(
          item.payload.schema as unknown as HostElicitationFormSchema,
        )
      : {},
  );
  const [formErrors, setFormErrors] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const prevItemIdRef = useRef(item.id);
  useEffect(() => {
    if (prevItemIdRef.current === item.id) return;
    prevItemIdRef.current = item.id;
    setRationaleOpen(false);
    setNoteOpen(false);
    setNote("");
    setChoiceStepIdx(0);
    setChoiceDrafts(buildInitialChoiceDrafts(item.payload));
    setFormValues(
      item.payload.kind === "form"
        ? buildInitialElicitationValues(
            item.payload.schema as unknown as HostElicitationFormSchema,
          )
        : {},
    );
    setFormErrors({});
  }, [item.id, item.payload]);

  const formSchema = useMemo(
    () =>
      item.payload.kind === "form"
        ? (item.payload.schema as unknown as HostElicitationFormSchema)
        : undefined,
    [item.payload],
  );

  const inspectedUrl = useMemo(
    () =>
      item.payload.kind === "choice" && item.payload.url
        ? inspectElicitationUrl(item.payload.url)
        : null,
    [item.payload],
  );

  const targetSessionId = item.source.subagentId ?? item.source.sessionId ?? "";

  const workCard =
    item.payload.kind === "compare" || item.payload.kind === "review"
      ? item.payload.card
      : null;

  const hasRationaleDetail = Boolean(
    workCard &&
      (workCard.l2.rationale.trim().length > 0 ||
        workCard.l2.rejectedOptions.length > 0 ||
        workCard.l2.testProofs.length > 0 ||
        workCard.l2.seamfulBlindspots.length > 0),
  );

  const handleApprovalClick = (decision: ApprovalDecision) => {
    if (busy || item.payload.kind !== "approval") return;
    void onResolveApproval?.(
      item.payload.requestId,
      targetSessionId,
      decision,
      note.trim() || undefined,
    );
  };

  const choiceItems = choiceMeta.items;
  const isChoiceBatch = choiceItems.length > 1;
  const safeChoiceStepIdx =
    choiceItems.length > 0
      ? Math.min(Math.max(0, choiceStepIdx), choiceItems.length - 1)
      : 0;
  const activeChoiceItem = choiceItems[safeChoiceStepIdx] ?? null;
  const activeChoiceDraft: ChoiceDraftState = activeChoiceItem
    ? (choiceDrafts[activeChoiceItem.id] ?? { selected: [], custom: "" })
    : { selected: [], custom: "" };
  const allChoicesReady =
    choiceItems.length > 0 &&
    choiceItems.every((q) => isChoiceDraftReady(choiceDrafts[q.id]));

  const handleChoiceSubmit = (explicitAnswer?: string) => {
    if (busy || item.payload.kind !== "choice") return;
    if (item.payload.requestId === "live" && !explicitAnswer && !allChoicesReady) {
      if (item.source.subagentId && onOpenSubagent) {
        onOpenSubagent(item.source.subagentId);
      } else if (item.source.sessionId && onOpenSession) {
        onOpenSession(item.source.sessionId);
      }
      return;
    }
    if (explicitAnswer?.trim()) {
      void onAnswerQuestion?.(
        item.payload.requestId,
        targetSessionId,
        explicitAnswer.trim(),
      );
      return;
    }
    if (!allChoicesReady) return;

    const structured = choiceItems.map((q) => {
      const draft = choiceDrafts[q.id];
      const selected = [...(draft?.selected ?? [])];
      const custom = draft?.custom.trim() || undefined;
      return {
        id: q.id,
        selected,
        ...(custom !== undefined ? { custom } : {}),
      };
    });

    if (choiceItems.length === 1) {
      const onlyItem = choiceItems[0]!;
      const onlyAns = structured[0]!;
      const hasBoth = onlyAns.selected.length > 0 && Boolean(onlyAns.custom);
      const needsStructured =
        onlyItem.multiSelect ||
        hasBoth ||
        choiceMeta.hasStructuredQuestions;
      if (!needsStructured) {
        const plain = onlyAns.selected[0] ?? onlyAns.custom ?? "";
        if (!plain) return;
        void onAnswerQuestion?.(item.payload.requestId, targetSessionId, plain);
        return;
      }
    }

    void onAnswerQuestion?.(
      item.payload.requestId,
      targetSessionId,
      JSON.stringify({ answers: structured }),
    );
  };

  const handleFormSubmit = (action: "accept" | "decline") => {
    if (busy || item.payload.kind !== "form") return;
    if (action === "decline") {
      void onRespondElicitation?.(item.payload.requestId, targetSessionId, {
        action: "decline",
      });
      return;
    }
    const check = validateElicitationForm(formSchema, formValues);
    setFormErrors(check.errors);
    if (!check.valid) return;
    void onRespondElicitation?.(item.payload.requestId, targetSessionId, {
      action: "accept",
      content: check.content,
    });
  };

  const handleJumpConversation = () => {
    if (item.source.subagentId && onOpenSubagent) {
      onOpenSubagent(item.source.subagentId);
    } else if (item.source.sessionId && onOpenSession) {
      onOpenSession(item.source.sessionId);
    } else if (item.source.workId && onOpenWork) {
      onOpenWork(item.source.workId);
    }
  };

  const hasConversationTarget = Boolean(
    item.source.subagentId || item.source.sessionId,
  );

  return (
    <article
      className={`bridge-pending-card ${item.blocking ? "is-blocking" : "is-async"}`}
      data-testid="bridge-pending-card"
      data-pending-id={item.id}
      data-pending-kind={item.kind}
    >
      {/* Slot 1 (clickable lineage) & Slot 2 (blocking status chip) */}
      <div className="bridge-pending-head">
        <nav className="bridge-pending-lineage" aria-label="来源路径">
          {item.source.workspaceLabel && (
            <span className="bridge-lineage-seg is-workspace">
              {item.source.workspaceLabel}
            </span>
          )}
          {item.source.workId && (
            <>
              {item.source.workspaceLabel && (
                <span className="bridge-lineage-sep" aria-hidden="true">
                  ›
                </span>
              )}
              <button
                type="button"
                className="bridge-lineage-link"
                onClick={() => onOpenWork?.(item.source.workId!)}
                title={item.source.workTitle ?? item.source.workId}
              >
                {item.source.workTitle ?? "关联事项"}
              </button>
            </>
          )}
          {item.source.sessionId && (
            <>
              {(item.source.workspaceLabel || item.source.workId) && (
                <span className="bridge-lineage-sep" aria-hidden="true">
                  ›
                </span>
              )}
              <button
                type="button"
                className="bridge-lineage-link"
                onClick={() => onOpenSession?.(item.source.sessionId!)}
              >
                {item.source.sessionTitle ?? "对话"}
              </button>
            </>
          )}
          {item.source.subagentId && (
            <>
              <span className="bridge-lineage-sep" aria-hidden="true">
                ›
              </span>
              <button
                type="button"
                className="bridge-lineage-link is-subagent"
                onClick={() =>
                  (onOpenSubagent ?? onOpenSession)?.(item.source.subagentId!)
                }
              >
                {item.source.subagentTitle ?? "子代理"}
              </button>
            </>
          )}
          {!item.source.workspaceLabel &&
            !item.source.workId &&
            !item.source.sessionId && (
              <span className="bridge-lineage-seg">全局总览</span>
            )}
        </nav>

        <span
          className={`bridge-status-chip ${item.blocking ? "is-blocking" : "is-async"}`}
          data-testid="bridge-pending-status-chip"
        >
          <span className="bridge-status-chip-dot" aria-hidden="true" />
          <span>{item.blocking ? "阻塞中 · 等待回复" : "异步待决"}</span>
        </span>
      </div>

      {/* Slot 3: Plain 1-sentence question */}
      <div className="bridge-pending-prompt">{item.prompt}</div>

      {/* Slot 4: Downstream impact */}
      {item.impact && (
        <div className="bridge-pending-impact">
          <Clock size={12} aria-hidden="true" />
          <span>{item.impact}</span>
        </div>
      )}

      {/* Slot 5: Typed payload renderer + 0ms inline rationale expand */}
      <div className="bridge-pending-payload">
        {item.payload.kind === "compare" && (
          <div className="bridge-compare-grid" data-testid="bridge-payload-compare">
            <div className="bridge-compare-col is-primary">
              <div className="bridge-compare-tag">
                <GitCompare size={11} aria-hidden="true" />
                <span>当前方案</span>
              </div>
              <div className="bridge-compare-title">
                {item.source.workTitle ?? item.payload.card.l1.title}
              </div>
              {item.payload.card.l1.deltaLine && (
                <div className="bridge-compare-desc">
                  {item.payload.card.l1.deltaLine}
                </div>
              )}
            </div>
            <div className="bridge-compare-col">
              <div className="bridge-compare-tag">
                <span>原有 / 对照方案</span>
              </div>
              <div className="bridge-compare-title">
                {item.payload.peerWorkTitle ?? "既有方案"}
              </div>
              <div className="bridge-compare-desc">
                {item.payload.conflictReason ??
                  item.payload.card.l2.rejectedOptions[0]?.reasonRejected ??
                  "两套方案存在互斥约定，需要明确保留方向。"}
              </div>
            </div>
          </div>
        )}

        {item.payload.kind === "review" && (
          <div className="bridge-review-summary" data-testid="bridge-payload-review">
            {item.payload.card.l1.deltaLine && (
              <div className="bridge-review-delta">
                {item.payload.card.l1.deltaLine}
              </div>
            )}
            {item.payload.card.l2.testProofs.length > 0 && (
              <div className="bridge-proof-chips">
                {item.payload.card.l2.testProofs.map((proof) => (
                  <span
                    key={proof.label}
                    className={`bridge-proof-chip is-${proof.status}`}
                  >
                    <span className="bridge-proof-chip-dot" aria-hidden="true" />
                    <span className="mono">{proof.label}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {item.payload.kind === "approval" && (
          <div className="bridge-approval-box" data-testid="bridge-payload-approval">
            <div className="bridge-approval-meta">
              <span
                className="bridge-approval-tool mono"
                title={item.payload.toolName}
              >
                <Terminal size={11} aria-hidden="true" />
                <span>
                  {formatApprovalToolName(item.payload.toolName) ||
                    item.payload.toolName}
                </span>
              </span>
              <span
                className={`bridge-risk-tag is-${item.payload.riskLevel}`}
              >
                {item.payload.riskLevel === "destructive" ? (
                  <>
                    <ShieldAlert size={11} aria-hidden="true" />
                    <span>高风险操作</span>
                  </>
                ) : item.payload.riskLevel === "write" ? (
                  <span>修改操作</span>
                ) : (
                  <span>只读检查</span>
                )}
              </span>
            </div>
            {item.payload.command && (
              <pre className="bridge-approval-cmd mono">
                {item.payload.command}
              </pre>
            )}
            {item.payload.reason && item.payload.reason !== item.prompt && (
              <div className="bridge-approval-reason">{item.payload.reason}</div>
            )}
          </div>
        )}

        {item.payload.kind === "choice" && activeChoiceItem && (
          <div className="bridge-choice-box" data-testid="bridge-payload-choice">
            {inspectedUrl && inspectedUrl.safe && inspectedUrl.url && (
              <div className="bridge-url-handoff">
                <span className="bridge-url-host mono">
                  {inspectedUrl.origin}
                  {inspectedUrl.remainder}
                </span>
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-secondary"
                  disabled={busy}
                  onClick={() => void onOpenExternalUrl?.(inspectedUrl.url!)}
                >
                  <ExternalLink size={11} aria-hidden="true" />
                  <span>打开外部页面</span>
                </button>
              </div>
            )}

            {isChoiceBatch && (
              <div
                className="bridge-choice-tabs"
                role="tablist"
                aria-label="问题步骤"
                data-testid="bridge-choice-tabs"
              >
                {choiceItems.map((q, idx) => {
                  const isCurrent = idx === safeChoiceStepIdx;
                  const isDone = isChoiceDraftReady(choiceDrafts[q.id]);
                  return (
                    <button
                      key={q.id}
                      type="button"
                      role="tab"
                      aria-selected={isCurrent}
                      className={`bridge-choice-tab${isCurrent ? " is-active" : ""}${isDone ? " is-answered" : ""}`}
                      onClick={() => setChoiceStepIdx(idx)}
                    >
                      <span
                        className={`bridge-choice-tab-dot${isDone ? " is-answered" : ""}`}
                        aria-hidden="true"
                      />
                      <span>
                        {q.header || `问题 ${idx + 1}/${choiceItems.length}`}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {(isChoiceBatch || activeChoiceItem.detail) && (
              <div className="bridge-choice-question-head">
                {isChoiceBatch && (
                  <div className="bridge-choice-question-text">
                    {activeChoiceItem.question}
                  </div>
                )}
                {activeChoiceItem.detail && (
                  <div className="bridge-choice-question-detail">
                    {activeChoiceItem.detail}
                  </div>
                )}
              </div>
            )}

            {activeChoiceItem.options.length > 0 && (
              <div
                className="bridge-choice-pills"
                role={activeChoiceItem.multiSelect ? "group" : "radiogroup"}
                aria-label="可选项"
              >
                {activeChoiceItem.options.map((opt) => {
                  const active = activeChoiceDraft.selected.includes(opt.label);
                  return (
                    <button
                      key={`${opt.key}-${opt.label}`}
                      type="button"
                      role={activeChoiceItem.multiSelect ? "checkbox" : "radio"}
                      aria-checked={active}
                      className={`bridge-choice-pill ${active ? "active" : ""}`}
                      disabled={busy}
                      onClick={() => {
                        setChoiceDrafts((prev) => {
                          const existing = prev[activeChoiceItem.id] ?? {
                            selected: [],
                            custom: "",
                          };
                          if (activeChoiceItem.multiSelect) {
                            const has = existing.selected.includes(opt.label);
                            const nextSelected = has
                              ? existing.selected.filter((l) => l !== opt.label)
                              : [...existing.selected, opt.label];
                            return {
                              ...prev,
                              [activeChoiceItem.id]: {
                                ...existing,
                                selected: nextSelected,
                              },
                            };
                          }
                          return {
                            ...prev,
                            [activeChoiceItem.id]: {
                              selected: [opt.label],
                              custom: "",
                            },
                          };
                        });
                      }}
                    >
                      <span className="bridge-choice-pill-label-row">
                        {activeChoiceItem.multiSelect && (
                          <span
                            className={`bridge-choice-pill-check${active ? " checked" : ""}`}
                            aria-hidden="true"
                          >
                            {active ? <Check size={10} /> : null}
                          </span>
                        )}
                        <span className="bridge-choice-pill-label">
                          {opt.label}
                        </span>
                      </span>
                      {opt.detail && (
                        <span className="bridge-choice-pill-detail">
                          {opt.detail}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {!inspectedUrl && (
              <div className="bridge-choice-custom">
                <HelpCircle size={12} aria-hidden="true" />
                <input
                  type="text"
                  className="bridge-inline-input"
                  placeholder={
                    activeChoiceItem.options.length > 0
                      ? activeChoiceItem.multiSelect
                        ? "补充自定义说明（可选）…"
                        : "或直接输入你的自定义回复…"
                      : "输入回复内容后点击发送…"
                  }
                  value={activeChoiceDraft.custom}
                  disabled={busy}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setChoiceDrafts((prev) => {
                      const existing = prev[activeChoiceItem.id] ?? {
                        selected: [],
                        custom: "",
                      };
                      if (activeChoiceItem.multiSelect) {
                        return {
                          ...prev,
                          [activeChoiceItem.id]: {
                            ...existing,
                            custom: nextVal,
                          },
                        };
                      }
                      return {
                        ...prev,
                        [activeChoiceItem.id]: {
                          selected: nextVal.trim() ? [] : existing.selected,
                          custom: nextVal,
                        },
                      };
                    });
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      if (allChoicesReady) {
                        handleChoiceSubmit();
                        return;
                      }
                      if (
                        isChoiceBatch &&
                        isChoiceDraftReady(activeChoiceDraft)
                      ) {
                        const nextUnanswered = choiceItems.findIndex(
                          (q, idx) =>
                            idx > safeChoiceStepIdx &&
                            !isChoiceDraftReady(choiceDrafts[q.id]),
                        );
                        const targetIdx =
                          nextUnanswered >= 0
                            ? nextUnanswered
                            : choiceItems.findIndex(
                                (q) => !isChoiceDraftReady(choiceDrafts[q.id]),
                              );
                        if (targetIdx >= 0) {
                          setChoiceStepIdx(targetIdx);
                          return;
                        }
                      }
                      handleChoiceSubmit();
                    }
                  }}
                />
              </div>
            )}
          </div>
        )}

        {item.payload.kind === "form" && formSchema?.properties && (
          <div className="bridge-form-box" data-testid="bridge-payload-form">
            {item.payload.message && (
              <div className="bridge-form-desc">{item.payload.message}</div>
            )}
            <div className="bridge-form-grid">
              {Object.entries(formSchema.properties).map(([fieldKey, field]) => {
                const required = (formSchema.required ?? []).includes(fieldKey);
                const val = formValues[fieldKey];
                const err = formErrors[fieldKey];
                if (
                  field.type === "array" &&
                  field.items?.enum &&
                  field.items.enum.length > 0
                ) {
                  const selectedArr = Array.isArray(val)
                    ? val.filter((v): v is string => typeof v === "string")
                    : [];
                  const toggleChip = (optVal: string) => {
                    setFormValues((prev) => {
                      const cur = Array.isArray(prev[fieldKey])
                        ? (prev[fieldKey] as unknown[]).filter(
                            (v): v is string => typeof v === "string",
                          )
                        : [];
                      const next = cur.includes(optVal)
                        ? cur.filter((v) => v !== optVal)
                        : [...cur, optVal];
                      return { ...prev, [fieldKey]: next };
                    });
                  };
                  return (
                    <div
                      key={fieldKey}
                      className="bridge-form-field"
                      data-field-key={fieldKey}
                    >
                      <span className="bridge-form-label">
                        {field.title ?? fieldKey}
                        {required && <span className="bridge-form-req">*</span>}
                      </span>
                      <div
                        className="bridge-form-chips"
                        role="group"
                        aria-label={field.title ?? fieldKey}
                      >
                        {field.items.enum.map((optVal, optIdx) => {
                          const optLabel =
                            field.items?.enumNames?.[optIdx] ?? optVal;
                          const active = selectedArr.includes(optVal);
                          return (
                            <button
                              key={optVal}
                              type="button"
                              aria-pressed={active}
                              disabled={busy}
                              className={`bridge-form-chip${active ? " active" : ""}`}
                              onClick={() => toggleChip(optVal)}
                            >
                              {optLabel}
                            </button>
                          );
                        })}
                      </div>
                      {err && <span className="bridge-form-error">{err}</span>}
                    </div>
                  );
                }
                return (
                  <label key={fieldKey} className="bridge-form-field">
                    <span className="bridge-form-label">
                      {field.title ?? fieldKey}
                      {required && <span className="bridge-form-req">*</span>}
                    </span>
                    {field.type === "boolean" ? (
                      <span className="bridge-form-check">
                        <input
                          type="checkbox"
                          checked={Boolean(val)}
                          disabled={busy}
                          onChange={(e) =>
                            setFormValues((prev) => ({
                              ...prev,
                              [fieldKey]: e.target.checked,
                            }))
                          }
                        />
                        <span>{field.description ?? "启用"}</span>
                      </span>
                    ) : field.enum && field.enum.length > 0 ? (
                      <select
                        className="work-select-input"
                        value={typeof val === "string" ? val : ""}
                        disabled={busy}
                        onChange={(e) =>
                          setFormValues((prev) => ({
                            ...prev,
                            [fieldKey]: e.target.value,
                          }))
                        }
                      >
                        <option value="">请选择…</option>
                        {field.enum.map((opt, optIdx) => (
                          <option key={opt} value={opt}>
                            {field.enumNames?.[optIdx] ?? opt}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type={
                          field.type === "number" || field.type === "integer"
                            ? "number"
                            : "text"
                        }
                        className="work-text-input"
                        value={
                          typeof val === "string" || typeof val === "number"
                            ? String(val)
                            : ""
                        }
                        placeholder={field.description ?? ""}
                        disabled={busy}
                        onChange={(e) =>
                          setFormValues((prev) => ({
                            ...prev,
                            [fieldKey]: e.target.value,
                          }))
                        }
                      />
                    )}
                    {err && <span className="bridge-form-error">{err}</span>}
                  </label>
                );
              })}
            </div>
          </div>
        )}

        {hasRationaleDetail && workCard && (
          <div className="bridge-rationale-wrap">
            <button
              type="button"
              className="bridge-rationale-toggle"
              aria-expanded={rationaleOpen}
              onClick={() => setRationaleOpen((v) => !v)}
              data-testid="bridge-rationale-toggle"
            >
              {rationaleOpen ? (
                <ChevronDown size={12} aria-hidden="true" />
              ) : (
                <ChevronRight size={12} aria-hidden="true" />
              )}
              <span>{rationaleOpen ? "收起原因与影响" : "展开原因与影响"}</span>
            </button>

            {rationaleOpen && (
              <div
                className="bridge-rationale-body"
                data-testid="bridge-rationale-body"
              >
                {workCard.l2.rationale.trim().length > 0 && (
                  <div className="bridge-rationale-section">
                    <div className="bridge-rationale-label">详细说明</div>
                    <MarkdownBody
                      content={workCard.l2.rationale}
                      compact
                      onOpenFile={onOpenFile}
                    />
                  </div>
                )}

                {workCard.l2.rejectedOptions.length > 0 && (
                  <div className="bridge-rationale-section">
                    <div className="bridge-rationale-label">已排除的备选方案</div>
                    <ul className="bridge-rationale-list">
                      {workCard.l2.rejectedOptions.map((opt) => (
                        <li key={opt.option}>
                          <strong>{opt.option}</strong>：{opt.reasonRejected}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {workCard.l2.seamfulBlindspots.length > 0 && (
                  <div className="bridge-rationale-callout">
                    <div className="bridge-rationale-callout-head">
                      <AlertTriangle size={12} aria-hidden="true" />
                      <span>需要注意的边界</span>
                    </div>
                    <ul>
                      {workCard.l2.seamfulBlindspots.map((spot) => (
                        <li key={spot}>{spot}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Optional note input */}
      {noteOpen && (
        <div className="bridge-pending-note-row">
          <input
            type="text"
            className="work-text-input"
            placeholder="补充一句说明或修改意见（可选）…"
            value={note}
            disabled={busy}
            onChange={(e) => setNote(e.target.value)}
          />
        </div>
      )}

      {/* Slot 6: Direct action buttons + optional note + defer + enter conversation */}
      <div className="bridge-pending-actions">
        <div className="bridge-pending-actions-main">
          {item.payload.kind === "approval" ? (
            <>
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-primary"
                disabled={busy}
                onClick={() => handleApprovalClick("allow_once")}
                data-testid="bridge-action-allow-once"
              >
                允许本次
              </button>
              {item.payload.riskLevel !== "destructive" && (
                <button
                  type="button"
                  className="work-btn work-btn-sm work-btn-secondary"
                  disabled={busy}
                  onClick={() => handleApprovalClick("allow_session")}
                >
                  本对话允许
                </button>
              )}
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-danger"
                disabled={busy}
                onClick={() => handleApprovalClick("deny")}
                data-testid="bridge-action-deny"
              >
                拒绝
              </button>
            </>
          ) : item.payload.kind === "choice" ? (
            <>
              {inspectedUrl && inspectedUrl.safe && inspectedUrl.url ? (
                <button
                  type="button"
                  className="work-btn work-btn-sm work-btn-primary"
                  disabled={busy}
                  onClick={() => void onOpenExternalUrl?.(inspectedUrl.url!)}
                >
                  打开确认链接
                </button>
              ) : (
                <button
                  type="button"
                  className="work-btn work-btn-sm work-btn-primary"
                  disabled={
                    busy ||
                    (item.payload.requestId !== "live" && !allChoicesReady)
                  }
                  onClick={() => handleChoiceSubmit()}
                  data-testid="bridge-action-choice-submit"
                >
                  {item.payload.requestId === "live" && !allChoicesReady
                    ? "前往对话回复"
                    : isChoiceBatch
                      ? "提交全部"
                      : activeChoiceItem?.multiSelect
                        ? "提交选择"
                        : "发送回复"}
                </button>
              )}
            </>
          ) : item.payload.kind === "form" ? (
            <>
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-primary"
                disabled={busy}
                onClick={() => handleFormSubmit("accept")}
                data-testid="bridge-action-form-submit"
              >
                提交信息
              </button>
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-secondary"
                disabled={busy}
                onClick={() => handleFormSubmit("decline")}
              >
                暂不提供
              </button>
            </>
          ) : (
            item.actions
              .filter((a) => a.id !== "defer" && a.id !== "ask_followup")
              .map((act) => (
                <button
                  key={act.id}
                  type="button"
                  className={`work-btn work-btn-sm ${
                    act.style === "primary"
                      ? "work-btn-primary"
                      : act.style === "danger"
                        ? "work-btn-danger"
                        : "work-btn-secondary"
                  }`}
                  disabled={busy}
                  onClick={() => void onResolveWorkAction?.(item, act.id, note.trim())}
                  data-testid={`bridge-action-${act.id}`}
                >
                  {act.label}
                </button>
              ))
          )}

          {(item.payload.kind === "approval" ||
            item.payload.kind === "compare" ||
            item.payload.kind === "review") && (
            <button
              type="button"
              className={`work-btn work-btn-xs work-btn-ghost ${noteOpen ? "active" : ""}`}
              disabled={busy}
              onClick={() => setNoteOpen((v) => !v)}
            >
              <MessageSquare size={11} aria-hidden="true" />
              <span>{noteOpen ? "收起备注" : "附带说明"}</span>
            </button>
          )}
        </div>

        <div className="bridge-pending-actions-side">
          {onDefer && (
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-ghost"
              disabled={busy}
              onClick={() => onDefer(item)}
              data-testid="bridge-action-defer"
            >
              暂缓
            </button>
          )}
          {(hasConversationTarget || item.source.workId) && (
            <button
              type="button"
              className="bridge-enter-link"
              onClick={handleJumpConversation}
              data-testid="bridge-action-enter-chat"
            >
              <span>{hasConversationTarget ? "进入对话" : "查看事项"}</span>
              <ArrowRight size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </article>
  );
}
