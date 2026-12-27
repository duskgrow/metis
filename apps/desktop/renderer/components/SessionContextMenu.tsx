import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Copy,
  CornerLeftUp,
  FolderPlus,
  GitFork,
  Pencil,
  RotateCcw,
  Square,
  Trash2,
} from "lucide-react";
import { isInternalMetisControlCwd } from "../bridge/path-utils";
import type { SessionRuntimeCapabilities } from "../bridge/session-runtime";
import type { SessionItem } from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";
import {
  getForkDisabledReason,
  resolveSessionCapabilities,
} from "./fork-rewind-utils";
import {
  getSubagentDisplayTitle,
  isSubagentSession,
} from "./sidebar-subagent-utils";

export interface ContextMenuState {
  session: SessionItem;
  x: number;
  y: number;
  hasCompletedTurn: boolean;
}

interface SessionContextMenuProps {
  menu: ContextMenuState;
  capabilities?: SessionRuntimeCapabilities;
  isAttachedSubagent?: boolean;
  onClose: () => void;
  onRename: (session: SessionItem) => void;
  onFork: (session: SessionItem) => void;
  onExportMarkdown?: (session: SessionItem) => void;
  onStopRun: (session: SessionItem) => void;
  onDelete?: (session: SessionItem) => void;
  /** @deprecated Prefer `onDelete`. Retained for Wave-2 caller compatibility. */
  onArchive?: (session: SessionItem) => void;
  onRestore?: (session: SessionItem) => void;
  onRegisterWorkspace?: (session: SessionItem) => void;
  onJumpToParent?: (parentSessionId: string) => void;
}

export function SessionContextMenu({
  menu,
  capabilities,
  isAttachedSubagent = false,
  onClose,
  onRename,
  onFork,
  onStopRun,
  onDelete,
  onArchive,
  onRestore,
  onRegisterWorkspace,
  onJumpToParent,
}: SessionContextMenuProps) {
  useRegisterOverlay(true);
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: menu.x, top: menu.y });

  const { session, hasCompletedTurn } = menu;
  const isSubagent = isSubagentSession(session);
  const canJumpToParent = Boolean(
    isSubagent && session.parentSessionId && onJumpToParent,
  );
  const displayTitle = isSubagent
    ? getSubagentDisplayTitle(session)
    : session.title;
  const isBusy =
    session.status === "running" ||
    session.status === "approval" ||
    session.status === "question";
  const caps = capabilities ?? resolveSessionCapabilities(session);
  const canFork =
    !isSubagent &&
    !session.archived &&
    hasCompletedTurn &&
    !isBusy &&
    caps.canFork &&
    !session.isDraft;
  const forkDisabledReason = getForkDisabledReason(
    session,
    caps,
    hasCompletedTurn,
  );

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const maxLeft = Math.max(pad, window.innerWidth - rect.width - pad);
    const maxTop = Math.max(pad, window.innerHeight - rect.height - pad);
    setPos({
      left: Math.min(Math.max(pad, menu.x), maxLeft),
      top: Math.min(Math.max(pad, menu.y), maxTop),
    });
  }, [menu.x, menu.y]);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node))
        onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  const run = (fn: () => void) => {
    onClose();
    fn();
  };
  const copyPath = () => {
    if (!navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(session.cwd).catch(() => {});
  };

  return (
    <div
      ref={menuRef}
      className="session-context-menu"
      role="menu"
      aria-label={`会话「${displayTitle}」操作菜单`}
      style={{ left: pos.left, top: pos.top }}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      {canJumpToParent && (
        <button
          type="button"
          role="menuitem"
          className="popover-item"
          onClick={() => run(() => onJumpToParent!(session.parentSessionId!))}
        >
          <span className="menu-item-label">
            <CornerLeftUp size={13} />
            <span>跳到父会话</span>
          </span>
        </button>
      )}

      {!session.archived && !isSubagent && (
        <button
          type="button"
          role="menuitem"
          className="popover-item"
          onClick={() => run(() => onRename(session))}
        >
          <span className="menu-item-label">
            <Pencil size={13} />
            <span>重命名</span>
          </span>
          <kbd className="kbd mono">F2</kbd>
        </button>
      )}

      {!session.archived && !isSubagent && (
        <span
          className="menu-item-tooltip-wrap"
          title={canFork ? undefined : forkDisabledReason}
        >
          <button
            type="button"
            role="menuitem"
            className="popover-item"
            disabled={!canFork}
            aria-disabled={!canFork}
            onClick={() => {
              if (canFork) run(() => onFork(session));
            }}
          >
            <span className="menu-item-label">
              <GitFork size={13} />
              <span>Fork 会话</span>
            </span>
            <kbd className="kbd mono">F</kbd>
          </button>
        </span>
      )}

      <button
        type="button"
        role="menuitem"
        className="popover-item"
        onClick={() => run(copyPath)}
      >
        <span className="menu-item-label">
          <Copy size={13} />
          <span>复制路径</span>
        </span>
      </button>

      {onRegisterWorkspace &&
        session.cwd &&
        !isInternalMetisControlCwd(session.cwd) && (
          <button
            type="button"
            role="menuitem"
            className="popover-item"
            data-testid="session-ctx-register-workspace"
            onClick={() => run(() => onRegisterWorkspace(session))}
          >
            <span className="menu-item-label">
              <FolderPlus size={13} />
              <span>将该目录注册为工作区</span>
            </span>
          </button>
        )}

      <div className="popover-sep" role="separator" />

      {isBusy && !session.archived && (
        <button
          type="button"
          role="menuitem"
          className="popover-item danger"
          onClick={() => run(() => onStopRun(session))}
        >
          <span className="menu-item-label">
            <Square size={12} />
            <span>停止运行</span>
          </span>
        </button>
      )}

      {session.archived && onRestore ? (
        <button
          type="button"
          role="menuitem"
          className="popover-item"
          onClick={() => run(() => onRestore(session))}
        >
          <span className="menu-item-label">
            <RotateCcw size={13} />
            <span>恢复会话</span>
          </span>
          <kbd className="kbd mono">E</kbd>
        </button>
      ) : !isAttachedSubagent && (onDelete || onArchive) ? (
        <button
          type="button"
          role="menuitem"
          className="popover-item danger"
          data-testid="session-ctx-delete"
          onClick={() => run(() => (onDelete ?? onArchive)?.(session))}
        >
          <span className="menu-item-label">
            <Trash2 size={13} />
            <span>删除对话</span>
          </span>
          <kbd className="kbd mono">E</kbd>
        </button>
      ) : null}
    </div>
  );
}
