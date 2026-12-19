import { useCallback, useEffect, useState } from "react";
import {
  ArrowUp,
  ChevronRight,
  Folder,
  FolderOpen,
  Home,
  Loader2,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type { RemoteDirectoryListing } from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";
import "../styles/settings.css";

export interface RemoteDirModalProps {
  nodeId: string;
  hostName: string;
  title?: string;
  confirmLabel?: string;
  onSelectPath: (path: string) => Promise<void> | void;
  onClose: () => void;
}

export function RemoteDirModal({
  nodeId,
  hostName,
  title = "选择项目文件夹",
  confirmLabel = "选择此目录",
  onSelectPath,
  onClose,
}: RemoteDirModalProps) {
  useRegisterOverlay(true);
  const { bridge } = useMetisBridge();
  const [listing, setListing] = useState<RemoteDirectoryListing | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const browse = useCallback(
    async (target?: string) => {
      if (!bridge.browseRemoteDirectory) {
        setError("当前节点暂不支持目录浏览，请直接输入或粘贴绝对路径。");
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const res = await bridge.browseRemoteDirectory(
          nodeId,
          target?.trim() || undefined,
        );
        if (!res.ok || !res.listing) {
          setError(res.error ?? "读取远程目录失败，可直接输入绝对路径");
          return;
        }
        setListing(res.listing);
        setPathInput(res.listing.path);
      } catch (e) {
        setError(
          e instanceof Error
            ? e.message
            : "读取远程目录失败，可直接输入绝对路径",
        );
      } finally {
        setLoading(false);
      }
    },
    [bridge, nodeId],
  );

  useEffect(() => {
    void browse();
  }, [browse]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const crumbs = listing?.crumbs ?? [];
  const parentCrumb = crumbs.length > 1 ? crumbs[crumbs.length - 2] : undefined;
  const selectedTarget = pathInput.trim() || listing?.path || "";
  const visibleEntries = (listing?.entries ?? []).filter((e) => !e.hidden);

  const handleConfirm = async () => {
    if (!selectedTarget || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onSelectPath(selectedTarget);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "添加工作区失败");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`${title} · ${hostName}`}
      onClick={onClose}
    >
      <div className="remote-dir-modal" onClick={(e) => e.stopPropagation()}>
        <header className="settings-header">
          <div className="st-row-ctrl">
            <FolderOpen size={15} style={{ color: "var(--metis-accent)" }} />
            <h2>{title} · {hostName}</h2>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </header>
        <div className="remote-dir-body">
          <div className="st-inline-form">
            <input
              type="text"
              className="st-input st-input-grow mono"
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  void browse(pathInput);
                }
              }}
              placeholder="输入或粘贴远程绝对路径，如 /srv/projects/my-app"
              aria-label="远程目录路径"
            />
            <button
              type="button"
              className="btn-secondary st-btn-sm"
              disabled={loading}
              onClick={() => void browse(pathInput)}
            >
              跳转
            </button>
          </div>
          {crumbs.length > 0 && (
            <div className="remote-dir-crumbs mono">
              {listing?.home && (
                <button
                  type="button"
                  className="st-ghost-btn"
                  onClick={() => void browse(listing.home)}
                  title="主目录"
                >
                  <Home size={12} />
                </button>
              )}
              {parentCrumb && (
                <button
                  type="button"
                  className="st-ghost-btn"
                  onClick={() => void browse(parentCrumb.path)}
                  title="上一级目录"
                >
                  <ArrowUp size={12} />
                </button>
              )}
              {crumbs.map((c, idx) => (
                <span key={c.path} className="remote-dir-crumb-item">
                  {idx > 0 && (
                    <ChevronRight
                      size={11}
                      style={{ color: "var(--metis-text-muted)" }}
                    />
                  )}
                  <button
                    type="button"
                    className="remote-dir-crumb-btn"
                    onClick={() => void browse(c.path)}
                  >
                    {c.name}
                  </button>
                </span>
              ))}
            </div>
          )}
          {error && <div className="st-error">{error}</div>}
          <div className="remote-dir-list">
            {loading ? (
              <div className="remote-dir-empty">
                <Loader2 size={14} className="spin-icon" />
                <span>正在读取目录…</span>
              </div>
            ) : visibleEntries.length === 0 ? (
              <div className="remote-dir-empty">
                <span>
                  {listing
                    ? "当前目录下没有可见子文件夹"
                    : "输入绝对路径或浏览远程主机目录"}
                </span>
              </div>
            ) : (
              visibleEntries.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  className="remote-dir-row"
                  onClick={() => void browse(entry.path)}
                >
                  <Folder
                    size={13}
                    style={{ color: "var(--metis-accent)", flexShrink: 0 }}
                  />
                  <span className="mono">{entry.name}</span>
                </button>
              ))
            )}
          </div>
          {listing?.truncated && (
            <div className="st-muted">
              目录条目较多，已截断显示；可在上方直接输入完整路径。
            </div>
          )}
        </div>
        <footer className="remote-dir-footer">
          <span className="st-muted mono remote-dir-selected">
            {selectedTarget || "未选择目录"}
          </span>
          <div className="st-row-ctrl">
            <button
              type="button"
              className="btn-secondary st-btn-sm"
              disabled={submitting}
              onClick={onClose}
            >
              取消
            </button>
            <button
              type="button"
              className="btn-primary st-btn-sm"
              disabled={!selectedTarget || submitting}
              onClick={() => void handleConfirm()}
            >
              <span>{submitting ? "处理中…" : confirmLabel}</span>
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
