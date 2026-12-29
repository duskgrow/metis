import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  FolderDown,
  X,
} from "lucide-react";
import { isForbiddenWorkspaceMetisPath } from "@metis/protocol/work";
import { useMetisBridge } from "../bridge/context";
import type { ParsedFileReference } from "../bridge/path-utils";
import type { WorkArtifactId, WorkArtifactKind, WorkId } from "../bridge/types";
import { AnchoredPopover } from "./primitives/index";

function slugifyPromoteName(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/\.[a-z0-9]{1,8}$/i, "")
    .replace(/[\s/\\:*?"<>|]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

export function buildDefaultWorkArtifactPromotePath(opts: {
  readonly kind: WorkArtifactKind;
  readonly title: string;
  readonly id: WorkArtifactId;
}): string {
  const slug = slugifyPromoteName(opts.title, opts.id);
  if (opts.kind === "decision") {
    return `docs/decisions/${slug}.md`;
  }
  if (opts.kind === "spec") {
    return `docs/plans/${slug}.md`;
  }
  return `docs/notes/${slug}.md`;
}

export function buildDefaultSessionArtifactPromotePath(opts: {
  readonly relativePath: string;
  readonly name: string;
  readonly kind: "markdown" | "text" | "image";
}): string {
  const norm = opts.relativePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
  const segments = norm
    .split("/")
    .filter((seg) => seg && seg !== "." && seg !== ".." && seg.toLowerCase() !== ".metis");
  const baseName = segments[segments.length - 1] || opts.name || "artifact.md";
  const safeBase = baseName.replace(/[\s:*?"<>|]+/g, "-");
  if (segments.length >= 2) {
    const first = segments[0]!.toLowerCase();
    if (first === "docs") {
      return segments.join("/");
    }
    if (first === "plans" || first === "decisions" || first === "notes" || first === "research") {
      return `docs/${segments.join("/")}`;
    }
  }
  const ext = opts.kind === "markdown" && !/\.[a-z0-9]+$/i.test(safeBase) ? ".md" : "";
  return `docs/plans/${safeBase}${ext}`;
}

export function validatePromoteTargetPath(raw: string): string | null {
  const norm = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "");
  if (!norm) return "请输入目标相对路径（例如 docs/plans/spec.md）";
  if (/[\x00-\x1f\x7f]/.test(norm)) return "路径包含非法控制字符";
  if (norm.startsWith("/") || /^[A-Za-z]:\//.test(norm)) {
    return "请填写仓库内相对路径，勿使用绝对路径";
  }
  if (norm.endsWith("/")) return "目标路径须包含文件名";
  const segs = norm.split("/");
  if (segs.some((seg) => !seg || seg === "." || seg === "..")) {
    return "路径不能包含空段或 .. 越界目录";
  }
  if (isForbiddenWorkspaceMetisPath(norm)) {
    return "请勿写入仓库内 .metis/ 目录，建议沉淀至 docs/ 下";
  }
  if (norm.length > 320) return "目标路径过长";
  return null;
}

export interface PromoteArtifactPopoverProps {
  readonly nodeId: string;
  readonly cwd?: string;
  readonly workId?: WorkId;
  readonly artifactId?: WorkArtifactId;
  readonly sessionId?: string;
  readonly sessionArtifactId?: string;
  readonly defaultTargetPath: string;
  readonly label?: string;
  readonly triggerClassName?: string;
  readonly placement?: "down" | "up";
  readonly align?: "start" | "end";
  readonly disabled?: boolean;
  readonly testId?: string;
  readonly onOpenFile?: (target: ParsedFileReference) => void;
}

export function PromoteArtifactPopover({
  nodeId,
  cwd,
  workId,
  artifactId,
  sessionId,
  sessionArtifactId,
  defaultTargetPath,
  label = "沉淀至仓库",
  triggerClassName = "work-btn work-btn-xs work-btn-secondary",
  placement = "down",
  align = "end",
  disabled = false,
  testId = "promote-artifact-trigger",
  onOpenFile,
}: PromoteArtifactPopoverProps) {
  const { bridge } = useMetisBridge();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);

  const [open, setOpen] = useState(false);
  const [targetPath, setTargetPath] = useState(defaultTargetPath);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflictPath, setConflictPath] = useState<string | null>(null);
  const [promotedPath, setPromotedPath] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setTargetPath(defaultTargetPath);
    setError(null);
    setConflictPath(null);
    setPromotedPath(null);
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 20);
    return () => window.clearTimeout(timer);
  }, [defaultTargetPath, open]);

  if (!cwd?.trim() || !nodeId?.trim() || !bridge.performWorkAction) {
    return null;
  }

  const hasValidTarget = Boolean(
    (workId && artifactId) || (sessionId && sessionArtifactId),
  );
  if (!hasValidTarget) return null;

  const submitPromote = async (overwrite: boolean) => {
    if (submitting || !bridge.performWorkAction) return;
    const cleaned = targetPath
      .trim()
      .replace(/\\/g, "/")
      .replace(/^(?:\.\/)+/, "");
    const validationErr = validatePromoteTargetPath(cleaned);
    if (validationErr) {
      setError(validationErr);
      setConflictPath(null);
      return;
    }

    setSubmitting(true);
    setError(null);
    if (overwrite) {
      setConflictPath(null);
    }

    try {
      const res = await bridge.performWorkAction(nodeId, {
        ...(workId ? { workId } : {}),
        action: "promote_artifact",
        ...(artifactId ? { artifactId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(sessionArtifactId ? { sessionArtifactId } : {}),
        targetPath: cleaned,
        ...(overwrite ? { overwrite: true } : {}),
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        if (res.code === "ERR_CONFLICT") {
          setConflictPath(cleaned);
          setError(null);
          return;
        }
        setError(res.error ?? "沉淀文档到仓库失败，请重试");
        return;
      }
      const savedPath = res.result?.promotedArtifact?.targetPath || cleaned;
      setConflictPath(null);
      setPromotedPath(savedPath);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : "沉淀文档到仓库失败");
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="将托管文档显式沉淀写入当前仓库目录"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((prev) => !prev);
        }}
        data-testid={testId}
      >
        <FolderDown size={11} aria-hidden="true" />
        <span>{label}</span>
      </button>

      <AnchoredPopover
        open={open}
        onClose={() => {
          if (!submitting) setOpen(false);
        }}
        anchorRef={triggerRef}
        returnFocusRef={triggerRef}
        placement={placement}
        align={align}
        minWidth={288}
        maxWidth={344}
        className="wk-promote-popover"
        ariaLabel="沉淀文档至仓库"
        testId="promote-artifact-popover"
      >
        <div
          className="wk-promote-inner"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="wk-promote-head">
            <span className="wk-promote-title">沉淀至仓库</span>
            <button
              type="button"
              className="work-icon-btn"
              disabled={submitting}
              onClick={() => setOpen(false)}
              aria-label="关闭沉淀弹层"
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>

          {promotedPath ? (
            <div
              className="wk-promote-success"
              role="status"
              data-testid="promote-artifact-success"
            >
              <div className="wk-promote-success-row">
                <Check size={13} aria-hidden="true" />
                <span>已写入仓库文件</span>
              </div>
              <code className="wk-promote-path-preview mono">
                {promotedPath}
              </code>
              <div className="wk-promote-actions">
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-ghost"
                  onClick={() => setOpen(false)}
                >
                  关闭
                </button>
                {onOpenFile && (
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-primary"
                    onClick={() => {
                      onOpenFile({ rawPath: promotedPath });
                      setOpen(false);
                    }}
                    data-testid="promote-artifact-open-file"
                  >
                    <span>在文件面板打开</span>
                    <ArrowUpRight size={11} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              <label className="wk-promote-field">
                <span className="wk-promote-label">仓库相对路径</span>
                <input
                  ref={inputRef}
                  type="text"
                  className="work-text-input mono wk-promote-input"
                  value={targetPath}
                  disabled={submitting}
                  placeholder="docs/plans/feature-spec.md"
                  onChange={(e) => {
                    setTargetPath(e.target.value);
                    if (conflictPath) setConflictPath(null);
                    if (error) setError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void submitPromote(false);
                    }
                  }}
                  data-testid="promote-artifact-path-input"
                />
              </label>

              <div className="wk-promote-hint">
                仅复制到所选仓库路径，原始托管记录保持不变。
              </div>

              {conflictPath && (
                <div
                  className="wk-promote-conflict"
                  role="alert"
                  data-testid="promote-artifact-conflict"
                >
                  <div className="wk-promote-conflict-copy">
                    <AlertTriangle size={12} aria-hidden="true" />
                    <span>
                      目标文件 <code className="mono">{conflictPath}</code> 已存在，是否覆盖写入？
                    </span>
                  </div>
                  <div className="wk-promote-actions">
                    <button
                      type="button"
                      className="work-btn work-btn-xs work-btn-secondary"
                      disabled={submitting}
                      onClick={() => setConflictPath(null)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="work-btn work-btn-xs work-btn-danger-soft"
                      disabled={submitting}
                      onClick={() => void submitPromote(true)}
                      data-testid="promote-artifact-overwrite-btn"
                    >
                      {submitting ? "覆盖中…" : "确认覆盖"}
                    </button>
                  </div>
                </div>
              )}

              {error && (
                <div
                  className="work-inline-error"
                  role="alert"
                  data-testid="promote-artifact-error"
                >
                  {error}
                </div>
              )}

              {!conflictPath && (
                <div className="wk-promote-actions">
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-secondary"
                    disabled={submitting}
                    onClick={() => setOpen(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-primary"
                    disabled={submitting || !targetPath.trim()}
                    onClick={() => void submitPromote(false)}
                    data-testid="promote-artifact-submit"
                  >
                    {submitting ? "写入中…" : "写入仓库"}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </AnchoredPopover>
    </>
  );
}
