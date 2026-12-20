import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  AlertCircle,
  Check,
  Copy,
  FileCode2,
  FileText,
  Image as ImageIcon,
  Quote,
  RefreshCw,
  WifiOff,
} from "lucide-react";
import type {
  MetisSessionArtifact,
  MetisSessionArtifactContent,
} from "@metis/protocol/runtime";
import { useMetisBridge } from "../bridge/context";
import type { ParsedFileReference } from "../bridge/path-utils";
import { writeClipboardText } from "../bridge/snapshot-utils";
import type { ComposerAttachment } from "../bridge/types";
import {
  buildArtifactComposerAttachment,
  buildSafeImageDataUrl,
  formatArtifactBytes,
  formatArtifactKindLabel,
  getArtifactDisplayTitle,
  sortArtifactsByRecency,
  type FocusedArtifactTarget,
} from "./artifacts-utils";
import { MarkdownBody } from "./MarkdownBody";

export type ArtifactsViewState =
  | "empty"
  | "loading"
  | "ready"
  | "offline"
  | "error";

export interface ArtifactsPaneProps {
  sessionId?: string;
  artifacts: readonly MetisSessionArtifact[];
  wide: boolean;
  active: boolean;
  hostOffline?: boolean;
  focusedArtifactTarget?: FocusedArtifactTarget | null;
  onAddAttachment?: (item: ComposerAttachment) => void;
  onOpenFile?: (target: ParsedFileReference) => void;
  onReturnFocusToCanvas?: () => void;
  /** Optional initial content for deterministic tests / pre-hydrated previews. */
  initialContent?: MetisSessionArtifactContent | null;
  /** Optional initial error message for deterministic tests. */
  initialError?: string | null;
}

const MAX_CACHED_ARTIFACTS = 32;

function putBoundedArtifactCache(
  cache: Map<string, MetisSessionArtifactContent>,
  key: string,
  value: MetisSessionArtifactContent,
): void {
  cache.delete(key);
  while (cache.size >= MAX_CACHED_ARTIFACTS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, value);
}

function ArtifactKindIcon({ kind }: { kind: MetisSessionArtifact["kind"] }) {
  if (kind === "image") return <ImageIcon size={13} aria-hidden="true" />;
  if (kind === "markdown") return <FileText size={13} aria-hidden="true" />;
  return <FileCode2 size={13} aria-hidden="true" />;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

export function ArtifactsPane({
  sessionId,
  artifacts,
  wide,
  active,
  hostOffline = false,
  focusedArtifactTarget,
  onAddAttachment,
  onOpenFile,
  onReturnFocusToCanvas,
  initialContent,
  initialError,
}: ArtifactsPaneProps) {
  const { bridge } = useMetisBridge();
  const sortedArtifacts = useMemo(
    () => sortArtifactsByRecency(artifacts),
    [artifacts],
  );
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    if (focusedArtifactTarget?.artifactId) {
      return focusedArtifactTarget.artifactId;
    }
    if (focusedArtifactTarget?.relativePath) {
      const hit = sortedArtifacts.find(
        (a) => a.relativePath === focusedArtifactTarget.relativePath,
      );
      if (hit) return hit.id;
    }
    return sortedArtifacts[0]?.id ?? null;
  });
  const [content, setContent] = useState<MetisSessionArtifactContent | null>(
    initialContent ?? null,
  );
  const [loading, setLoading] = useState<boolean>(
    () =>
      !initialContent &&
      !initialError &&
      !hostOffline &&
      sortedArtifacts.length > 0,
  );
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [refreshing, setRefreshing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [updatedPulse, setUpdatedPulse] = useState(false);

  const cacheRef = useRef<Map<string, MetisSessionArtifactContent>>(new Map());
  const seenRevisionRef = useRef<Map<string, string>>(new Map());
  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const activeSessionIdRef = useRef<string | undefined>(sessionId);
  activeSessionIdRef.current = sessionId;
  const readerScrollRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const updatedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (updatedTimerRef.current !== null) {
        window.clearTimeout(updatedTimerRef.current);
      }
    };
  }, []);

  // Sync focused target when explicitly opened from ThreadHeader / Scheme B / `/artifact`.
  useEffect(() => {
    if (!focusedArtifactTarget) return;
    if (focusedArtifactTarget.artifactId) {
      const exists = sortedArtifacts.some(
        (a) => a.id === focusedArtifactTarget.artifactId,
      );
      if (exists) {
        setSelectedId(focusedArtifactTarget.artifactId);
        return;
      }
    }
    if (focusedArtifactTarget.relativePath) {
      const hit = sortedArtifacts.find(
        (a) => a.relativePath === focusedArtifactTarget.relativePath,
      );
      if (hit) {
        setSelectedId(hit.id);
      }
    }
  }, [
    focusedArtifactTarget?.artifactId,
    focusedArtifactTarget?.relativePath,
    focusedArtifactTarget?.nonce,
    sortedArtifacts,
  ]);

  // Keep selectedId valid when artifact list changes or session switches.
  useEffect(() => {
    if (sortedArtifacts.length === 0) {
      reqSeqRef.current += 1;
      setSelectedId(null);
      setContent(null);
      setError(null);
      setLoading(false);
      return;
    }
    setSelectedId((prev) =>
      prev && sortedArtifacts.some((a) => a.id === prev)
        ? prev
        : (sortedArtifacts[0]?.id ?? null),
    );
  }, [sessionId, sortedArtifacts]);

  const activeArtifact = useMemo(
    () =>
      (selectedId
        ? sortedArtifacts.find((a) => a.id === selectedId)
        : undefined) ??
      sortedArtifacts[0] ??
      null,
    [selectedId, sortedArtifacts],
  );
  const activeArtifactIdRef = useRef<string | null>(activeArtifact?.id ?? null);
  activeArtifactIdRef.current = activeArtifact?.id ?? null;

  const effectiveContent = useMemo(
    () =>
      content &&
      activeArtifact &&
      content.artifact.id === activeArtifact.id &&
      (!sessionId || content.artifact.sessionId === sessionId)
        ? content
        : null,
    [content, activeArtifact, sessionId],
  );

  // Clear "已更新" pulse when switching session or artifact.
  useEffect(() => {
    if (updatedTimerRef.current !== null) {
      window.clearTimeout(updatedTimerRef.current);
      updatedTimerRef.current = null;
    }
    setUpdatedPulse(false);
  }, [sessionId, activeArtifact?.id]);

  const loadArtifactContent = useCallback(
    async (
      targetSessionId: string,
      artifact: MetisSessionArtifact,
      opts?: { readonly preserveScroll?: boolean; readonly force?: boolean },
    ) => {
      // Increment sequence BEFORE early returns so any slower in-flight request
      // for a previous artifact/session can never overwrite cached/offline state.
      const mySeq = ++reqSeqRef.current;
      const cacheKey = `${targetSessionId}:${artifact.id}`;
      const cached = cacheRef.current.get(cacheKey);
      if (cached) {
        // Refresh LRU recency.
        putBoundedArtifactCache(cacheRef.current, cacheKey, cached);
      }
      const isRevisionFresh =
        cached && cached.artifact.revision === artifact.revision;

      if (hostOffline) {
        if (cached) {
          setContent(cached);
          setError(null);
          setLoading(false);
        } else {
          setContent(null);
          setError(null);
          setLoading(false);
        }
        return;
      }

      if (isRevisionFresh && !opts?.force) {
        setContent(cached);
        setError(null);
        setLoading(false);
        return;
      }

      const prevScrollTop = opts?.preserveScroll
        ? (readerScrollRef.current?.scrollTop ?? 0)
        : 0;
      if (!cached) {
        setLoading(true);
      }
      setError(null);

      try {
        const result = await bridge.readSessionArtifact?.(targetSessionId, {
          artifactId: artifact.id,
          relativePath: artifact.relativePath,
        });
        if (
          !mountedRef.current ||
          reqSeqRef.current !== mySeq ||
          activeSessionIdRef.current !== targetSessionId ||
          activeArtifactIdRef.current !== artifact.id
        ) {
          return;
        }
        if (result) {
          putBoundedArtifactCache(cacheRef.current, cacheKey, result);
          setContent(result);
          setError(null);
          if (opts?.preserveScroll) {
            window.requestAnimationFrame(() => {
              if (readerScrollRef.current) {
                readerScrollRef.current.scrollTop = prevScrollTop;
              }
            });
          }
        } else {
          setContent(null);
          setError("未找到该产物文档或内容不可用");
        }
      } catch (err) {
        if (
          !mountedRef.current ||
          reqSeqRef.current !== mySeq ||
          activeSessionIdRef.current !== targetSessionId ||
          activeArtifactIdRef.current !== artifact.id
        ) {
          return;
        }
        const message =
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : "读取产物文档失败";
        setError(message);
      } finally {
        if (
          mountedRef.current &&
          reqSeqRef.current === mySeq &&
          activeSessionIdRef.current === targetSessionId
        ) {
          setLoading(false);
        }
      }
    },
    [bridge, hostOffline],
  );

  // Trigger content fetch when active artifact or its revision changes.
  useEffect(() => {
    if (!active || !sessionId || !activeArtifact) return;
    const revKey = `${sessionId}:${activeArtifact.id}`;
    const prevRev = seenRevisionRef.current.get(revKey);
    const isRevisionUpdate =
      prevRev !== undefined && prevRev !== activeArtifact.revision;
    seenRevisionRef.current.set(revKey, activeArtifact.revision);

    if (isRevisionUpdate) {
      setUpdatedPulse(true);
      if (updatedTimerRef.current !== null) {
        window.clearTimeout(updatedTimerRef.current);
      }
      updatedTimerRef.current = window.setTimeout(() => {
        setUpdatedPulse(false);
        updatedTimerRef.current = null;
      }, 2600);
    }

    void loadArtifactContent(sessionId, activeArtifact, {
      preserveScroll: isRevisionUpdate,
    });
  }, [
    active,
    sessionId,
    activeArtifact?.id,
    activeArtifact?.revision,
    hostOffline,
    loadArtifactContent,
  ]);

  const handleRefresh = useCallback(async () => {
    if (!sessionId || hostOffline || refreshing) return;
    const refreshSessionId = sessionId;
    setRefreshing(true);
    try {
      const updated = await bridge.listSessionArtifacts?.(refreshSessionId);
      if (
        !mountedRef.current ||
        activeSessionIdRef.current !== refreshSessionId
      ) {
        return;
      }
      const nextTarget =
        (activeArtifact
          ? updated?.find((a) => a.id === activeArtifact.id)
          : undefined) ??
        activeArtifact ??
        updated?.[0];
      if (nextTarget) {
        await loadArtifactContent(refreshSessionId, nextTarget, {
          preserveScroll: true,
          force: true,
        });
      }
    } finally {
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  }, [
    sessionId,
    hostOffline,
    refreshing,
    bridge,
    activeArtifact,
    loadArtifactContent,
  ]);

  const handleCopy = useCallback(() => {
    if (!activeArtifact) return;
    const textToCopy =
      activeArtifact.kind === "image"
        ? activeArtifact.relativePath
        : (effectiveContent?.content ?? activeArtifact.relativePath);
    void writeClipboardText(textToCopy);
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1500);
  }, [activeArtifact, effectiveContent]);

  const handleCite = useCallback(() => {
    if (!activeArtifact || !onAddAttachment) return;
    onAddAttachment(
      buildArtifactComposerAttachment(activeArtifact, effectiveContent),
    );
  }, [activeArtifact, effectiveContent, onAddAttachment]);

  const stepSelection = useCallback(
    (delta: 1 | -1) => {
      if (sortedArtifacts.length <= 1) return;
      const curIdx = activeArtifact
        ? sortedArtifacts.findIndex((a) => a.id === activeArtifact.id)
        : 0;
      const nextIdx =
        (curIdx + delta + sortedArtifacts.length) % sortedArtifacts.length;
      const next = sortedArtifacts[nextIdx];
      if (next) setSelectedId(next.id);
    },
    [sortedArtifacts, activeArtifact],
  );

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onReturnFocusToCanvas?.();
      return;
    }
    if (isEditableTarget(e.target)) return;
    if (e.key === "j" || e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      stepSelection(1);
      return;
    }
    if (e.key === "k" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      stepSelection(-1);
    }
  };

  if (sortedArtifacts.length === 0) {
    return (
      <div
        className="artifacts-shell"
        data-testid="artifacts-pane"
        data-artifacts-state="empty"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <div className="diff-state-box" data-testid="artifacts-empty-state">
          <div className="diff-state-icon" aria-hidden="true">
            <FileText size={15} />
          </div>
          <div className="diff-state-title">当前会话暂无产物文档</div>
          <div className="diff-state-desc">
            代理生成的实施计划、调研报告或图表将自动汇总至此，支持安全只读预览与引用。
          </div>
        </div>
      </div>
    );
  }

  const displayTitle = activeArtifact
    ? getArtifactDisplayTitle(activeArtifact)
    : "";

  const viewState: ArtifactsViewState = loading
    ? "loading"
    : error
      ? "error"
      : hostOffline && !effectiveContent
        ? "offline"
        : "ready";

  const renderReaderBody = () => {
    if (viewState === "loading") {
      return (
        <div
          className="artifacts-skeleton"
          role="status"
          aria-live="polite"
          data-testid="artifacts-loading-state"
        >
          <span className="metis-skeleton-bar" style={{ width: "44%" }} />
          <span className="metis-skeleton-bar" style={{ width: "86%" }} />
          <span className="metis-skeleton-bar" style={{ width: "74%" }} />
          <span className="metis-skeleton-bar" style={{ width: "62%" }} />
        </div>
      );
    }

    if (viewState === "error") {
      return (
        <div
          className="diff-state-box"
          role="alert"
          data-testid="artifacts-error-state"
        >
          <div className="diff-state-icon danger" aria-hidden="true">
            <AlertCircle size={15} />
          </div>
          <div className="diff-state-title">无法加载产物文档</div>
          <div className="diff-state-desc">{error}</div>
          <button
            type="button"
            className="btn-secondary diff-state-action"
            disabled={hostOffline}
            onClick={() => {
              if (sessionId && activeArtifact) {
                void loadArtifactContent(sessionId, activeArtifact, {
                  force: true,
                });
              }
            }}
            data-testid="artifacts-retry-btn"
          >
            <RefreshCw size={12} aria-hidden="true" />
            <span>重试</span>
          </button>
        </div>
      );
    }

    if (viewState === "offline") {
      return (
        <div
          className="diff-state-box"
          role="status"
          data-testid="artifacts-offline-state"
        >
          <div className="diff-state-icon" aria-hidden="true">
            <WifiOff size={15} />
          </div>
          <div className="diff-state-title">主机已离线</div>
          <div className="diff-state-desc">
            当前产物尚未缓存在本地，恢复主机连接后可重新读取。
          </div>
        </div>
      );
    }

    if (!effectiveContent || !activeArtifact) {
      return null;
    }

    if (activeArtifact.kind === "image") {
      const dataUrl = buildSafeImageDataUrl(
        effectiveContent.artifact.mimeType,
        effectiveContent.content,
      );
      if (!dataUrl) {
        return (
          <div
            className="diff-state-box"
            role="alert"
            data-testid="artifacts-unsafe-image-state"
          >
            <div className="diff-state-icon danger" aria-hidden="true">
              <AlertCircle size={15} />
            </div>
            <div className="diff-state-title">无法安全预览此图片格式</div>
            <div className="diff-state-desc">
              仅支持安全封装的 PNG / JPEG / WebP / GIF / SVG 图片预览。
            </div>
          </div>
        );
      }
      return (
        <div className="artifacts-image-stage" data-testid="artifacts-image-view">
          <img
            className="artifacts-image-preview"
            src={dataUrl}
            alt={displayTitle}
          />
        </div>
      );
    }

    if (activeArtifact.kind === "markdown") {
      return (
        <div
          className="artifacts-markdown-view"
          data-testid="artifacts-markdown-view"
        >
          <MarkdownBody
            content={effectiveContent.content}
            onOpenFile={onOpenFile}
          />
        </div>
      );
    }

    return (
      <pre
        className="artifacts-text-pre mono"
        data-testid="artifacts-text-view"
      >
        {effectiveContent.content}
      </pre>
    );
  };

  return (
    <div
      className="artifacts-shell"
      data-testid="artifacts-pane"
      data-artifacts-state={viewState}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      <div className="artifacts-toolbar">
        <div className="artifacts-toolbar-main">
          {!wide && (
            <select
              className="artifacts-select"
              aria-label="选择产物文档"
              value={activeArtifact?.id ?? ""}
              onChange={(e) => setSelectedId(e.target.value)}
              data-testid="artifacts-select"
            >
              {sortedArtifacts.map((item) => (
                <option key={item.id} value={item.id}>
                  {getArtifactDisplayTitle(item)}
                </option>
              ))}
            </select>
          )}
          {wide && activeArtifact && (
            <div className="artifacts-active-meta">
              <span
                className="artifacts-active-title"
                title={activeArtifact.relativePath}
              >
                {displayTitle}
              </span>
              <span className="artifacts-meta-chip mono">
                {formatArtifactKindLabel(activeArtifact.kind)} ·{" "}
                {formatArtifactBytes(activeArtifact.bytes)}
              </span>
            </div>
          )}
          {updatedPulse && (
            <span
              className="artifacts-updated-pill"
              role="status"
              data-testid="artifact-updated-pill"
            >
              已更新
            </span>
          )}
        </div>
        <div className="artifacts-toolbar-actions">
          {onAddAttachment && activeArtifact && (
            <button
              type="button"
              className="artifacts-tool-btn"
              onClick={handleCite}
              title="引用到当前输入区"
              aria-label="引用当前产物"
              data-testid="artifact-action-cite"
            >
              <Quote size={12} aria-hidden="true" />
              <span>引用</span>
            </button>
          )}
          {activeArtifact && (
            <button
              type="button"
              className={`artifacts-tool-btn ${copied ? "copied" : ""}`}
              onClick={handleCopy}
              title={
                activeArtifact.kind === "image" ? "复制相对路径" : "复制文档内容"
              }
              aria-label={
                activeArtifact.kind === "image" ? "复制相对路径" : "复制内容"
              }
              data-testid="artifact-action-copy"
            >
              {copied ? (
                <Check size={12} aria-hidden="true" />
              ) : (
                <Copy size={12} aria-hidden="true" />
              )}
              <span>{copied ? "已复制" : "复制"}</span>
            </button>
          )}
          <button
            type="button"
            className="artifacts-tool-btn"
            disabled={hostOffline || refreshing}
            onClick={() => void handleRefresh()}
            title={hostOffline ? "主机离线，暂无法刷新" : "刷新产物列表与内容"}
            aria-label="刷新产物"
            data-testid="artifact-action-refresh"
          >
            <RefreshCw
              size={12}
              className={refreshing ? "spin-slow" : undefined}
              aria-hidden="true"
            />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {hostOffline && effectiveContent && (
        <div
          className="artifacts-offline-bar"
          role="status"
          data-testid="artifacts-offline-banner"
        >
          <WifiOff size={12} aria-hidden="true" />
          <span>主机已离线 · 显示已缓存内容</span>
        </div>
      )}

      <div className={`artifacts-split ${wide ? "wide" : "narrow"}`}>
        {wide && (
          <nav
            className="artifacts-list"
            aria-label="产物文档列表"
            data-testid="artifacts-list"
          >
            {sortedArtifacts.map((item) => {
              const isSelected = activeArtifact?.id === item.id;
              const title = getArtifactDisplayTitle(item);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`artifacts-list-item ${isSelected ? "active" : ""}`}
                  aria-current={isSelected ? "true" : undefined}
                  onClick={() => setSelectedId(item.id)}
                  title={item.relativePath}
                  data-testid={`artifact-list-item-${item.id}`}
                >
                  <span className="artifacts-list-item-icon">
                    <ArtifactKindIcon kind={item.kind} />
                  </span>
                  <span className="artifacts-list-item-copy">
                    <span className="artifacts-list-item-title">{title}</span>
                    <span className="artifacts-list-item-sub mono">
                      {item.relativePath} · {formatArtifactBytes(item.bytes)}
                    </span>
                  </span>
                </button>
              );
            })}
          </nav>
        )}

        <div
          ref={readerScrollRef}
          className="artifacts-reader"
          data-testid="artifacts-reader"
          data-select-scope="artifact"
        >
          {activeArtifact && !wide && (
            <div className="artifacts-narrow-meta mono">
              <span>{activeArtifact.relativePath}</span>
              <span>
                {formatArtifactKindLabel(activeArtifact.kind)} ·{" "}
                {formatArtifactBytes(activeArtifact.bytes)}
              </span>
            </div>
          )}
          {effectiveContent?.truncated && (
            <div className="artifacts-truncated-note" role="status">
              内容已按安全预览上限截断显示
            </div>
          )}
          {renderReaderBody()}
        </div>
      </div>
    </div>
  );
}
