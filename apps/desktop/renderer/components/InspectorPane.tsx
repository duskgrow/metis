import {
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { FileDiff, FolderTree, Maximize2, Minimize2, X } from "lucide-react";
import type { ComposerAttachment, InlineDiffComment } from "../bridge/types";
import { DiffView } from "./DiffView";
import { FilesView, type FocusedFileTarget } from "./FilesView";

export type { FocusedFileTarget };
export type InspectorTab = "diff" | "files";

export interface FocusedDiffTarget {
  path: string;
  line?: number;
  turnSeq?: number | null;
  nonce: number;
}

export interface AvailableTurn {
  seq: number;
  turn: number;
}

interface InspectorPaneProps {
  visible?: boolean;
  nodeId: string;
  workspaceId: string;
  sessionId?: string;
  cwd?: string;
  isDraftSession?: boolean;
  borrowedSessionId?: string;
  hostName: string;
  activeTab: InspectorTab;
  onChangeTab: (tab: InspectorTab) => void;
  focusedFilePath?: string | null;
  focusedDiffTarget?: FocusedDiffTarget | null;
  focusedFileTarget?: FocusedFileTarget | null;
  availableTurns?: AvailableTurn[];
  inlineComments: InlineDiffComment[];
  onAddComment: (comment: Omit<InlineDiffComment, "id">) => void;
  onRemoveComment: (id: string) => void;
  onSendComments: () => void;
  fullWidth: boolean;
  onToggleFullWidth: () => void;
  onAddAttachment?: (item: ComposerAttachment) => void;
  onClose: () => void;
}

const MIN_WIDTH = 320;
const MAX_WIDTH = 680;

export function InspectorPane({
  visible = true,
  nodeId,
  workspaceId,
  sessionId,
  cwd,
  isDraftSession = false,
  borrowedSessionId,
  hostName,
  activeTab,
  onChangeTab,
  focusedFilePath,
  focusedDiffTarget,
  focusedFileTarget,
  availableTurns,
  inlineComments,
  onAddComment,
  onRemoveComment,
  onSendComments,
  fullWidth,
  onToggleFullWidth,
  onAddAttachment,
  onClose,
}: InspectorPaneProps) {
  const [width, setWidth] = useState(440);
  const [dragging, setDragging] = useState(false);
  const [diffMounted, setDiffMounted] = useState(activeTab === "diff");
  const [filesMounted, setFilesMounted] = useState(activeTab === "files");
  const dragStartRef = useRef<{ x: number; width: number } | null>(null);

  useEffect(() => {
    if (activeTab === "diff") setDiffMounted(true);
    else if (activeTab === "files") setFilesMounted(true);
  }, [activeTab]);

  useEffect(() => {
    if (!visible) {
      setDragging(false);
      dragStartRef.current = null;
    }
  }, [visible]);

  useEffect(() => {
    if (!dragging || !visible) return;
    const onMove = (e: MouseEvent) => {
      const start = dragStartRef.current;
      if (start)
        setWidth(
          Math.min(
            MAX_WIDTH,
            Math.max(MIN_WIDTH, start.width + (start.x - e.clientX)),
          ),
        );
    };
    const onUp = () => {
      setDragging(false);
      dragStartRef.current = null;
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [dragging, visible]);

  const startResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!visible) return;
    e.preventDefault();
    dragStartRef.current = { x: e.clientX, width };
    setDragging(true);
  };

  const effectiveFullWidth = fullWidth && visible;
  const isWide = fullWidth || width >= 540;
  const asideStyle = !visible
    ? { display: "none" }
    : effectiveFullWidth
      ? undefined
      : { width };

  return (
    <>
      {visible && !effectiveFullWidth && (
        <div
          className={`inspector-resizer ${dragging ? "dragging" : ""}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整右侧审阅面板宽度"
          onMouseDown={startResize}
        />
      )}

      <aside
        className={`inspector-pane ${effectiveFullWidth ? "full-width" : ""}`}
        style={asideStyle}
        aria-hidden={!visible || undefined}
        data-testid="inspector-pane"
        aria-label="右侧 Diff 与文件审阅面板"
      >
        <header className="inspector-header">
          <div
            className="inspector-tabs"
            role="tablist"
            aria-label="审阅面板视图"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "diff"}
              className={`inspector-tab ${activeTab === "diff" ? "active" : ""}`}
              onClick={() => onChangeTab("diff")}
            >
              <FileDiff size={13} />
              <span>Diff</span>
              {inlineComments.length > 0 && (
                <span className="inspector-badge tnum">
                  {inlineComments.length}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "files"}
              className={`inspector-tab ${activeTab === "files" ? "active" : ""}`}
              onClick={() => onChangeTab("files")}
            >
              <FolderTree size={13} />
              <span>Files</span>
            </button>
          </div>

          <div className="inspector-actions">
            <span
              className="inspector-host-tag mono"
              title={`${hostName} / ${workspaceId}`}
            >
              {hostName}/{workspaceId}
            </span>
            <button
              type="button"
              className={`inspector-fullwidth-btn ${fullWidth ? "active" : ""}`}
              onClick={onToggleFullWidth}
              aria-label={fullWidth ? "退出全宽审阅" : "进入全宽审阅"}
              title={fullWidth ? "恢复分栏视图" : "展开为全宽代码审阅视图"}
              data-testid="inspector-fullwidth-toggle"
            >
              {fullWidth ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              <span>{fullWidth ? "退出全宽" : "全宽审阅"}</span>
            </button>
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              onClick={onClose}
              aria-label="关闭审阅面板"
              title="关闭审阅面板"
            >
              <X size={14} />
            </button>
          </div>
        </header>

        <div className="inspector-body">
          {(diffMounted || activeTab === "diff") && (
            <div
              style={{
                display: activeTab === "diff" ? "flex" : "none",
                flex: 1,
                minHeight: 0,
                flexDirection: "column",
              }}
            >
              <DiffView
                nodeId={nodeId}
                workspaceId={workspaceId}
                sessionId={sessionId}
                cwd={cwd}
                isDraftSession={isDraftSession}
                wide={isWide}
                focusedFilePath={
                  focusedDiffTarget?.path ?? focusedFilePath ?? null
                }
                focusedLine={focusedDiffTarget?.line}
                focusedNonce={focusedDiffTarget?.nonce}
                focusedTurnSeq={focusedDiffTarget?.turnSeq}
                availableTurns={availableTurns}
                comments={inlineComments}
                onAddComment={onAddComment}
                onRemoveComment={onRemoveComment}
                onSendComments={onSendComments}
                onAddAttachment={onAddAttachment}
              />
            </div>
          )}
          {(filesMounted || activeTab === "files") && (
            <div
              style={{
                display: activeTab === "files" ? "flex" : "none",
                flex: 1,
                minHeight: 0,
                flexDirection: "column",
              }}
            >
              <FilesView
                nodeId={nodeId}
                workspaceId={workspaceId}
                sessionId={sessionId}
                isDraftSession={isDraftSession}
                borrowedSessionId={borrowedSessionId}
                wide={isWide}
                active={visible && activeTab === "files"}
                focusedFileTarget={focusedFileTarget}
                onAddAttachment={onAddAttachment}
              />
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
