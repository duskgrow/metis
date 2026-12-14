import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  Check,
  GitBranch,
  GitFork,
  Loader2,
  Search,
  X,
} from "lucide-react";
import { validateWorktreeBranchName } from "../bridge/electron-actions";
import { pathBaseName } from "../bridge/path-utils";
import type {
  RendererBridge,
  WorkspaceGitBranchInfo,
  WorkspaceGitStatus,
  WorkspaceGitWorktreeEntry,
  WorkspaceGitWorktreesResult,
} from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";
import "../styles/settings.css";

export interface WorktreeCreateModalProps {
  readonly open: boolean;
  readonly hostId: string;
  readonly hostName: string;
  readonly isLocalHost: boolean;
  readonly repoName: string;
  readonly repoCwd: string;
  readonly gitStatus?: WorkspaceGitStatus;
  readonly worktreesResult?: WorkspaceGitWorktreesResult;
  readonly bridge: RendererBridge;
  readonly defaultOpenSession?: boolean;
  readonly onClose: () => void;
  readonly onCreated?: (result: {
    readonly worktreePath: string;
    readonly branch: string;
    readonly repoRoot: string;
    readonly openSession: boolean;
  }) => void;
}

type CreateMode = "new" | "existing";

function sanitizeSlugSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[/\\]+/g, "-")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || fallback;
}

function formatCreateError(code?: string, rawError?: string): string {
  const trimmed = rawError?.trim();
  if (trimmed) return trimmed;
  switch (code) {
    case "BRANCH_IN_USE":
      return "该分支已在主仓或其他 Worktree 中检出，无法重复检出。";
    case "BRANCH_EXISTS":
      return "同名本地分支已存在，请换一个名称或切换至「检出已有分支」。";
    case "BRANCH_NOT_FOUND":
      return "未找到目标本地分支，请刷新分支列表后重试。";
    case "INVALID_BRANCH_NAME":
      return "Git 分支名格式无效，请检查后重试。";
    case "NODE_OFFLINE":
      return "当前主机离线，请重连后再创建 Worktree。";
    default:
      return "创建 Worktree 失败，请稍后重试。";
  }
}

function isDefaultBranchName(name: string): boolean {
  return name === "main" || name === "master";
}

export function WorktreeCreateModal({
  open,
  hostId,
  hostName,
  isLocalHost,
  repoName,
  repoCwd,
  gitStatus,
  worktreesResult,
  bridge,
  defaultOpenSession = false,
  onClose,
  onCreated,
}: WorktreeCreateModalProps) {
  useRegisterOverlay(open);

  const [mode, setMode] = useState<CreateMode>("new");
  const [branchName, setBranchName] = useState("");
  const [baseSearch, setBaseSearch] = useState("");
  const [selectedBaseBranch, setSelectedBaseBranch] = useState("");
  const [existingSearch, setExistingSearch] = useState("");
  const [selectedExistingBranch, setSelectedExistingBranch] = useState("");
  const [openSession, setOpenSession] = useState(defaultOpenSession);
  const [fetchedGit, setFetchedGit] = useState<WorkspaceGitStatus | null>(null);
  const [fetchedWorktrees, setFetchedWorktrees] =
    useState<WorkspaceGitWorktreesResult | null>(null);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const fetchSeqRef = useRef(0);
  const branchInputRef = useRef<HTMLInputElement | null>(null);
  const existingSearchRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset form state and refresh branches + worktrees whenever the modal opens or target repo changes
  useEffect(() => {
    if (!open) return;

    setMode("new");
    setBranchName("");
    setBaseSearch("");
    setSelectedBaseBranch("");
    setExistingSearch("");
    setSelectedExistingBranch("");
    setOpenSession(defaultOpenSession);
    setFetchedGit(null);
    setFetchedWorktrees(null);
    setSubmitting(false);
    setErrorMsg(null);

    const seq = ++fetchSeqRef.current;
    const trimmedCwd = repoCwd.trim();
    if (!hostId || !trimmedCwd) return;

    setLoadingBranches(true);
    let cancelled = false;
    void Promise.allSettled([
      bridge.refreshWorkspaceGit(hostId, trimmedCwd, {
        mode: "full",
        includeBranches: true,
      }),
      bridge.listWorkspaceWorktrees(hostId, trimmedCwd, {
        includeStatus: false,
      }),
    ]).then(([gitRes, wtRes]) => {
      if (cancelled || !mountedRef.current || seq !== fetchSeqRef.current) {
        return;
      }
      if (gitRes.status === "fulfilled" && gitRes.value) {
        setFetchedGit(gitRes.value);
      }
      if (wtRes.status === "fulfilled" && wtRes.value) {
        setFetchedWorktrees(wtRes.value);
      }
      setLoadingBranches(false);
    });

    return () => {
      cancelled = true;
    };
  }, [open, hostId, repoCwd, bridge, defaultOpenSession]);

  // Focus appropriate input on open or mode switch
  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      if (mode === "new") {
        branchInputRef.current?.focus();
      } else {
        existingSearchRef.current?.focus();
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, mode]);

  // IME-safe Escape handler
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!submitting) onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose, submitting]);

  const effectiveGit = useMemo<WorkspaceGitStatus | undefined>(() => {
    if (fetchedGit && gitStatus) {
      const fetchedHasBranches = (fetchedGit.branches?.length ?? 0) > 0;
      const propHasBranches = (gitStatus.branches?.length ?? 0) > 0;
      if (fetchedHasBranches && !propHasBranches) return fetchedGit;
      if (propHasBranches && !fetchedHasBranches) return gitStatus;
      return fetchedGit.refreshedAt >= gitStatus.refreshedAt
        ? fetchedGit
        : gitStatus;
    }
    return fetchedGit ?? gitStatus;
  }, [fetchedGit, gitStatus]);

  const effectiveWorktrees = useMemo<
    WorkspaceGitWorktreesResult | undefined
  >(() => {
    if (fetchedWorktrees && worktreesResult) {
      return fetchedWorktrees.refreshedAt >= worktreesResult.refreshedAt
        ? fetchedWorktrees
        : worktreesResult;
    }
    return fetchedWorktrees ?? worktreesResult;
  }, [fetchedWorktrees, worktreesResult]);

  const localBranches = useMemo<readonly WorkspaceGitBranchInfo[]>(() => {
    const raw = (effectiveGit?.branches ?? []).filter(
      (b) => !b.isRemote && Boolean(b.name.trim()),
    );
    const seen = new Set<string>();
    const deduped: WorkspaceGitBranchInfo[] = [];
    for (const b of raw) {
      const name = b.name.trim();
      if (seen.has(name)) continue;
      seen.add(name);
      deduped.push({ ...b, name });
    }
    const currentBranch = effectiveGit?.detached
      ? ""
      : (effectiveGit?.branch?.trim() ?? "");
    if (currentBranch && !seen.has(currentBranch)) {
      deduped.unshift({
        name: currentBranch,
        current: true,
        ...(effectiveGit?.headSha ? { headSha: effectiveGit.headSha } : {}),
      });
    }
    return deduped.sort((a, b) => {
      const aCur = a.current || a.name === currentBranch ? 0 : 1;
      const bCur = b.current || b.name === currentBranch ? 0 : 1;
      if (aCur !== bCur) return aCur - bCur;
      const aDef = isDefaultBranchName(a.name) ? 0 : 1;
      const bDef = isDefaultBranchName(b.name) ? 0 : 1;
      if (aDef !== bDef) return aDef - bDef;
      return a.name.localeCompare(b.name);
    });
  }, [effectiveGit]);

  const currentBranchName = useMemo(() => {
    const fromCurrent = localBranches.find((b) => b.current)?.name;
    if (fromCurrent) return fromCurrent;
    if (effectiveGit && !effectiveGit.detached && effectiveGit.branch.trim()) {
      return effectiveGit.branch.trim();
    }
    const mainWt = effectiveWorktrees?.worktrees.find((w) => w.isMain);
    if (mainWt && !mainWt.detached && mainWt.branch.trim()) {
      return mainWt.branch.trim();
    }
    return "";
  }, [localBranches, effectiveGit, effectiveWorktrees]);

  const defaultBranchName = useMemo(() => {
    const main = localBranches.find((b) => b.name === "main")?.name;
    if (main) return main;
    const master = localBranches.find((b) => b.name === "master")?.name;
    if (master) return master;
    return "";
  }, [localBranches]);

  const effectiveBaseBranch = useMemo(() => {
    if (
      selectedBaseBranch &&
      localBranches.some((b) => b.name === selectedBaseBranch)
    ) {
      return selectedBaseBranch;
    }
    return (
      currentBranchName || defaultBranchName || localBranches[0]?.name || ""
    );
  }, [selectedBaseBranch, localBranches, currentBranchName, defaultBranchName]);

  // Cross-reference worktrees to find branches already checked out anywhere (main or linked worktree)
  const checkedOutBranchMap = useMemo(() => {
    const map = new Map<string, WorkspaceGitWorktreeEntry | "main-fallback">();
    const list = effectiveWorktrees?.worktrees ?? [];
    for (const wt of list) {
      if (wt.detached) continue;
      const name = wt.branch.trim();
      if (!name) continue;
      if (!map.has(name) || wt.isMain) {
        map.set(name, wt);
      }
    }
    if (
      list.length === 0 &&
      effectiveGit &&
      !effectiveGit.detached &&
      effectiveGit.branch.trim()
    ) {
      map.set(effectiveGit.branch.trim(), "main-fallback");
    }
    return map;
  }, [effectiveWorktrees, effectiveGit]);

  const trimmedBranchName = branchName.trim();
  const branchValidationError = useMemo(
    () =>
      trimmedBranchName ? validateWorktreeBranchName(trimmedBranchName) : null,
    [trimmedBranchName],
  );

  const duplicateLocalBranch = useMemo(() => {
    if (!trimmedBranchName || branchValidationError) return false;
    return localBranches.some((b) => b.name === trimmedBranchName);
  }, [trimmedBranchName, branchValidationError, localBranches]);

  const filteredBaseBranches = useMemo(() => {
    const q = baseSearch.trim().toLowerCase();
    if (!q) return localBranches;
    return localBranches.filter((b) => b.name.toLowerCase().includes(q));
  }, [localBranches, baseSearch]);

  const filteredExistingBranches = useMemo(() => {
    const q = existingSearch.trim().toLowerCase();
    const matched = q
      ? localBranches.filter((b) => b.name.toLowerCase().includes(q))
      : localBranches;
    // Show available (not checked out) branches first, then checked-out branches
    return [...matched].sort((a, b) => {
      const aUsed = checkedOutBranchMap.has(a.name) ? 1 : 0;
      const bUsed = checkedOutBranchMap.has(b.name) ? 1 : 0;
      if (aUsed !== bUsed) return aUsed - bUsed;
      return a.name.localeCompare(b.name);
    });
  }, [localBranches, existingSearch, checkedOutBranchMap]);

  const availableExistingCount = useMemo(
    () => localBranches.filter((b) => !checkedOutBranchMap.has(b.name)).length,
    [localBranches, checkedOutBranchMap],
  );

  // Clear selected existing branch if refreshed worktrees reveal it is already checked out
  const effectiveExistingBranch = useMemo(() => {
    if (
      selectedExistingBranch &&
      !checkedOutBranchMap.has(selectedExistingBranch)
    ) {
      return selectedExistingBranch;
    }
    return "";
  }, [selectedExistingBranch, checkedOutBranchMap]);

  const pathPreview = useMemo(() => {
    const slug =
      mode === "existing"
        ? sanitizeSlugSegment(effectiveExistingBranch, "<branch>")
        : trimmedBranchName
          ? sanitizeSlugSegment(trimmedBranchName, "worktree")
          : "<auto>";
    const managedRoot = effectiveWorktrees?.managedRoot?.trim();
    if (managedRoot) {
      const sep = managedRoot.includes("\\") ? "\\" : "/";
      const cleanRoot = managedRoot.replace(/[/\\]+$/, "");
      return `${cleanRoot}${sep}${slug}`;
    }
    const repoSlug = sanitizeSlugSegment(
      repoName || pathBaseName(repoCwd),
      "repo",
    );
    return `~/.metis/worktrees/${repoSlug}/${slug}`;
  }, [
    mode,
    effectiveExistingBranch,
    trimmedBranchName,
    effectiveWorktrees?.managedRoot,
    repoName,
    repoCwd,
  ]);

  const canSubmit = useMemo(() => {
    if (submitting) return false;
    if (!bridge.createWorkspaceWorktree) return false;
    if (mode === "new") {
      return !branchValidationError && !duplicateLocalBranch;
    }
    return Boolean(effectiveExistingBranch);
  }, [
    submitting,
    bridge.createWorkspaceWorktree,
    mode,
    branchValidationError,
    duplicateLocalBranch,
    effectiveExistingBranch,
  ]);

  const handleSubmit = useCallback(async () => {
    if (!canSubmit || !bridge.createWorkspaceWorktree) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const opts =
        mode === "existing"
          ? { existingBranch: effectiveExistingBranch }
          : {
              ...(effectiveBaseBranch ? { baseRef: effectiveBaseBranch } : {}),
              ...(trimmedBranchName ? { branchName: trimmedBranchName } : {}),
            };
      const res = await bridge.createWorkspaceWorktree(hostId, repoCwd, opts);
      if (!mountedRef.current) return;
      if (!res.ok || !res.worktreePath) {
        setErrorMsg(formatCreateError(res.code, res.error));
        return;
      }
      const createdBranch =
        res.branch?.trim() ||
        (mode === "existing" ? effectiveExistingBranch : trimmedBranchName) ||
        "";
      const createdRepoRoot = res.repoRoot?.trim() || repoCwd;
      onCreated?.({
        worktreePath: res.worktreePath,
        branch: createdBranch,
        repoRoot: createdRepoRoot,
        openSession,
      });
      onClose();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message.trim() : "";
      setErrorMsg(msg || "创建 Worktree 失败，请稍后重试。");
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  }, [
    canSubmit,
    bridge,
    mode,
    effectiveExistingBranch,
    effectiveBaseBranch,
    trimmedBranchName,
    hostId,
    repoCwd,
    onCreated,
    openSession,
    onClose,
  ]);

  const handleInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && canSubmit) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  if (!open) return null;

  const modalContent = (
    <div
      className="modal-backdrop wt-create-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="wt-create-modal-title"
      data-testid="worktree-create-modal"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        className="modal-panel wt-create-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="wt-create-head">
          <span className="wt-create-icon" aria-hidden="true">
            <GitFork size={15} />
          </span>
          <div className="wt-create-titles">
            <div className="wt-create-title-row">
              <h3 id="wt-create-modal-title">新建 Worktree</h3>
              <span className="wt-create-repo-chip" title={repoCwd}>
                {repoName || pathBaseName(repoCwd)}
              </span>
              {!isLocalHost && hostName && (
                <span className="wt-create-host-chip" title={hostName}>
                  {hostName}
                </span>
              )}
            </div>
            <p className="wt-create-sub mono" title={repoCwd}>
              {repoCwd}
            </p>
          </div>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            aria-label="关闭"
            title="关闭"
            disabled={submitting}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>

        <div
          className="wt-create-tabs"
          role="tablist"
          aria-label="Worktree 创建方式"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === "new"}
            className={`wt-create-tab ${mode === "new" ? "active" : ""}`}
            disabled={submitting}
            onClick={() => {
              setMode("new");
              setErrorMsg(null);
            }}
            data-testid="wt-create-tab-new"
          >
            新建分支
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "existing"}
            className={`wt-create-tab ${mode === "existing" ? "active" : ""}`}
            disabled={submitting}
            onClick={() => {
              setMode("existing");
              setErrorMsg(null);
            }}
            data-testid="wt-create-tab-existing"
          >
            检出已有分支
          </button>
        </div>

        {mode === "new" ? (
          <div className="wt-create-body">
            <div className="wt-create-field">
              <div className="wt-create-field-head">
                <label
                  className="wt-create-label"
                  htmlFor="wt-create-branch-input"
                >
                  分支名称
                </label>
                <span className="wt-create-label-hint">可选</span>
              </div>
              <input
                id="wt-create-branch-input"
                ref={branchInputRef}
                type="text"
                className={`st-input mono wt-create-input ${branchValidationError ? "is-invalid" : ""}`}
                value={branchName}
                disabled={submitting}
                onChange={(e) => {
                  setBranchName(e.target.value);
                  if (errorMsg) setErrorMsg(null);
                }}
                onKeyDown={handleInputKeyDown}
                placeholder="留空自动生成，如 feat/login"
                autoComplete="off"
                spellCheck={false}
                data-testid="wt-create-branch-input"
              />
              {branchValidationError ? (
                <div
                  className="wt-create-field-error"
                  role="alert"
                  data-testid="wt-create-branch-error"
                >
                  {branchValidationError}
                </div>
              ) : duplicateLocalBranch ? (
                <div className="wt-create-field-warn">
                  <span>
                    本地分支「{trimmedBranchName}」已存在，可切换至
                  </span>
                  <button
                    type="button"
                    className="wt-create-inline-link"
                    onClick={() => {
                      setMode("existing");
                      if (!checkedOutBranchMap.has(trimmedBranchName)) {
                        setSelectedExistingBranch(trimmedBranchName);
                      }
                      setExistingSearch(trimmedBranchName);
                      setErrorMsg(null);
                    }}
                  >
                    检出已有分支
                  </button>
                </div>
              ) : (
                <div
                  className="wt-create-path-preview mono"
                  title={`目标路径：${pathPreview}`}
                  data-testid="wt-create-path-preview"
                >
                  {pathPreview}
                </div>
              )}
            </div>

            <div className="wt-create-field">
              <div className="wt-create-field-head">
                <span className="wt-create-label">基准分支</span>
                {effectiveBaseBranch && (
                  <span
                    className="wt-create-selected-pill mono"
                    title={`基于 ${effectiveBaseBranch} 创建`}
                  >
                    <GitBranch size={11} aria-hidden="true" />
                    <span>{effectiveBaseBranch}</span>
                  </span>
                )}
              </div>

              <div className="wt-create-search-box">
                <Search
                  size={12}
                  className="wt-create-search-icon"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  className="wt-create-search-input"
                  value={baseSearch}
                  disabled={submitting}
                  onChange={(e) => setBaseSearch(e.target.value)}
                  placeholder="搜索本地基准分支…"
                  aria-label="搜索基准分支"
                  autoComplete="off"
                  spellCheck={false}
                  data-testid="wt-create-base-search"
                />
                {baseSearch && (
                  <button
                    type="button"
                    className="wt-create-search-clear"
                    aria-label="清空搜索"
                    onClick={() => setBaseSearch("")}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>

              <div
                className="wt-create-branch-list"
                role="listbox"
                aria-label="基准分支列表"
              >
                {loadingBranches && localBranches.length === 0 ? (
                  <div className="wt-create-list-empty">
                    <Loader2 size={13} className="spin-icon" />
                    <span>正在读取本地分支…</span>
                  </div>
                ) : filteredBaseBranches.length === 0 ? (
                  <div className="wt-create-list-empty">
                    {baseSearch.trim()
                      ? `未找到匹配「${baseSearch.trim()}」的本地分支`
                      : "未读取到本地分支，将基于当前 HEAD 创建"}
                  </div>
                ) : (
                  filteredBaseBranches.map((b) => {
                    const isSelected = b.name === effectiveBaseBranch;
                    const isCurrent =
                      b.current || b.name === currentBranchName;
                    const isDefault =
                      !isCurrent && b.name === defaultBranchName;
                    return (
                      <button
                        key={b.name}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={`wt-create-branch-row ${isSelected ? "selected" : ""}`}
                        disabled={submitting}
                        onClick={() => setSelectedBaseBranch(b.name)}
                      >
                        <span className="wt-create-branch-main">
                          <GitBranch
                            size={12}
                            className="wt-create-branch-icon"
                            aria-hidden="true"
                          />
                          <span
                            className="wt-create-branch-name mono"
                            title={b.name}
                          >
                            {b.name}
                          </span>
                          {isCurrent && (
                            <span className="wt-create-branch-tag is-current">
                              当前
                            </span>
                          )}
                          {isDefault && (
                            <span className="wt-create-branch-tag">默认</span>
                          )}
                        </span>
                        {isSelected && (
                          <Check
                            size={13}
                            className="wt-create-check-icon"
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="wt-create-body">
            <div className="wt-create-field">
              <div className="wt-create-field-head">
                <span className="wt-create-label">选择本地分支</span>
                <span className="wt-create-label-hint tnum">
                  {availableExistingCount} 个可检出
                </span>
              </div>

              <div className="wt-create-search-box">
                <Search
                  size={12}
                  className="wt-create-search-icon"
                  aria-hidden="true"
                />
                <input
                  ref={existingSearchRef}
                  type="text"
                  className="wt-create-search-input"
                  value={existingSearch}
                  disabled={submitting}
                  onChange={(e) => setExistingSearch(e.target.value)}
                  placeholder="搜索要检出的本地分支…"
                  aria-label="搜索已有分支"
                  autoComplete="off"
                  spellCheck={false}
                  data-testid="wt-create-existing-search"
                />
                {existingSearch && (
                  <button
                    type="button"
                    className="wt-create-search-clear"
                    aria-label="清空搜索"
                    onClick={() => setExistingSearch("")}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>

              <div
                className="wt-create-branch-list is-tall"
                role="listbox"
                aria-label="可检出本地分支列表"
              >
                {loadingBranches && localBranches.length === 0 ? (
                  <div className="wt-create-list-empty">
                    <Loader2 size={13} className="spin-icon" />
                    <span>正在读取本地分支…</span>
                  </div>
                ) : filteredExistingBranches.length === 0 ? (
                  <div className="wt-create-list-empty">
                    {existingSearch.trim()
                      ? `未找到匹配「${existingSearch.trim()}」的本地分支`
                      : "当前仓库暂无本地分支"}
                  </div>
                ) : (
                  filteredExistingBranches.map((b) => {
                    const checkedOutEntry = checkedOutBranchMap.get(b.name);
                    const isCheckedOut = Boolean(checkedOutEntry);
                    const isSelected =
                      !isCheckedOut && b.name === effectiveExistingBranch;
                    const checkedOutTip =
                      checkedOutEntry === "main-fallback"
                        ? "该分支已在主仓检出，Git 不允许同一分支被多个 Worktree 同时检出"
                        : checkedOutEntry
                          ? checkedOutEntry.isMain
                            ? `已在主仓检出：${checkedOutEntry.path}`
                            : `已在 Worktree 检出：${checkedOutEntry.path}`
                          : undefined;
                    return (
                      <button
                        key={b.name}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        aria-disabled={isCheckedOut}
                        disabled={submitting || isCheckedOut}
                        title={checkedOutTip ?? b.name}
                        className={`wt-create-branch-row ${isSelected ? "selected" : ""} ${isCheckedOut ? "is-checked-out" : ""}`}
                        onClick={() => {
                          if (isCheckedOut) return;
                          setSelectedExistingBranch(b.name);
                          if (errorMsg) setErrorMsg(null);
                        }}
                      >
                        <span className="wt-create-branch-main">
                          <GitBranch
                            size={12}
                            className="wt-create-branch-icon"
                            aria-hidden="true"
                          />
                          <span className="wt-create-branch-name mono">
                            {b.name}
                          </span>
                        </span>
                        <span className="wt-create-branch-end">
                          {isCheckedOut ? (
                            <span className="wt-create-branch-tag is-used">
                              已检出
                            </span>
                          ) : isSelected ? (
                            <Check
                              size={13}
                              className="wt-create-check-icon"
                              aria-hidden="true"
                            />
                          ) : null}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>

              {!loadingBranches &&
              localBranches.length > 0 &&
              availableExistingCount === 0 ? (
                <div className="wt-create-field-hint">
                  当前所有本地分支均已检出，可切换至「新建分支」创建新分支。
                </div>
              ) : effectiveExistingBranch ? (
                <div
                  className="wt-create-path-preview mono"
                  title={`目标路径：${pathPreview}`}
                >
                  {pathPreview}
                </div>
              ) : null}
            </div>
          </div>
        )}

        <label className="wt-create-session-check">
          <input
            type="checkbox"
            checked={openSession}
            disabled={submitting}
            onChange={(e) => setOpenSession(e.target.checked)}
            data-testid="wt-create-open-session-checkbox"
          />
          <span>创建后立即新建会话</span>
        </label>

        {errorMsg && (
          <div
            className="wt-remove-error wt-create-error"
            role="alert"
            data-testid="wt-create-error"
          >
            <AlertCircle
              size={13}
              className="wt-remove-error-icon"
              aria-hidden="true"
            />
            <span>{errorMsg}</span>
          </div>
        )}

        <div className="wt-create-actions">
          <button
            type="button"
            className="btn-secondary"
            disabled={submitting}
            onClick={onClose}
            data-testid="wt-create-cancel-btn"
          >
            取消
          </button>
          <button
            type="button"
            className="btn-primary"
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
            data-testid="wt-create-submit-btn"
          >
            {submitting && <Loader2 size={13} className="spin-icon" />}
            <span>{submitting ? "创建中…" : "创建 Worktree"}</span>
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
