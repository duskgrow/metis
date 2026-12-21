import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  BookMarked,
  GitBranchPlus,
  Lock,
  MessageSquareText,
  Send,
  Settings,
  Sparkles,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type { ParsedFileReference } from "../bridge/path-utils";
import type {
  WorkAskQuoteContextDto,
  WorkCompiledBootContextDto,
  WorkMemoryHitDto,
  WorkRecordDto,
  WorkRunId,
} from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";
import { MarkdownBody } from "./MarkdownBody";
import type { SettingsTab } from "./SettingsModal";

const WORK_QA_POLL_INTERVAL_MS = 700;
export const WORK_QA_MAX_POLL_ATTEMPTS = 90;

interface WorkQaDrawerProps {
  nodeId: string;
  work: WorkRecordDto;
  initialQuote?: WorkAskQuoteContextDto | null;
  onClose: () => void;
  onPromoted?: (message: string) => void;
  onOpenSettings?: (tab?: SettingsTab) => void;
  onOpenFile?: (target: ParsedFileReference) => void;
}

export function WorkQaDrawer({
  nodeId,
  work,
  initialQuote = null,
  onClose,
  onPromoted,
  onOpenSettings,
  onOpenFile,
}: WorkQaDrawerProps) {
  useRegisterOverlay(true);

  const { bridge } = useMetisBridge();
  const [quote, setQuote] = useState<WorkAskQuoteContextDto | null>(initialQuote);
  const [question, setQuestion] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [polling, setPolling] = useState(false);
  const [runId, setRunId] = useState<WorkRunId | null>(null);
  const [answer, setAnswer] = useState("");
  const [recallHits, setRecallHits] = useState<readonly WorkMemoryHitDto[]>([]);
  const [bootContext, setBootContext] =
    useState<WorkCompiledBootContextDto | null>(null);
  const [executorUnavailable, setExecutorUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [promoting, setPromoting] = useState(false);
  const [promoteNotice, setPromoteNotice] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const mountedRef = useRef(true);
  const pollGenRef = useRef(0);
  const pollTimerRef = useRef<number | null>(null);

  const cancelActivePoll = useCallback(() => {
    pollGenRef.current += 1;
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const handleClose = useCallback(() => {
    cancelActivePoll();
    onClose();
  }, [cancelActivePoll, onClose]);

  useEffect(() => {
    setQuote(initialQuote);
  }, [initialQuote]);

  // Reset in-flight polling and work-scoped state on node/work switch
  useEffect(() => {
    cancelActivePoll();
    setQuestion("");
    setSubmitting(false);
    setPolling(false);
    setRunId(null);
    setAnswer("");
    setRecallHits([]);
    setBootContext(null);
    setExecutorUnavailable(false);
    setError(null);
    setPromoting(false);
    setPromoteNotice(null);
    inputRef.current?.focus();
  }, [cancelActivePoll, nodeId, work.id]);

  // Track mounted lifecycle and invalidate/clear pending poll timer on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pollGenRef.current += 1;
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, []);

  // IME-safe Esc closes Q&A drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      handleClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [handleClose]);

  const pollRun = useCallback(
    (targetRunId: WorkRunId, expectedGen?: number) => {
      if (!bridge.pollWorkAsk) return;
      if (pollTimerRef.current !== null) {
        window.clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      const gen = expectedGen ?? ++pollGenRef.current;
      if (!mountedRef.current || gen !== pollGenRef.current) return;
      setPolling(true);
      let attempts = 0;

      const tick = async () => {
        if (!mountedRef.current || gen !== pollGenRef.current) return;
        attempts += 1;
        let res: Awaited<ReturnType<NonNullable<typeof bridge.pollWorkAsk>>>;
        try {
          res = await bridge.pollWorkAsk!(nodeId, targetRunId);
        } catch (err) {
          if (!mountedRef.current || gen !== pollGenRef.current) return;
          setPolling(false);
          setError(err instanceof Error ? err.message : "轮询追问结果失败");
          return;
        }
        if (!mountedRef.current || gen !== pollGenRef.current) return;
        if (!res.ok || !res.data) {
          setPolling(false);
          setError(res.error ?? "轮询追问结果失败");
          return;
        }
        if (res.data.answer) {
          setAnswer(res.data.answer);
        }
        if (res.data.done) {
          setPolling(false);
          return;
        }
        if (attempts >= WORK_QA_MAX_POLL_ATTEMPTS) {
          setPolling(false);
          setError(
            "只读追问等待超时（已达最大轮询次数），请稍后重新发送追问或在详情中查看 Run 状态。",
          );
          return;
        }
        pollTimerRef.current = window.setTimeout(() => {
          pollTimerRef.current = null;
          if (!mountedRef.current || gen !== pollGenRef.current) return;
          void tick();
        }, WORK_QA_POLL_INTERVAL_MS);
      };
      void tick();
    },
    [bridge, nodeId],
  );

  const handleSubmit = async () => {
    const trimmed = question.trim();
    if (!trimmed || submitting || !bridge.askWork) return;
    cancelActivePoll();
    const gen = pollGenRef.current;
    setPolling(false);
    setSubmitting(true);
    setError(null);
    setExecutorUnavailable(false);
    setPromoteNotice(null);
    setAnswer("");
    setRunId(null);

    let res: Awaited<ReturnType<NonNullable<typeof bridge.askWork>>>;
    try {
      res = await bridge.askWork(nodeId, {
        workId: work.id,
        question: trimmed,
        ...(quote ? { quoteContext: quote } : {}),
      });
    } catch (err) {
      if (!mountedRef.current || gen !== pollGenRef.current) return;
      setSubmitting(false);
      setError(err instanceof Error ? err.message : "发起只读追问失败");
      return;
    }
    if (!mountedRef.current || gen !== pollGenRef.current) return;
    setSubmitting(false);

    if (!res.ok) {
      if (res.recallHits) setRecallHits(res.recallHits);
      if (res.bootContext) setBootContext(res.bootContext);
      if (res.code === "EXECUTOR_UNAVAILABLE") {
        setExecutorUnavailable(true);
        return;
      }
      setError(res.error ?? "发起只读追问失败");
      return;
    }

    const data = res.data;
    if (!data) return;
    setRecallHits(data.recallHits);
    setBootContext(data.bootContext);

    if (data.dispatched && data.run) {
      setRunId(data.run.id);
      if (data.run.summary) setAnswer(data.run.summary);
      if (
        data.run.status !== "completed" &&
        data.run.status !== "failed" &&
        data.run.status !== "cancelled"
      ) {
        pollRun(data.run.id, gen);
      } else if (!data.run.summary && bridge.pollWorkAsk) {
        pollRun(data.run.id, gen);
      }
    } else if (data.reason) {
      setError(data.reason);
    }
  };

  const handlePromote = async (mode: "note" | "spawn_work") => {
    if (!bridge.promoteWorkAsk || promoting) return;
    const baseTitle = question.trim()
      ? `${mode === "note" ? "追问笔记" : "跟进"}：${question.trim().slice(0, 48)}`
      : `${work.title} · 追问沉淀`;
    const body =
      answer.trim() ||
      recallHits.map((h) => `- **${h.title}**: ${h.snippet}`).join("\n") ||
      question.trim();
    if (!body) return;

    const gen = pollGenRef.current;
    setPromoting(true);
    setError(null);
    let res: Awaited<ReturnType<NonNullable<typeof bridge.promoteWorkAsk>>>;
    try {
      res = await bridge.promoteWorkAsk(nodeId, {
        workId: work.id,
        ...(runId ? { runId } : {}),
        mode,
        title: baseTitle,
        content: body,
        projectKey: work.projectKey,
      });
    } catch (err) {
      if (!mountedRef.current || gen !== pollGenRef.current) return;
      setPromoting(false);
      setError(err instanceof Error ? err.message : "沉淀追问结论失败");
      return;
    }
    if (!mountedRef.current || gen !== pollGenRef.current) return;
    setPromoting(false);
    if (!res.ok) {
      setError(res.error ?? "沉淀追问结论失败");
      return;
    }
    const msg =
      mode === "note"
        ? `已保存为 Note 制品「${baseTitle}」`
        : `已派生新 Work「${res.data?.work?.title ?? baseTitle}」`;
    setPromoteNotice(msg);
    onPromoted?.(msg);
  };

  const canPromote = Boolean(answer.trim() || recallHits.length > 0);

  return (
    <div
      className="work-drawer-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <aside
        className="work-drawer work-qa-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="就地只读追问抽屉"
        data-testid="work-qa-drawer"
      >
        <div className="work-drawer-header">
          <div className="work-drawer-title-group">
            <MessageSquareText size={15} className="work-drawer-icon" />
            <div className="work-drawer-title-stack">
              <h3 className="work-drawer-title">就地追问 · {work.title}</h3>
              <span className="work-qa-readonly-badge" data-testid="work-qa-readonly-badge">
                <Lock size={11} />
                <span>只读问答 Run · 禁止改写</span>
              </span>
            </div>
          </div>

          <button
            type="button"
            className="work-icon-btn"
            onClick={handleClose}
            aria-label="关闭就地追问抽屉"
            title="关闭 (Esc)"
          >
            <X size={15} />
          </button>
        </div>

        <div className="work-drawer-body work-qa-body">
          {quote && (
            <div className="work-qa-quote-card">
              <div className="work-qa-quote-head">
                <span>引用上下文 · {quote.label ?? quote.sourceKind}</span>
                <button
                  type="button"
                  className="work-icon-btn"
                  onClick={() => setQuote(null)}
                  aria-label="清除引用"
                  title="清除引用"
                >
                  <X size={12} />
                </button>
              </div>
              {quote.excerpt && (
                <div className="work-qa-quote-excerpt">{quote.excerpt}</div>
              )}
            </div>
          )}

          <div className="work-qa-composer">
            <textarea
              ref={inputRef}
              className="work-qa-textarea"
              rows={3}
              placeholder="针对当前 Work、制品或盲区提问…（Enter 提交，Shift+Enter 换行）"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
              data-testid="work-qa-input"
            />
            <div className="work-qa-composer-foot">
              <span className="work-muted-hint mono">
                {bootContext
                  ? `允许动词：${bootContext.allowedMcpVerbs.join(", ")}`
                  : "已机械裁除写工具与 work_mutate"}
              </span>
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-primary"
                disabled={submitting || !question.trim()}
                onClick={() => void handleSubmit()}
                data-testid="work-qa-submit"
              >
                <Send size={12} />
                <span>{submitting ? "追问中…" : "发送追问"}</span>
              </button>
            </div>
          </div>

          {executorUnavailable && (
            <div className="work-qa-degraded-banner">
              <div className="work-qa-degraded-text">
                <AlertCircle size={14} />
                <span>当前未配置在线模型，已为你就地召回相关上下文</span>
              </div>
              {onOpenSettings && (
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-secondary"
                  onClick={() => onOpenSettings("models")}
                >
                  <Settings size={11} />
                  <span>配置模型</span>
                </button>
              )}
            </div>
          )}

          {error && <div className="work-inline-error">{error}</div>}

          {(polling || answer) && (
            <div className="work-qa-answer-box" data-testid="work-qa-answer">
              <div className="work-l2-section-label">
                <Sparkles size={11} />
                <span>{polling ? "只读 Run 思考中…" : "只读问答结论"}</span>
              </div>
              {answer ? (
                <MarkdownBody content={answer} compact onOpenFile={onOpenFile} />
              ) : (
                <div className="work-muted-hint">正在等待只读 Run 返回回答…</div>
              )}
            </div>
          )}

          {recallHits.length > 0 && (
            <div className="work-l2-section">
              <div className="work-l2-section-label">
                本地就地召回上下文 ({recallHits.length})
              </div>
              <div className="work-recall-list">
                {recallHits.map((hit) => (
                  <div key={`${hit.source}-${hit.id}`} className="work-recall-hit">
                    <div className="work-recall-hit-top">
                      <span className="work-micro-tag tone-muted mono">
                        {hit.source}
                      </span>
                      <span className="work-recall-hit-title">{hit.title}</span>
                      {hit.freshness !== "fresh" && (
                        <span className="work-micro-tag tone-degraded">
                          {hit.freshness}
                        </span>
                      )}
                    </div>
                    <div className="work-recall-hit-snippet">{hit.snippet}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {canPromote && (
            <div className="work-qa-promote-bar">
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-secondary"
                disabled={promoting}
                onClick={() => void handlePromote("note")}
                data-testid="work-qa-promote-note"
              >
                <BookMarked size={12} />
                <span>记入笔记</span>
              </button>
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-primary"
                disabled={promoting}
                onClick={() => void handlePromote("spawn_work")}
                data-testid="work-qa-promote-work"
              >
                <GitBranchPlus size={12} />
                <span>派生为新 Work</span>
              </button>
            </div>
          )}

          {promoteNotice && (
            <div className="work-success-banner">{promoteNotice}</div>
          )}
        </div>
      </aside>
    </div>
  );
}
