import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  GitBranch,
  GitBranchPlus,
  GitFork,
  Loader2,
  Search,
  X,
} from "lucide-react";
import { validateWorktreeBranchName } from "../bridge/electron-actions";
import { sameWorkspacePath } from "../bridge/path-utils";
import type {
  BranchDriftInfo,
  SessionItem,
  WorkspaceGitBranchInfo,
  WorkspaceGitStatus,
  WorkspaceGitWorktreeEntry,
  WorkspaceGitWorktreesResult,
} from "../bridge/types";
import { useKeyboard } from "../keyboard/context";
import {
  compactBranchValidationReason,
  useAnchoredPopoverPosition,
  usePortalDismiss,
} from "./WorktreePickerPopover";

export interface BranchPickerPopoverProps {
  readonly session: SessionItem;
  readonly gitStatus?: WorkspaceGitStatus;
  readonly worktreesResult?: WorkspaceGitWorktreesResult;
  readonly isDraft: boolean;
  readonly hostOffline: boolean;
  readonly isBusy: boolean;
  readonly isArchived: boolean;
  readonly branchDrift: BranchDriftInfo | null;
  readonly placement?: "down" | "up";
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly onClose: () => void;
  readonly onCheckoutBranch: (opts: {
    branch: string;
    create?: boolean;
    baseRef?: string;
  }) => Promise<{ ok: boolean; error?: string; code?: string }>;
  readonly onReuseWorktreeForBranch: (wt: WorkspaceGitWorktreeEntry) => void;
  readonly onSelectDraftBaseBranch: (branch: string) => void;
  readonly onSelectDraftNewBranch: (branch: string) => void;
  readonly onAcceptBranchDrift?: () => void;
  readonly onRefreshGit: () => Promise<WorkspaceGitStatus | null> | void;
}

interface BranchActionItem {
  readonly id: string;
  readonly disabled?: boolean;
  readonly onSelect: (useDefaultBase?: boolean) => void;
}

function formatCheckoutErrorMessage(res: {
  error?: string;
  code?: string;
}): string {
  switch (res.code) {
    case "DIRTY_WORKING_TREE":
      return "工作区有未提交改动，请先提交或暂存后再切分支。";
    case "BRANCH_USED_BY_WORKTREE":
      return "该分支已在其他 Worktree 检出，无法重复切出。";
    case "SESSION_BUSY":
      return "会话运行中，暂不可切换分支。";
    case "BRANCH_EXISTS":
      return "同名分支已存在。";
    case "BRANCH_NOT_FOUND":
      return "未找到目标分支，请刷新后重试。";
    case "INVALID_BRANCH_NAME":
      return "分支名不符合 Git 规范。";
    case "UNSUPPORTED_METHOD":
      return "当前宿主暂不支持切换分支。";
    default:
      return res.error?.trim() || "切换分支失败，请稍后重试。";
  }
}

export function BranchPickerPopover({
  session,
  gitStatus,
  worktreesResult,
  isDraft,
  hostOffline,
  isBusy,
  isArchived,
  branchDrift,
  placement = "down",
  anchorRef,
  onClose,
  onCheckoutBranch,
  onReuseWorktreeForBranch,
  onSelectDraftBaseBranch,
  onSelectDraftNewBranch,
  onAcceptBranchDrift,
  onRefreshGit,
}: BranchPickerPopoverProps) {
  const baseId = useId();
  const { isMac } = useKeyboard();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [checkoutBusyBranch, setCheckoutBusyBranch] = useState<string | null>(
    null,
  );
  const [checkoutError, setCheckoutError] = useState<string | null>(null);

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const navByKeyRef = useRef(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const refreshGitRef = useRef(onRefreshGit);
  refreshGitRef.current = onRefreshGit;

  const pos = useAnchoredPopoverPosition(anchorRef, placement);
  usePortalDismiss(popoverRef, anchorRef, onClose);

  useLayoutEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (!hostOffline) {
      setRefreshing(true);
      void Promise.resolve(refreshGitRef.current()).finally(() => {
        if (mountedRef.current) setRefreshing(false);
      });
    }
    return () => {
      mountedRef.current = false;
    };
  }, [hostOffline]);

  const draftMode = session.draftGit?.mode ?? "local";
  const isDraftNewWorktree = isDraft && draftMode === "worktree";

  const effectiveCwd = useMemo(() => {
    if (
      isDraft &&
      draftMode === "existing-worktree" &&
      session.draftGit?.worktreePath
    ) {
      return session.draftGit.worktreePath;
    }
    return session.cwd?.trim() ?? "";
  }, [isDraft, draftMode, session.draftGit?.worktreePath, session.cwd]);

  const currentBranch = useMemo(() => {
    if (isDraft && draftMode === "existing-worktree") {
      if (gitStatus?.detached) return "";
      const wtPath = session.draftGit?.worktreePath;
      const statusMatchesWt =
        Boolean(gitStatus) &&
        (!wtPath || sameWorkspacePath(gitStatus?.cwd, wtPath));
      const fromStatus = statusMatchesWt ? gitStatus?.branch?.trim() || "" : "";
      return fromStatus || session.draftGit?.worktreeBranch?.trim() || "";
    }
    if (gitStatus) {
      return gitStatus.detached ? "" : gitStatus.branch.trim();
    }
    return session.branch?.trim() ?? "";
  }, [
    isDraft,
    draftMode,
    gitStatus,
    session.draftGit?.worktreePath,
    session.draftGit?.worktreeBranch,
    session.branch,
  ]);

  const selectedDraftBase = useMemo(() => {
    return (
      session.draftGit?.baseBranch?.trim() ||
      currentBranch ||
      worktreesResult?.worktrees.find((w) => w.isMain)?.branch ||
      "main"
    );
  }, [session.draftGit?.baseBranch, currentBranch, worktreesResult]);

  const localBranches = useMemo<readonly WorkspaceGitBranchInfo[]>(() => {
    const raw = gitStatus?.branches ?? [];
    const seen = new Set<string>();
    const list: WorkspaceGitBranchInfo[] = [];
    for (const item of raw) {
      if (item.isRemote) continue;
      const name = item.name.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      list.push(item);
    }
    if (list.length === 0 && currentBranch) {
      list.push({
        name: currentBranch,
        current: true,
        headSha: gitStatus?.headSha,
      });
    }
    list.sort((a, b) => {
      const aCur =
        !gitStatus?.detached && Boolean(currentBranch) && a.name === currentBranch;
      const bCur =
        !gitStatus?.detached && Boolean(currentBranch) && b.name === currentBranch;
      return Number(bCur) - Number(aCur);
    });
    return list;
  }, [gitStatus?.branches, gitStatus?.detached, gitStatus?.headSha, currentBranch]);

  const defaultBranch = useMemo(() => {
    const mainWtBranch = worktreesResult?.worktrees
      .find((w) => w.isMain)
      ?.branch?.trim();
    if (mainWtBranch) return mainWtBranch;
    const common = localBranches.find(
      (b) => b.name === "main" || b.name === "master",
    );
    return common?.name ?? currentBranch ?? localBranches[0]?.name ?? "main";
  }, [worktreesResult, localBranches, currentBranch]);

  const occupiedWorktreeByBranch = useMemo(() => {
    const map = new Map<string, WorkspaceGitWorktreeEntry>();
    for (const wt of worktreesResult?.worktrees ?? []) {
      if (wt.isMain || !wt.pathExists || !wt.branch) continue;
      if (effectiveCwd && sameWorkspacePath(wt.path, effectiveCwd)) continue;
      map.set(wt.branch, wt);
    }
    return map;
  }, [worktreesResult, effectiveCwd]);

  const trimmedQuery = query.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();

  const filteredBranches = useMemo(() => {
    if (!normalizedQuery) return localBranches;
    return localBranches.filter((b) =>
      b.name.toLowerCase().includes(normalizedQuery),
    );
  }, [localBranches, normalizedQuery]);

  const createCandidateName = useMemo(
    () => trimmedQuery.replace(/\s+/g, "-"),
    [trimmedQuery],
  );

  const hasExactLocalBranch = useMemo(
    () =>
      Boolean(
        createCandidateName &&
          localBranches.some((b) => b.name === createCandidateName),
      ),
    [localBranches, createCandidateName],
  );

  const writeDisabledShort = isArchived
    ? "已归档"
    : hostOffline
      ? "离线"
      : isBusy
        ? "运行中"
        : null;

  const readOnlyBanner = isArchived
    ? "已归档会话，暂不可切换分支"
    : hostOffline
      ? "节点离线，暂不可切换分支"
      : isBusy
        ? "运行中，空闲后可切换分支"
        : isDraftNewWorktree
          ? `选择新 Worktree 基准分支（当前：${selectedDraftBase}）`
          : null;

  const checkoutBusy = checkoutBusyBranch !== null;

  const runCheckout = useCallback(
    async (opts: { branch: string; create?: boolean; baseRef?: string }) => {
      if (checkoutBusy || writeDisabledShort) return;
      const clean = opts.branch.trim();
      if (!clean) return;
      setCheckoutError(null);
      setCheckoutBusyBranch(clean);
      try {
        const res = await onCheckoutBranch({
          branch: clean,
          ...(opts.create ? { create: true } : {}),
          ...(opts.baseRef
            ? { baseRef: opts.baseRef }
            : opts.create && gitStatus?.detached && gitStatus.headSha
              ? { baseRef: gitStatus.headSha }
              : {}),
        });
        if (!mountedRef.current) return;
        if (!res.ok) {
          setCheckoutError(formatCheckoutErrorMessage(res));
          return;
        }
        onClose();
      } catch (err) {
        if (!mountedRef.current) return;
        const msg = err instanceof Error ? err.message.trim() : "";
        setCheckoutError(msg || "切换分支失败，请稍后重试。");
      } finally {
        if (mountedRef.current) setCheckoutBusyBranch(null);
      }
    },
    [
      checkoutBusy,
      writeDisabledShort,
      onCheckoutBranch,
      gitStatus?.detached,
      gitStatus?.headSha,
      onClose,
    ],
  );

  const showInlineCreate = Boolean(createCandidateName && !hasExactLocalBranch);
  const inlineCreateError = useMemo(
    () =>
      showInlineCreate
        ? compactBranchValidationReason(createCandidateName)
        : "",
    [showInlineCreate, createCandidateName],
  );

  const actionItems = useMemo<readonly BranchActionItem[]>(() => {
    const items: BranchActionItem[] = [];
    for (let i = 0; i < filteredBranches.length; i += 1) {
      const b = filteredBranches[i]!;
      const occupiedWt = !isDraftNewWorktree
        ? occupiedWorktreeByBranch.get(b.name)
        : undefined;
      const isCur = isDraftNewWorktree
        ? b.name === selectedDraftBase
        : !gitStatus?.detached &&
          Boolean(currentBranch) &&
          b.name === currentBranch;

      if (isDraftNewWorktree) {
        items.push({
          id: `${baseId}-b-${i}`,
          disabled: hostOffline,
          onSelect: () => {
            onSelectDraftBaseBranch(b.name);
            onClose();
          },
        });
      } else if (occupiedWt) {
        items.push({
          id: `${baseId}-b-${i}`,
          disabled: hostOffline || checkoutBusy,
          onSelect: () => {
            onReuseWorktreeForBranch(occupiedWt);
            onClose();
          },
        });
      } else {
        items.push({
          id: `${baseId}-b-${i}`,
          disabled: Boolean(writeDisabledShort) || checkoutBusy,
          onSelect: () => {
            if (isCur) {
              onClose();
              return;
            }
            void runCheckout({ branch: b.name });
          },
        });
      }
    }

    if (showInlineCreate && !inlineCreateError) {
      if (isDraftNewWorktree) {
        items.push({
          id: `${baseId}-create`,
          disabled: hostOffline,
          onSelect: () => {
            if (!validateWorktreeBranchName(createCandidateName)) {
              onSelectDraftNewBranch(createCandidateName);
              onClose();
            }
          },
        });
      } else {
        items.push({
          id: `${baseId}-create`,
          disabled: Boolean(writeDisabledShort) || checkoutBusy,
          onSelect: (useDefaultBase = false) => {
            void runCheckout({
              branch: createCandidateName,
              create: true,
              ...(useDefaultBase && defaultBranch
                ? { baseRef: defaultBranch }
                : {}),
            });
          },
        });
      }
    }
    return items;
  }, [
    baseId,
    filteredBranches,
    isDraftNewWorktree,
    occupiedWorktreeByBranch,
    selectedDraftBase,
    gitStatus?.detached,
    currentBranch,
    hostOffline,
    checkoutBusy,
    writeDisabledShort,
    onSelectDraftBaseBranch,
    onReuseWorktreeForBranch,
    onSelectDraftNewBranch,
    onClose,
    runCheckout,
    showInlineCreate,
    inlineCreateError,
    createCandidateName,
    defaultBranch,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  const clampedActiveIndex = useMemo(() => {
    if (actionItems.length === 0) return -1;
    if (
      activeIndex >= 0 &&
      activeIndex < actionItems.length &&
      !actionItems[activeIndex]?.disabled
    ) {
      return activeIndex;
    }
    return actionItems.findIndex((i) => !i.disabled);
  }, [actionItems, activeIndex]);

  const moveHighlight = useCallback(
    (delta: 1 | -1) => {
      if (actionItems.length === 0) return;
      const start = clampedActiveIndex < 0 ? 0 : clampedActiveIndex;
      for (let step = 1; step <= actionItems.length; step += 1) {
        const next =
          (start + delta * step + actionItems.length) % actionItems.length;
        if (!actionItems[next]?.disabled) {
          navByKeyRef.current = true;
          setActiveIndex(next);
          return;
        }
      }
    },
    [actionItems, clampedActiveIndex],
  );

  useEffect(() => {
    if (!navByKeyRef.current) return;
    navByKeyRef.current = false;
    const activeEl = popoverRef.current?.querySelector<HTMLElement>(
      '.gp-list [data-gp-active="true"]',
    );
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [clampedActiveIndex]);

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (
      e.key === "ArrowDown" ||
      (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "n")
    ) {
      e.preventDefault();
      moveHighlight(1);
      return;
    }
    if (
      e.key === "ArrowUp" ||
      (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "p")
    ) {
      e.preventDefault();
      moveHighlight(-1);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const hit = actionItems[clampedActiveIndex];
      if (hit && !hit.disabled) {
        const useDefaultBase = isMac ? e.metaKey : e.ctrlKey;
        hit.onSelect(useDefaultBase);
      }
    }
  };

  const idIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    actionItems.forEach((item, idx) => map.set(item.id, idx));
    return map;
  }, [actionItems]);

  const activeItemId = actionItems[clampedActiveIndex]?.id;
  const modKeyGlyph = isMac ? "⌘↵" : "Ctrl↵";
  const placementClass =
    pos.resolvedPlacement === "up" ? "gp-popover--up" : "gp-popover--down";
  const popoverStyle = {
    left: pos.left,
    width: pos.width,
    maxHeight: pos.maxHeight,
    ...(pos.top !== undefined ? { top: pos.top } : {}),
    ...(pos.bottom !== undefined ? { bottom: pos.bottom } : {}),
  };

  const popoverNode = (
    <div
      ref={popoverRef}
      className={`gp-popover ${placementClass}`}
      style={popoverStyle}
      role="dialog"
      aria-label="切换或创建 Git 分支"
      data-testid="branch-picker-popover"
      data-placement={pos.resolvedPlacement}
    >
      {branchDrift && (
        <div
          className="gp-drift-banner"
          role="status"
          data-testid="thread-ws-drift-banner"
        >
          <div className="gp-drift-head">
            <AlertTriangle
              size={12}
              className="gp-drift-icon"
              aria-hidden="true"
            />
            <span className="gp-drift-copy mono">
              {branchDrift.from} → {branchDrift.to}
            </span>
          </div>
          {!isBusy && !hostOffline && (
            <div className="gp-drift-actions">
              <button
                type="button"
                className="gp-drift-btn is-primary"
                disabled={checkoutBusy}
                onClick={() => void runCheckout({ branch: branchDrift.from })}
                title={`切回 ${branchDrift.from}`}
                data-testid="thread-ws-drift-revert"
              >
                <span className="gp-drift-btn-text">
                  切回 <span className="mono">{branchDrift.from}</span>
                </span>
              </button>
              {onAcceptBranchDrift && (
                <button
                  type="button"
                  className="gp-drift-btn"
                  disabled={checkoutBusy}
                  onClick={() => {
                    setCheckoutError(null);
                    onAcceptBranchDrift();
                  }}
                  title={`以 ${branchDrift.to} 为基线`}
                  data-testid="thread-ws-drift-ack"
                >
                  <span className="gp-drift-btn-text">
                    以 <span className="mono">{branchDrift.to}</span> 为基线
                  </span>
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {readOnlyBanner && (
        <div className="gp-status-strip">
          <span className="gp-status-strip-text">{readOnlyBanner}</span>
        </div>
      )}

      <div className="gp-search-bar">
        <Search size={13} className="gp-search-icon" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          autoFocus
          className="gp-search-input"
          value={query}
          disabled={checkoutBusy}
          onChange={(e) => {
            setQuery(e.target.value);
            if (checkoutError) setCheckoutError(null);
          }}
          onKeyDown={handleKeyDown}
          placeholder="搜索或输入名称新建分支…"
          aria-label="搜索或输入名称新建分支"
          aria-activedescendant={activeItemId}
          spellCheck={false}
          autoComplete="off"
          data-testid="branch-picker-search"
        />
        {(refreshing && localBranches.length === 0) || checkoutBusy ? (
          <Loader2
            size={12}
            className="spin-icon gp-search-icon"
            aria-hidden="true"
          />
        ) : query ? (
          <button
            type="button"
            className="gp-search-clear"
            onClick={() => {
              setQuery("");
              inputRef.current?.focus();
            }}
            aria-label="清除搜索"
            title="清除搜索"
          >
            <X size={12} />
          </button>
        ) : null}
      </div>

      {checkoutError && (
        <div
          className="gp-error"
          role="alert"
          data-testid="thread-ws-checkout-error"
        >
          <AlertCircle size={12} className="gp-error-icon" aria-hidden="true" />
          <span className="gp-error-text">{checkoutError}</span>
        </div>
      )}

      <div className="gp-list" role="listbox" aria-label="本地分支列表">
        {filteredBranches.map((b, i) => {
          const rowId = `${baseId}-b-${i}`;
          const idx = idIndexMap.get(rowId) ?? -1;
          const highlighted = idx === clampedActiveIndex;
          const occupiedWt = !isDraftNewWorktree
            ? occupiedWorktreeByBranch.get(b.name)
            : undefined;
          const isRepoCurrent =
            !gitStatus?.detached &&
            Boolean(currentBranch) &&
            b.name === currentBranch;
          const isCur = isDraftNewWorktree
            ? b.name === selectedDraftBase
            : isRepoCurrent;
          const isCheckingOutThis = checkoutBusyBranch === b.name;
          const item = idx >= 0 ? actionItems[idx] : undefined;

          return (
            <button
              key={b.name}
              id={rowId}
              type="button"
              role="option"
              aria-selected={isCur}
              data-gp-active={highlighted ? "true" : undefined}
              disabled={item?.disabled}
              className={`gp-row ${isCur ? "is-selected" : ""} ${highlighted ? "is-highlighted" : ""}`}
              onMouseEnter={() => {
                if (idx >= 0 && !item?.disabled) setActiveIndex(idx);
              }}
              onClick={() => item?.onSelect()}
              title={
                occupiedWt
                  ? `已在 Worktree 检出：${occupiedWt.path}`
                  : b.name
              }
              data-testid="gp-branch-row"
            >
              <span className="gp-row-icon">
                {isCheckingOutThis ? (
                  <Loader2 size={12} className="spin-icon" />
                ) : (
                  <GitBranch size={12} />
                )}
              </span>
              <span className="gp-row-main">
                <span className="gp-row-title mono">{b.name}</span>
              </span>
              <span className="gp-row-meta">
                {occupiedWt && (
                  <span
                    className="gp-tag gp-tag--accent"
                    title={
                      isDraft
                        ? `复用 Worktree：${occupiedWt.path}`
                        : `在 Worktree 中新建会话：${occupiedWt.path}`
                    }
                  >
                    <GitFork size={10} />
                    <span>wt</span>
                  </span>
                )}
                {isDraftNewWorktree && isRepoCurrent && !isCur && (
                  <span className="gp-tag">当前</span>
                )}
                {isCur && <Check size={13} className="gp-check" />}
              </span>
            </button>
          );
        })}

        {showInlineCreate && (
          <>
            {filteredBranches.length > 0 && <div className="gp-divider" />}
            {inlineCreateError ? (
              <button type="button" className="gp-row" disabled>
                <span className="gp-row-icon">
                  <AlertCircle size={12} />
                </span>
                <span className="gp-row-main">
                  <span className="gp-row-title">{inlineCreateError}</span>
                </span>
              </button>
            ) : (
              (() => {
                const rowId = `${baseId}-create`;
                const idx = idIndexMap.get(rowId) ?? -1;
                const highlighted = idx === clampedActiveIndex;
                const item = idx >= 0 ? actionItems[idx] : undefined;
                const isCreatingThis =
                  checkoutBusyBranch === createCandidateName;
                const createLabel = isDraftNewWorktree
                  ? `设为新分支 "${createCandidateName}"`
                  : `创建 "${createCandidateName}"`;
                const dualBaseHint = `↵ 基于当前 · ${modKeyGlyph} 基于 ${defaultBranch}`;

                return (
                  <button
                    id={rowId}
                    type="button"
                    role="option"
                    aria-selected={false}
                    data-gp-active={highlighted ? "true" : undefined}
                    disabled={item?.disabled}
                    className={`gp-row is-accent ${highlighted ? "is-highlighted" : ""}`}
                    onMouseEnter={() => {
                      if (idx >= 0 && !item?.disabled) setActiveIndex(idx);
                    }}
                    onClick={() => item?.onSelect(false)}
                    title={
                      isDraftNewWorktree || writeDisabledShort
                        ? createLabel
                        : `${createLabel}（${dualBaseHint}）`
                    }
                    data-testid="thread-ws-branch-create-btn"
                  >
                    <span className="gp-row-icon">
                      {isCreatingThis ? (
                        <Loader2 size={12} className="spin-icon" />
                      ) : (
                        <GitBranchPlus size={13} />
                      )}
                    </span>
                    <span className="gp-row-main gp-row-main--stack">
                      <span className="gp-row-title">{createLabel}</span>
                      {!isDraftNewWorktree && !writeDisabledShort && (
                        <span className="gp-row-sub mono">{dualBaseHint}</span>
                      )}
                    </span>
                    <span className="gp-row-meta">
                      {writeDisabledShort ? (
                        <span>{writeDisabledShort}</span>
                      ) : (
                        <span className="gp-kbd-hint mono">↵</span>
                      )}
                    </span>
                  </button>
                );
              })()
            )}
          </>
        )}

        {filteredBranches.length === 0 && !showInlineCreate && (
          <div className="gp-empty">
            {refreshing ? "正在加载分支…" : "暂无本地分支，输入名称即可创建"}
          </div>
        )}
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(popoverNode, document.body)
    : popoverNode;
}
