import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Copy,
  FileDiff,
  FileText,
  GitBranch,
  History,
  Layers,
  MessageSquareText,
  Sprout,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type { ParsedFileReference } from "../bridge/path-utils";
import { writeClipboardText } from "../bridge/snapshot-utils";
import type {
  WorkArtifactId,
  WorkArtifactLayer,
  WorkArtifactReadResponse,
  WorkAskQuoteContextDto,
  WorkDetailResponse,
  WorkId,
  WorkRecordDto,
} from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";
import { DiffView } from "./DiffView";
import { MarkdownBody } from "./MarkdownBody";
import { SelectionPopover } from "./SelectionPopover";
import { WorkStatusMark } from "./WorkStatusMark";
import { formatArtifactBytes } from "./artifacts-utils";
import { MAX_SNIPPET_CHARS, getSelectionRect } from "./selection-utils";
import {
  WORK_ARTIFACT_KIND_LABEL,
  WORK_STATUS_LABEL,
  formatRelativeIso,
} from "./work-view-utils";

type L3Tab = "artifacts" | "events" | "heritage" | "diff";

interface WorkL3DrawerProps {
  nodeId: string;
  workId: WorkId;
  initialArtifactId?: WorkArtifactId;
  onClose: () => void;
  onSelectWork: (workId: WorkId) => void;
  onOpenAsk?: (work: WorkRecordDto, quote?: WorkAskQuoteContextDto) => void;
  onInheritHeritage?: (sourceWorkId: WorkId, targetWorkId: WorkId | "__new__") => Promise<void>;
  onOpenFile?: (target: ParsedFileReference) => void;
}

export function resolveWorkL3DrawerDiffTarget(
  nodeId: string,
  detail: Pick<WorkDetailResponse, "mount" | "work" | "linkedCwd">,
): {
  readonly hostId: string;
  readonly workspaceId: string;
  readonly cwd: string;
} | null {
  const cwd = detail.linkedCwd?.trim();
  if (!cwd) return null;
  const mountHostId =
    typeof detail.mount?.config?.hostId === "string" &&
    detail.mount.config.hostId.trim()
      ? detail.mount.config.hostId.trim()
      : "";
  return {
    hostId: mountHostId || nodeId,
    workspaceId: detail.mount?.id ?? detail.work.projectKey ?? detail.work.id,
    cwd,
  };
}

export function WorkL3Drawer({
  nodeId,
  workId,
  initialArtifactId,
  onClose,
  onSelectWork,
  onOpenAsk,
  onInheritHeritage,
  onOpenFile,
}: WorkL3DrawerProps) {
  useRegisterOverlay(true);

  const { bridge } = useMetisBridge();
  const [tab, setTab] = useState<L3Tab>("artifacts");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<WorkDetailResponse | null>(null);
  const [selectedArtifactId, setSelectedArtifactId] = useState<
    WorkArtifactId | undefined
  >(initialArtifactId);
  const [artifactLayer, setArtifactLayer] = useState<WorkArtifactLayer>("l3");
  const [artifactRead, setArtifactRead] =
    useState<WorkArtifactReadResponse | null>(null);
  const [artifactLoading, setArtifactLoading] = useState(false);
  const [artifactError, setArtifactError] = useState<string | null>(null);
  const [artifactRetrySeq, setArtifactRetrySeq] = useState(0);
  const [copiedHash, setCopiedHash] = useState(false);
  const [expandedEventSeq, setExpandedEventSeq] = useState<number | null>(null);
  const [selectionPop, setSelectionPop] = useState<{
    rect: DOMRect;
    text: string;
  } | null>(null);
  const readerRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  // Clear clipboard feedback timer on unmount
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  // IME-safe Esc closes drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onClose]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    setDetail(null);
    setArtifactRead(null);
    if (!bridge.getWorkDetail) {
      setLoading(false);
      setError("当前桥接不支持加载事项详情");
      return;
    }
    void bridge.getWorkDetail(nodeId, workId).then((res) => {
      if (!active) return;
      setLoading(false);
      if (!res.ok || !res.detail) {
        setError(res.error ?? "加载 Work 详情失败");
        return;
      }
      setDetail(res.detail);
      const nextArtId =
        initialArtifactId &&
        res.detail.artifacts.some((a) => a.id === initialArtifactId)
          ? initialArtifactId
          : res.detail.artifacts[0]?.id;
      setSelectedArtifactId(nextArtId);
      if (!res.detail.linkedCwd) {
        setTab((cur) => (cur === "diff" ? "artifacts" : cur));
      }
    });
    return () => {
      active = false;
    };
  }, [bridge, initialArtifactId, nodeId, workId]);

  useEffect(() => {
    if (artifactLayer !== "l3") {
      setArtifactLoading(false);
      setArtifactError(null);
      return;
    }
    if (!selectedArtifactId) {
      setArtifactRead(null);
      setArtifactLoading(false);
      setArtifactError(null);
      return;
    }
    if (!bridge.readWorkArtifact) {
      setArtifactRead(null);
      setArtifactLoading(false);
      setArtifactError("当前桥接不支持读取文档原始内容");
      return;
    }
    let active = true;
    setArtifactLoading(true);
    setArtifactError(null);
    setArtifactRead(null);
    void bridge
      .readWorkArtifact(nodeId, {
        artifactId: selectedArtifactId,
        layer: "l3",
        maxBytes: 256 * 1024,
      })
      .then((res) => {
        if (!active) return;
        setArtifactLoading(false);
        if (res.ok && res.data && res.data.cas) {
          setArtifactRead(res.data);
          setArtifactError(null);
        } else if (res.ok && res.data) {
          setArtifactRead(res.data);
          setArtifactError("未能读取到该文档的原始内容");
        } else {
          setArtifactRead(null);
          setArtifactError(res.error ?? "读取文档原始内容失败");
        }
      })
      .catch((err: unknown) => {
        if (!active) return;
        setArtifactLoading(false);
        setArtifactRead(null);
        setArtifactError(
          err instanceof Error ? err.message : "读取文档原始内容失败",
        );
      });
    return () => {
      active = false;
    };
  }, [artifactLayer, artifactRetrySeq, bridge, nodeId, selectedArtifactId]);

  const selectedArtifact = detail?.artifacts.find(
    (a) => a.id === selectedArtifactId,
  );
  const activeArtifactRead =
    artifactRead && artifactRead.artifact.id === selectedArtifactId
      ? artifactRead
      : null;

  const handleCopyArtifact = useCallback(() => {
    const text =
      artifactLayer === "l1"
        ? (selectedArtifact?.l1Summary ?? "")
        : artifactLayer === "l2"
          ? selectedArtifact
            ? JSON.stringify(selectedArtifact.l2Detail, null, 2)
            : ""
          : (activeArtifactRead?.cas?.content ?? "");
    if (!text) return;
    void writeClipboardText(text);
    setCopiedHash(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedHash(false);
    }, 1600);
  }, [activeArtifactRead, artifactLayer, selectedArtifact]);

  const handleReaderMouseUp = useCallback(() => {
    if (typeof window === "undefined") return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelectionPop(null);
      return;
    }
    const container = readerRef.current;
    if (!container) return;
    const range = sel.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer)) {
      setSelectionPop(null);
      return;
    }
    const text = sel.toString().trim();
    if (!text) {
      setSelectionPop(null);
      return;
    }
    const rect = getSelectionRect(range);
    if (!rect) return;
    setSelectionPop({ rect, text: text.slice(0, MAX_SNIPPET_CHARS) });
  }, []);

  const diffTarget = detail
    ? resolveWorkL3DrawerDiffTarget(nodeId, detail)
    : null;
  const hasLinkedCwd = Boolean(diffTarget);

  return (
    <div
      className="work-drawer-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className="work-drawer work-l3-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="事项详细记录抽屉"
        data-testid="work-l3-drawer"
      >
        <div className="work-drawer-header">
          <div className="work-drawer-title-group">
            {detail ? (
              <WorkStatusMark
                status={detail.work.status}
                size={14}
                decorative
                className="work-drawer-icon"
              />
            ) : (
              <Layers size={15} className="work-drawer-icon" />
            )}
            <div className="work-drawer-title-stack">
              <h3 className="work-drawer-title">
                {detail?.work.title ?? "加载中…"}
              </h3>
              <span className="work-drawer-sub mono">
                {workId}
                {detail ? ` · ${WORK_STATUS_LABEL[detail.work.status]}` : ""}
                {detail?.linkedCwd ? ` · ${detail.linkedCwd}` : " · 无工作区"}
              </span>
            </div>
          </div>

          <div className="work-drawer-head-actions">
            {detail && onOpenAsk && (
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-secondary"
                onClick={() => onOpenAsk(detail.work)}
              >
                <MessageSquareText size={12} />
                <span>就地追问</span>
              </button>
            )}
            <button
              type="button"
              className="work-icon-btn"
              onClick={onClose}
              aria-label="关闭详情抽屉"
              title="关闭 (Esc)"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="work-drawer-tabs" role="tablist" aria-label="详情标签">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "artifacts"}
            className={`work-tab-btn ${tab === "artifacts" ? "active" : ""}`}
            onClick={() => setTab("artifacts")}
            data-testid="work-l3-tab-artifacts"
          >
            <FileText size={12} />
            <span>产出文档</span>
            <span className="work-count-chip tnum">
              {detail?.artifacts.length ?? 0}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "events"}
            className={`work-tab-btn ${tab === "events" ? "active" : ""}`}
            onClick={() => setTab("events")}
            data-testid="work-l3-tab-events"
          >
            <History size={12} />
            <span>历史记录</span>
            <span className="work-count-chip tnum">
              {detail?.events.length ?? 0}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "heritage"}
            className={`work-tab-btn ${tab === "heritage" ? "active" : ""}`}
            onClick={() => setTab("heritage")}
            data-testid="work-l3-tab-heritage"
          >
            <GitBranch size={12} />
            <span>经验与关系</span>
            <span className="work-count-chip tnum">
              {detail?.edges.length ?? 0}
            </span>
          </button>
          {hasLinkedCwd && (
            <button
              type="button"
              role="tab"
              aria-selected={tab === "diff"}
              className={`work-tab-btn ${tab === "diff" ? "active" : ""}`}
              onClick={() => setTab("diff")}
              data-testid="work-l3-tab-diff"
            >
              <FileDiff size={12} />
              <span>工作区改动</span>
            </button>
          )}
        </div>

        <div className="work-drawer-body">
          {loading ? (
            <div className="work-drawer-empty">正在读取详细记录…</div>
          ) : error ? (
            <div className="work-inline-error">{error}</div>
          ) : !detail ? (
            <div className="work-drawer-empty">未找到对应事项详情</div>
          ) : tab === "artifacts" ? (
            <div className="work-l3-artifacts">
              <div className="work-l3-artifact-list">
                {detail.artifacts.length === 0 ? (
                  <div className="work-muted-hint">暂无关联产出文档</div>
                ) : (
                  detail.artifacts.map((art) => (
                    <button
                      key={art.id}
                      type="button"
                      className={`work-l3-artifact-item ${
                        art.id === selectedArtifactId ? "active" : ""
                      }`}
                      onClick={() => setSelectedArtifactId(art.id)}
                    >
                      <div className="work-l3-artifact-item-top">
                        <span className="work-micro-tag tone-muted">
                          {WORK_ARTIFACT_KIND_LABEL[art.kind]}
                        </span>
                        {art.freshness !== "fresh" && (
                          <span className="work-micro-tag tone-degraded">
                            {art.freshness}
                          </span>
                        )}
                      </div>
                      <div className="work-l3-artifact-item-title">{art.title}</div>
                      <div className="work-l3-artifact-item-meta mono">
                        {art.contentHash.slice(0, 10)} · {formatRelativeIso(art.createdAt)}
                      </div>
                    </button>
                  ))
                )}
              </div>

              <div
                ref={readerRef}
                className="work-l3-artifact-reader"
                data-selectable="true"
                data-select-scope="work-detail"
                onMouseUp={handleReaderMouseUp}
              >
                {selectedArtifact ? (
                  <>
                    <div className="work-l3-reader-toolbar">
                      <div className="segmented-mini" role="group" aria-label="文档查看方式">
                        {(
                          [
                            { id: "l1", label: "摘要" },
                            { id: "l2", label: "详情" },
                            { id: "l3", label: "全文" },
                          ] as const
                        ).map((layer) => (
                          <button
                            key={layer.id}
                            type="button"
                            className={artifactLayer === layer.id ? "active" : ""}
                            onClick={() => setArtifactLayer(layer.id)}
                            data-testid={`work-l3-layer-${layer.id}`}
                          >
                            {layer.label}
                          </button>
                        ))}
                      </div>
                      <div className="work-l3-reader-meta mono tnum">
                        {artifactLayer === "l3" && activeArtifactRead?.cas && (
                          <span>
                            {formatArtifactBytes(activeArtifactRead.cas.totalBytes)}
                            {activeArtifactRead.cas.truncated ? " (已截断)" : ""}
                          </span>
                        )}
                        <button
                          type="button"
                          className="work-icon-btn"
                          onClick={handleCopyArtifact}
                          aria-label="复制文档内容"
                          title="复制文档内容"
                        >
                          {copiedHash ? <Check size={12} /> : <Copy size={12} />}
                        </button>
                      </div>
                    </div>

                    {artifactLayer === "l1" ? (
                      <div className="work-l3-layer-box">
                        <div className="work-l2-section-label">一行摘要</div>
                        <p>{selectedArtifact.l1Summary}</p>
                      </div>
                    ) : artifactLayer === "l2" ? (
                      <div className="work-l3-layer-box">
                        <div className="work-l2-section-label">结构化详情</div>
                        <pre className="work-json-pre mono">
                          {JSON.stringify(selectedArtifact.l2Detail, null, 2)}
                        </pre>
                      </div>
                    ) : artifactLoading ? (
                      <div className="work-muted-hint">正在读取文档内容…</div>
                    ) : artifactError ? (
                      <div
                        className="work-inline-error"
                        data-testid="work-l3-artifact-error"
                      >
                        <div className="work-l3-artifact-error-row">
                          <span>{artifactError}</span>
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-secondary"
                            onClick={() => setArtifactRetrySeq((n) => n + 1)}
                            data-testid="work-l3-artifact-retry"
                          >
                            重试读取
                          </button>
                        </div>
                      </div>
                    ) : activeArtifactRead?.cas ? (
                      <div className="work-l3-cas-content">
                        <MarkdownBody
                          content={activeArtifactRead.cas.content}
                          compact
                          onOpenFile={onOpenFile}
                        />
                      </div>
                    ) : (
                      <div
                        className="work-inline-error"
                        data-testid="work-l3-artifact-error"
                      >
                        <div className="work-l3-artifact-error-row">
                          <span>未能读取到该文档的原始内容</span>
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-secondary"
                            onClick={() => setArtifactRetrySeq((n) => n + 1)}
                            data-testid="work-l3-artifact-retry"
                          >
                            重试读取
                          </button>
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="work-drawer-empty">选择左侧文档以查看摘要与全文内容</div>
                )}
              </div>
            </div>
          ) : tab === "events" ? (
            <div className="work-l3-events" data-testid="work-l3-events-list">
              {detail.events.length === 0 ? (
                <div className="work-drawer-empty">暂无不可变事件记录</div>
              ) : (
                detail.events.map((evt) => {
                  const isOpen = expandedEventSeq === evt.seq;
                  return (
                    <div key={evt.id} className="work-event-row">
                      <button
                        type="button"
                        className="work-event-head"
                        onClick={() =>
                          setExpandedEventSeq(isOpen ? null : evt.seq)
                        }
                      >
                        <span className="work-event-seq mono tnum">#{evt.seq}</span>
                        <span className="work-event-type mono">{evt.type}</span>
                        <span className="work-event-actor mono">{evt.actor}</span>
                        <span className="work-event-ts mono tnum">
                          {formatRelativeIso(evt.ts)}
                        </span>
                      </button>
                      {isOpen && (
                        <pre className="work-json-pre mono">
                          {JSON.stringify(evt.payload, null, 2)}
                        </pre>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          ) : tab === "heritage" ? (
            <div className="work-l3-heritage">
              <div className="work-l2-section">
                <div className="work-l2-section-label">
                  关联关系边 ({detail.edges.length})
                </div>
                {detail.edges.length === 0 ? (
                  <div className="work-muted-hint">暂无关联关系边</div>
                ) : (
                  <div className="work-edge-list">
                    {detail.edges.map((edge) => {
                      const peerId =
                        edge.fromId === detail.work.id ? edge.toId : edge.fromId;
                      return (
                        <button
                          key={`${edge.fromId}-${edge.kind}-${edge.toId}`}
                          type="button"
                          className="work-edge-item"
                          onClick={() => onSelectWork(peerId)}
                        >
                          <span className="work-micro-tag tone-muted mono">
                            {edge.kind}
                          </span>
                          <span className="mono">{peerId}</span>
                          {edge.reason && (
                            <span className="work-edge-reason">{edge.reason}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="work-l2-section">
                <div className="work-heritage-header">
                  <div className="work-l2-section-label">
                    可复用经验预览 ({detail.heritagePreview.items.length} 项决策/方案/经验)
                  </div>
                  {detail.work.status === "composted" && onInheritHeritage && (
                    <button
                      type="button"
                      className="work-btn work-btn-xs work-btn-accent"
                      onClick={() =>
                        void onInheritHeritage(detail.work.id, "__new__")
                      }
                    >
                      <Sprout size={11} />
                      <span>复用经验新建事项</span>
                    </button>
                  )}
                </div>
                {detail.heritagePreview.items.length === 0 ? (
                  <div className="work-muted-hint">
                    暂无结构化决策或经验文档（可在事项页中随时补充沉淀）
                  </div>
                ) : (
                  <div className="work-rejected-list">
                    {detail.heritagePreview.items.map((item) => (
                      <div key={item.sourceArtifactId} className="work-rejected-item">
                        <div className="work-rejected-title">
                          [{WORK_ARTIFACT_KIND_LABEL[item.kind]}] {item.title}
                        </div>
                        <div className="work-rejected-reason">{item.l1Summary}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="work-l3-diff-pane">
              {diffTarget ? (
                <DiffView
                  hostId={diffTarget.hostId}
                  nodeId={diffTarget.hostId}
                  workspaceId={diffTarget.workspaceId}
                  cwd={diffTarget.cwd}
                  active={tab === "diff"}
                  comments={[]}
                  onAddComment={() => {}}
                  onRemoveComment={() => {}}
                  onSendComments={() => {}}
                />
              ) : (
                <div className="work-drawer-empty">
                  该 Work 当前未挂载工作区目录
                </div>
              )}
            </div>
          )}
        </div>

        {selectionPop && detail && onOpenAsk && (
          <SelectionPopover
            rect={selectionPop.rect}
            boundsRect={readerRef.current?.getBoundingClientRect() ?? null}
            actions={[
              {
                id: "ask-qa-l3",
                label: "就地追问 (Q&A)",
                primary: true,
                icon: <MessageSquareText size={12} />,
                onSelect: () => {
                  const snippet = selectionPop.text;
                  setSelectionPop(null);
                  onOpenAsk(detail.work, {
                    sourceKind: "artifact",
                    label: selectedArtifact?.title ?? detail.work.title,
                    excerpt: snippet,
                    ...(selectedArtifact ? { artifactId: selectedArtifact.id } : {}),
                  });
                },
              },
            ]}
            onDismiss={() => setSelectionPop(null)}
            testId="work-l3-selection-popover"
          />
        )}
      </aside>
    </div>
  );
}
