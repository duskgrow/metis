import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  Bell,
  Bot,
  Command,
  CornerUpLeft,
  Download,
  FileDiff,
  Folder,
  FolderTree,
  GitFork,
  Keyboard,
  Layers,
  MessageSquare,
  Moon,
  PanelLeft,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  Sun,
  Terminal,
  ZoomIn,
} from "lucide-react";
import {
  normalizeWorkspacePath,
  pathBaseName,
  workspaceGitKey,
} from "../bridge/path-utils";
import { isHiddenInternalSessionItem } from "../bridge/session-tree";
import type {
  ActiveWorkspaceContext,
  DesktopSnapshot,
  ThemeMode,
  WorkId,
} from "../bridge/types";
import { useKeyboard, useRegisterOverlay } from "../keyboard/context";
import { collectHostWorkMap } from "./bridge-view-utils";
import { formatHostStatusFull } from "./host-status-utils";
import { WORK_STATUS_LABEL } from "./work-view-utils";
import { formatBinding, formatBindingKeycaps } from "../keyboard/registry";
import type {
  ApprovalRiskLevel,
  CommandDefinition,
  KeyContext,
} from "../keyboard/types";

export interface CommandPaletteProps {
  open: boolean;
  snapshot: DesktopSnapshot;
  theme: ThemeMode;
  diffPanelOpen?: boolean;
  terminalOpen?: boolean;
  onClose: () => void;
  onSelectSession: (sessionId: string) => void;
  onSelectWorkId?: (workId: WorkId, hostId?: string) => void;
  onSelectProject?: (projectKey: string, hostId?: string) => void;
  onSelectWorkspace?: (ctx: ActiveWorkspaceContext) => void;
  onCreateSession: (hostId: string, project: string) => void;
  onToggleDiffPanel?: () => void;
  onToggleTerminal?: () => void;
  onOpenSettings: () => void;
  onToggleTheme: () => void;
  onOpenShortcuts?: () => void;
}

type EntryIconKind =
  | "work"
  | "session"
  | "subagent"
  | "workspace"
  | "worktree"
  | "host"
  | "new"
  | "diff"
  | "files"
  | "parent"
  | "terminal"
  | "settings"
  | "theme"
  | "shortcuts"
  | "approval"
  | "sidebar"
  | "export"
  | "zoom"
  | "refresh"
  | "command";

type PaletteGroup = "事项" | "会话" | "工作区" | "节点" | "操作";
type PaletteScope = "all" | "command" | "work" | "session" | "workspace" | "host";

interface PaletteEntry {
  id: string;
  group: PaletteGroup;
  title: string;
  subtitle: string;
  badge?: string;
  keywords: string;
  icon: EntryIconKind;
  shortcutCaps?: readonly string[];
  run: () => void;
}

interface PaletteGroupSection {
  group: PaletteGroup;
  items: { entry: PaletteEntry; flatIndex: number }[];
}

const SCOPE_PREFIX_OPTIONS: readonly {
  readonly scope: Exclude<PaletteScope, "all">;
  readonly prefix: string;
  readonly label: string;
}[] = [
  { scope: "work", prefix: "!", label: "事项" },
  { scope: "command", prefix: ">", label: "命令" },
  { scope: "session", prefix: "#", label: "会话" },
  { scope: "workspace", prefix: "~", label: "工作区" },
  { scope: "host", prefix: "@", label: "节点" },
];

const GROUP_ORDER: readonly PaletteGroup[] = [
  "事项",
  "会话",
  "工作区",
  "节点",
  "操作",
];

export function parsePaletteQuery(raw: string): {
  scope: PaletteScope;
  term: string;
} {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("!") || trimmed.startsWith("！")) {
    return { scope: "work", term: trimmed.slice(1).trim() };
  }
  if (trimmed.startsWith(">")) {
    return { scope: "command", term: trimmed.slice(1).trim() };
  }
  if (trimmed.startsWith("#")) {
    return { scope: "session", term: trimmed.slice(1).trim() };
  }
  if (trimmed.startsWith("~") || trimmed.startsWith("/")) {
    return { scope: "workspace", term: trimmed.slice(1).trim() };
  }
  if (trimmed.startsWith("@")) {
    return { scope: "host", term: trimmed.slice(1).trim() };
  }
  return { scope: "all", term: trimmed.trim() };
}

function matchesScope(group: PaletteGroup, scope: PaletteScope): boolean {
  if (scope === "all") return true;
  if (scope === "work") return group === "事项";
  if (scope === "command") return group === "操作";
  if (scope === "session") return group === "会话";
  if (scope === "workspace") return group === "工作区";
  return group === "节点";
}

function scoreEntry(
  entry: PaletteEntry,
  tokens: readonly string[],
  fullTerm: string,
): number {
  const title = entry.title.toLowerCase();
  const subtitle = entry.subtitle.toLowerCase();
  const keywords = entry.keywords.toLowerCase();

  let score = 0;
  for (const token of tokens) {
    let tokenScore = 0;
    const titleIdx = title.indexOf(token);
    if (titleIdx === 0) {
      tokenScore = title.length === token.length ? 120 : 80;
    } else if (titleIdx > 0) {
      const prevChar = title[titleIdx - 1] ?? "";
      tokenScore = /[\s/._:-]/.test(prevChar) ? 55 : 40;
    } else {
      const subIdx = subtitle.indexOf(token);
      if (subIdx === 0) tokenScore = 24;
      else if (subIdx > 0) tokenScore = 16;
      else if (keywords.includes(token)) tokenScore = 10;
    }
    if (tokenScore === 0) return -1;
    score += tokenScore;
  }

  if (fullTerm) {
    if (title === fullTerm) score += 60;
    else if (title.startsWith(fullTerm)) score += 35;
    else if (title.includes(fullTerm)) score += 15;
  }
  return score;
}

function resolveCommandIcon(cmd: CommandDefinition): EntryIconKind {
  if (cmd.id === "session.new") return "new";
  if (cmd.id.includes("export")) return "export";
  if (cmd.id.includes("files")) return "files";
  if (cmd.id.includes("parent")) return "parent";
  if (cmd.id.includes("inspector") || cmd.id.includes("diff")) return "diff";
  if (cmd.id.includes("terminal")) return "terminal";
  if (cmd.id.includes("settings") || cmd.id.includes("models"))
    return "settings";
  if (cmd.id.includes("shortcuts")) return "shortcuts";
  if (cmd.id.includes("theme")) return "theme";
  if (cmd.id.includes("approval") || cmd.category === "审批") return "approval";
  if (cmd.id.includes("sidebar")) return "sidebar";
  if (cmd.id.includes("zoom")) return "zoom";
  if (cmd.id === "workbench.refresh" || cmd.id === "node.reconnect")
    return "refresh";
  return "command";
}

function EntryIcon({ icon, theme }: { icon: EntryIconKind; theme: ThemeMode }) {
  if (icon === "work") return <Layers size={14} />;
  if (icon === "session") return <MessageSquare size={14} />;
  if (icon === "subagent") return <Bot size={14} />;
  if (icon === "workspace") return <Folder size={14} />;
  if (icon === "worktree") return <GitFork size={14} />;
  if (icon === "host") return <Server size={14} />;
  if (icon === "new") return <Plus size={14} />;
  if (icon === "diff") return <FileDiff size={14} />;
  if (icon === "files") return <FolderTree size={14} />;
  if (icon === "parent") return <CornerUpLeft size={14} />;
  if (icon === "terminal") return <Terminal size={14} />;
  if (icon === "settings") return <Settings size={14} />;
  if (icon === "shortcuts") return <Keyboard size={14} />;
  if (icon === "approval") return <Bell size={14} />;
  if (icon === "sidebar") return <PanelLeft size={14} />;
  if (icon === "export") return <Download size={14} />;
  if (icon === "zoom") return <ZoomIn size={14} />;
  if (icon === "refresh") return <RefreshCw size={14} />;
  if (icon === "theme")
    return theme === "dark" ? <Sun size={14} /> : <Moon size={14} />;
  return <Command size={14} />;
}

export function CommandPalette({
  open,
  snapshot,
  theme,
  onClose,
  onSelectSession,
  onSelectWorkId,
  onSelectProject,
  onSelectWorkspace,
  onCreateSession,
  onToggleTheme,
}: CommandPaletteProps) {
  const kb = useKeyboard();
  useRegisterOverlay(open);

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  }, [open]);

  const visibleHosts = useMemo(() => {
    const hiddenSet = new Set(snapshot.hiddenHostIds);
    return snapshot.hosts.filter(
      (h) => !hiddenSet.has(h.id) && h.lifecycle !== "hidden",
    );
  }, [snapshot.hosts, snapshot.hiddenHostIds]);

  const activeSession = useMemo(
    () =>
      snapshot.sessions.find((s) => s.id === snapshot.activeSessionId) ??
      snapshot.draftSession ??
      null,
    [snapshot.sessions, snapshot.activeSessionId, snapshot.draftSession],
  );

  const activeHost = useMemo(() => {
    const targetHostId =
      activeSession?.hostId ?? snapshot.activeWorkspace?.hostId;
    if (targetHostId) {
      return snapshot.hosts.find((h) => h.id === targetHostId) ?? null;
    }
    return visibleHosts[0] ?? null;
  }, [
    activeSession,
    snapshot.activeWorkspace,
    snapshot.hosts,
    visibleHosts,
  ]);

  const contextLabel = useMemo(() => {
    if (activeSession) {
      const ws = [activeSession.hostName, activeSession.project]
        .filter(Boolean)
        .join(" / ");
      return ws ? `${ws} · ${activeSession.title}` : activeSession.title;
    }
    if (snapshot.activeWorkspace) {
      const hostName =
        activeHost?.name ??
        snapshot.hosts.find((h) => h.id === snapshot.activeWorkspace?.hostId)
          ?.name;
      return hostName
        ? `${hostName} / ${snapshot.activeWorkspace.project}`
        : snapshot.activeWorkspace.project;
    }
    if (activeHost) {
      return activeHost.projects[0]
        ? `${activeHost.name} / ${activeHost.projects[0]}`
        : activeHost.name;
    }
    return null;
  }, [activeSession, snapshot.activeWorkspace, activeHost, snapshot.hosts]);

  const entries = useMemo<PaletteEntry[]>(() => {
    const worksEntries: PaletteEntry[] = [];
    if (onSelectWorkId) {
      const seenWorkIds = new Set<string>();
      const visibleHostMap = new Map(visibleHosts.map((h) => [h.id, h]));
      const multiHost = visibleHosts.length > 1;
      for (const [hostId, hostState] of Object.entries(
        snapshot.workByNode ?? {},
      )) {
        const host = visibleHostMap.get(hostId);
        if (!host || !hostState) continue;
        for (const work of collectHostWorkMap(hostState).values()) {
          const dedupKey = `${hostId}:${work.id}`;
          if (seenWorkIds.has(dedupKey)) continue;
          if (work.status === "composted" || work.status === "superseded") {
            continue;
          }
          seenWorkIds.add(dedupKey);
          const statusLabel = WORK_STATUS_LABEL[work.status] ?? work.status;
          worksEntries.push({
            id: `work:${hostId}:${work.id}`,
            group: "事项",
            title: work.title,
            badge: statusLabel,
            subtitle: [
              multiHost || !host.isLocal ? host.name : "",
              work.projectKey || "未绑定目录",
              work.summary,
            ]
              .filter(Boolean)
              .join(" · "),
            keywords: [
              work.title,
              work.id,
              work.projectKey ?? "",
              work.summary,
              work.status,
              statusLabel,
              host.name,
              "work item task 事项 任务",
            ]
              .filter(Boolean)
              .join(" "),
            icon: "work",
            run: () => onSelectWorkId(work.id, hostId),
          });
        }
      }
    }

    const visibleSessions = snapshot.sessions.filter(
      (s) => !isHiddenInternalSessionItem(s),
    );
    const sessionById = new Map(visibleSessions.map((s) => [s.id, s]));
    const sessions: PaletteEntry[] = visibleSessions.map((s) => {
      const isSubagent = s.origin === "subagent";
      const parentTitle =
        isSubagent && s.parentSessionId
          ? sessionById.get(s.parentSessionId)?.title
          : undefined;
      const badge = isSubagent
        ? s.subagentMode === "continuable"
          ? "子代理 · 可续聊"
          : "子代理"
        : undefined;
      return {
        id: `session:${s.id}`,
        group: "会话",
        title: s.title,
        badge,
        subtitle: [
          parentTitle ? `父会话: ${parentTitle}` : "",
          s.hostName,
          s.project,
          s.branch,
          s.archived ? "已归档" : "",
        ]
          .filter(Boolean)
          .join(" · "),
        keywords: [
          s.title,
          s.subagentLabel ?? "",
          s.subagentName ?? "",
          parentTitle ?? "",
          isSubagent ? "subagent child 子代理" : "",
          s.hostName,
          s.project,
          s.branch,
          s.status,
          s.archived ? "archived 已归档" : "",
        ]
          .filter(Boolean)
          .join(" "),
        icon: isSubagent ? "subagent" : "session",
        run: () => onSelectSession(s.id),
      };
    });

    const workspaces: PaletteEntry[] = [];
    const seenWorkspaceKeys = new Set<string>();
    const multiHost = visibleHosts.length > 1;
    const repoNameByRoot = new Map<string, string>();
    const selectWs = (ctx: ActiveWorkspaceContext) => {
      if (onSelectProject && !ctx.worktreePath) {
        onSelectProject(ctx.project, ctx.hostId);
        return;
      }
      if (onSelectWorkspace) onSelectWorkspace(ctx);
      else onCreateSession(ctx.hostId, ctx.project);
    };

    for (const host of visibleHosts) {
      const wsEntries = host.workspaceEntries ?? [];
      if (wsEntries.length > 0) {
        for (const ws of wsEntries) {
          const normPath = normalizeWorkspacePath(ws.cwd);
          const key = `${host.id}::${normPath || ws.project}`;
          if (seenWorkspaceKeys.has(key)) continue;
          seenWorkspaceKeys.add(key);
          if (!ws.isWorktree && normPath) {
            repoNameByRoot.set(`${host.id}::${normPath}`, ws.project);
          }
          const git =
            snapshot.gitStatusByCwd[workspaceGitKey(host.id, ws.cwd)];
          const branch =
            git?.branch?.trim() || ws.branch?.trim() || "";
          const isWt = Boolean(ws.isWorktree || git?.isWorktree);
          const ctx: ActiveWorkspaceContext = isWt
            ? {
                hostId: host.id,
                project: ws.project,
                cwd: ws.mainRepoRoot || git?.mainRepoRoot || ws.cwd,
                worktreePath: ws.cwd,
              }
            : {
                hostId: host.id,
                project: ws.project,
                cwd: ws.cwd,
              };
          workspaces.push({
            id: `workspace:${host.id}:${normPath || ws.project}`,
            group: "工作区",
            title:
              isWt && branch ? `${ws.project} / ${branch}` : ws.project,
            badge: isWt ? "Worktree" : undefined,
            subtitle: [
              multiHost || !host.isLocal ? host.name : "",
              branch,
              ws.cwd,
            ]
              .filter(Boolean)
              .join(" · "),
            keywords: [
              ws.project,
              ws.cwd,
              branch,
              host.name,
              isWt ? "worktree 工作树" : "",
              "workspace project repo 工作区 项目 仓库",
            ]
              .filter(Boolean)
              .join(" "),
            icon: isWt ? "worktree" : "workspace",
            run: () => selectWs(ctx),
          });
        }
      } else {
        for (const project of host.projects) {
          const key = `${host.id}::project::${project}`;
          if (seenWorkspaceKeys.has(key)) continue;
          seenWorkspaceKeys.add(key);
          const ctx: ActiveWorkspaceContext = {
            hostId: host.id,
            project,
            cwd: "",
          };
          workspaces.push({
            id: `workspace:${host.id}:${project}`,
            group: "工作区",
            title: project,
            subtitle: multiHost || !host.isLocal ? host.name : "工作区",
            keywords: `${project} ${host.name} workspace project 工作区 项目`,
            icon: "workspace",
            run: () => selectWs(ctx),
          });
        }
      }
    }

    // Include linked worktrees discovered in worktreesByRepo
    const visibleHostById = new Map(visibleHosts.map((h) => [h.id, h]));
    for (const [bucketKey, bucket] of Object.entries(
      snapshot.worktreesByRepo ?? {},
    )) {
      const sepIdx = bucketKey.indexOf("::");
      const hostId = sepIdx > 0 ? bucketKey.slice(0, sepIdx) : "";
      const host = visibleHostById.get(hostId);
      if (!host || !bucket?.worktrees?.length) continue;
      const normRoot = normalizeWorkspacePath(bucket.repoRoot);
      const repoProject =
        repoNameByRoot.get(`${hostId}::${normRoot}`) ??
        pathBaseName(bucket.repoRoot) ??
        bucket.repoRoot;
      for (const wt of bucket.worktrees) {
        if (wt.isMain || !wt.path) continue;
        const normWt = normalizeWorkspacePath(wt.path);
        const dedupKey = `${hostId}::${normWt}`;
        if (seenWorkspaceKeys.has(dedupKey)) continue;
        seenWorkspaceKeys.add(dedupKey);
        const branchLabel =
          (!wt.detached && wt.branch?.trim()) ||
          pathBaseName(wt.path) ||
          wt.path;
        const ctx: ActiveWorkspaceContext = {
          hostId,
          project: repoProject,
          cwd: bucket.repoRoot,
          worktreePath: wt.path,
        };
        workspaces.push({
          id: `worktree:${hostId}:${normWt}`,
          group: "工作区",
          title: `${repoProject} / ${branchLabel}`,
          badge: wt.isManaged ? "Worktree" : "外部 Worktree",
          subtitle: [
            multiHost || !host.isLocal ? host.name : "",
            wt.path,
          ]
            .filter(Boolean)
            .join(" · "),
          keywords: [
            repoProject,
            branchLabel,
            wt.path,
            host.name,
            "worktree workspace 工作树 工作区",
          ]
            .filter(Boolean)
            .join(" "),
          icon: "worktree",
          run: () => selectWs(ctx),
        });
      }
    }

    const hosts: PaletteEntry[] = visibleHosts.map((h) => ({
      id: `host:${h.id}`,
      group: "节点",
      title: `在 ${h.name} 新建会话`,
      subtitle: `${formatHostStatusFull(h.status)} · ${h.endpoint}`,
      keywords: `${h.name} ${h.endpoint} ${h.projects.join(" ")} host node 节点`,
      icon: "host",
      run: () => onCreateSession(h.id, h.projects[0] ?? ""),
    }));

    const activeApproval = activeSession
      ? (snapshot.pendingApprovalsBySession[activeSession.id] ?? null)
      : null;
    const activeQuestion = activeSession
      ? (snapshot.pendingQuestionsBySession[activeSession.id] ?? null)
      : null;
    const approvalRisk: ApprovalRiskLevel =
      activeApproval?.riskLevel === "destructive"
        ? "destructive"
        : activeApproval
          ? "standard"
          : "none";

    const probeCtx: KeyContext = {
      region: kb.activeRegion,
      isTextInput: false,
      isComposing: false,
      hasOverlay: false,
      hasPendingApproval: Boolean(activeApproval),
      approvalRisk,
      hasPendingQuestion: Boolean(activeQuestion),
      isStreaming: activeSession?.status === "running",
      chordPrefix: null,
    };

    const actions: PaletteEntry[] = [];
    let hasThemeCommand = false;

    for (const cmd of kb.commands) {
      if (cmd.paletteHidden || cmd.id === "app.command-palette") continue;
      if (cmd.when && !cmd.when(probeCtx)) continue;
      if (cmd.id === "view.toggle-theme") hasThemeCommand = true;

      const formattedBindings = cmd.defaultBindings.map((b) =>
        formatBinding(b, kb.isMac),
      );
      const primaryRawBinding = cmd.defaultBindings[0];
      const shortcutCaps = primaryRawBinding
        ? formatBindingKeycaps(primaryRawBinding, kb.isMac)
        : undefined;
      const subtitle = cmd.description
        ? `${cmd.category} · ${cmd.description}`
        : cmd.category;

      actions.push({
        id: `cmd:${cmd.id}`,
        group: "操作",
        title:
          cmd.id === "view.toggle-theme"
            ? theme === "dark"
              ? "切换为浅色主题"
              : "切换为深色主题"
            : cmd.title,
        subtitle:
          cmd.id === "view.toggle-theme"
            ? `${cmd.category} · 当前：${theme === "dark" ? "深色" : "浅色"}`
            : subtitle,
        keywords: [
          cmd.title,
          cmd.category,
          cmd.id,
          cmd.description ?? "",
          ...(cmd.keywords ?? []),
          ...formattedBindings,
        ]
          .filter(Boolean)
          .join(" "),
        icon: resolveCommandIcon(cmd),
        shortcutCaps:
          shortcutCaps && shortcutCaps.length > 0 ? shortcutCaps : undefined,
        run: cmd.run,
      });
    }

    if (!hasThemeCommand) {
      actions.push({
        id: "cmd:view.toggle-theme",
        group: "操作",
        title: theme === "dark" ? "切换为浅色主题" : "切换为深色主题",
        subtitle: `视图 · 当前：${theme === "dark" ? "深色" : "浅色"}`,
        keywords:
          "view.toggle-theme 视图 theme dark light appearance 主题 浅色 深色 切换主题",
        icon: "theme",
        run: onToggleTheme,
      });
    }

    return [...worksEntries, ...sessions, ...workspaces, ...hosts, ...actions];
  }, [
    kb.activeRegion,
    kb.commands,
    kb.isMac,
    snapshot.sessions,
    snapshot.workByNode,
    snapshot.gitStatusByCwd,
    snapshot.worktreesByRepo,
    visibleHosts,
    activeSession,
    snapshot.pendingApprovalsBySession,
    snapshot.pendingQuestionsBySession,
    theme,
    onSelectSession,
    onSelectWorkId,
    onSelectProject,
    onSelectWorkspace,
    onCreateSession,
    onToggleTheme,
  ]);

  const parsedQuery = useMemo(() => parsePaletteQuery(query), [query]);

  const { filtered, sections } = useMemo(() => {
    const scoped = entries.filter((item) =>
      matchesScope(item.group, parsedQuery.scope),
    );
    const fullTerm = parsedQuery.term.toLowerCase();
    const tokens = fullTerm ? fullTerm.split(/\s+/).filter(Boolean) : [];

    type Scored = { entry: PaletteEntry; score: number; order: number };
    const buckets = new Map<PaletteGroup, Scored[]>();
    for (const g of GROUP_ORDER) buckets.set(g, []);

    scoped.forEach((entry, order) => {
      if (tokens.length === 0) {
        buckets.get(entry.group)?.push({ entry, score: 0, order });
        return;
      }
      const score = scoreEntry(entry, tokens, fullTerm);
      if (score >= 0) {
        buckets.get(entry.group)?.push({ entry, score, order });
      }
    });

    const nonEmptyGroups: {
      group: PaletteGroup;
      items: Scored[];
      topScore: number;
      groupRank: number;
    }[] = [];
    GROUP_ORDER.forEach((group, groupRank) => {
      const items = buckets.get(group) ?? [];
      if (items.length === 0) return;
      if (tokens.length > 0) {
        items.sort((a, b) => b.score - a.score || a.order - b.order);
      }
      nonEmptyGroups.push({
        group,
        items,
        topScore: items[0]?.score ?? 0,
        groupRank,
      });
    });

    if (tokens.length > 0) {
      nonEmptyGroups.sort(
        (a, b) => b.topScore - a.topScore || a.groupRank - b.groupRank,
      );
    }

    const flat: PaletteEntry[] = [];
    const builtSections: PaletteGroupSection[] = [];
    for (const bucket of nonEmptyGroups) {
      const sectionItems: { entry: PaletteEntry; flatIndex: number }[] = [];
      for (const scored of bucket.items) {
        const flatIndex = flat.length;
        flat.push(scored.entry);
        sectionItems.push({ entry: scored.entry, flatIndex });
      }
      builtSections.push({ group: bucket.group, items: sectionItems });
    }

    return { filtered: flat, sections: builtSections };
  }, [entries, parsedQuery]);

  const applyScopePrefix = (
    prefix: string,
    scope: Exclude<PaletteScope, "all">,
  ) => {
    const { scope: currentScope, term } = parsePaletteQuery(query);
    if (currentScope === scope) {
      setQuery(term);
    } else {
      setQuery(term ? `${prefix} ${term}` : `${prefix} `);
    }
    setActiveIndex(0);
    inputRef.current?.focus();
  };

  const clampedIdx =
    filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : 0;

  useEffect(() => {
    if (!open || filtered.length === 0) return;
    const activeEl = listRef.current?.querySelector<HTMLElement>(
      `[data-cmdk-index="${clampedIdx}"]`,
    );
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [open, clampedIdx, filtered.length]);

  if (!open) return null;
  const execute = (entry: PaletteEntry | undefined) => {
    if (!entry) return;
    onClose();
    entry.run();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => (filtered.length ? (i + 1) % filtered.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) =>
        filtered.length ? (i - 1 + filtered.length) % filtered.length : 0,
      );
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      execute(filtered[clampedIdx]);
    }
  };

  return (
    <div
      className="modal-backdrop"
      data-testid="command-palette"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
      role="dialog"
      aria-modal="true"
      aria-label="命令面板"
    >
      <div className="cmdk-panel" onClick={(e) => e.stopPropagation()}>
        {contextLabel && (
          <div className="cmdk-context-bar" data-testid="cmdk-context-bar">
            <span className="cmdk-ctx-pill" title={contextLabel}>
              <span className="cmdk-ctx-text">{contextLabel}</span>
            </span>
            <div
              className="cmdk-scope-hints"
              role="group"
              aria-label="范围过滤"
            >
              {SCOPE_PREFIX_OPTIONS.map((opt) => (
                <button
                  key={opt.scope}
                  type="button"
                  className={`cmdk-scope-pill ${parsedQuery.scope === opt.scope ? "active" : ""}`}
                  onClick={() => applyScopePrefix(opt.prefix, opt.scope)}
                  title={`仅搜索${opt.label} (${opt.prefix})`}
                >
                  <span className="cmdk-scope-prefix mono">{opt.prefix}</span>
                  <span>{opt.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="cmdk-input-row">
          <Search
            size={15}
            style={{ color: "var(--metis-text-muted)", flexShrink: 0 }}
          />
          <input
            ref={inputRef}
            type="text"
            className="cmdk-input"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={onKeyDown}
            placeholder="搜索事项、会话或命令…（! 事项 · > 命令 · # 会话 · ~ 工作区 · @ 节点）"
          />
          <kbd className="kbd mono">Esc</kbd>
        </div>
        <div className="cmdk-list" ref={listRef}>
          {sections.length === 0 ? (
            <div className="cmdk-empty">无匹配结果</div>
          ) : (
            sections.map((section) => (
              <div key={section.group} className="cmdk-group">
                <div className="cmdk-group-label">
                  <span>{section.group}</span>
                  <span className="cmdk-group-count mono">
                    {section.items.length}
                  </span>
                </div>
                {section.items.map(({ entry: item, flatIndex: idx }) => (
                  <button
                    key={item.id}
                    type="button"
                    data-cmdk-index={idx}
                    className={`cmdk-item ${idx === clampedIdx ? "active" : ""}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => execute(item)}
                  >
                    <span className="cmdk-item-main">
                      <span className="cmdk-item-icon">
                        <EntryIcon icon={item.icon} theme={theme} />
                      </span>
                      <span className="cmdk-item-text">
                        <span className="cmdk-item-title-row">
                          <span className="cmdk-item-title">{item.title}</span>
                          {item.badge && (
                            <span className="cmdk-item-badge mono">
                              {item.badge}
                            </span>
                          )}
                        </span>
                        <span className="cmdk-item-sub mono">
                          {item.subtitle}
                        </span>
                      </span>
                    </span>
                    {item.shortcutCaps && item.shortcutCaps.length > 0 && (
                      <span className="cmdk-shortcut-group">
                        {item.shortcutCaps.map((cap, capIdx) => (
                          <kbd key={`${cap}-${capIdx}`} className="kbd mono">
                            {cap}
                          </kbd>
                        ))}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            ))
          )}
        </div>
        <div className="cmdk-footer">
          <span className="cmdk-footer-hints">
            <span className="cmdk-footer-hint">
              <kbd className="kbd mono">↑</kbd>
              <kbd className="kbd mono">↓</kbd>
              <span>选择</span>
            </span>
            <span className="cmdk-footer-sep" aria-hidden="true">
              ·
            </span>
            <span className="cmdk-footer-hint">
              <kbd className="kbd mono">↵</kbd>
              <span>执行</span>
            </span>
            <span className="cmdk-footer-sep" aria-hidden="true">
              ·
            </span>
            <span className="cmdk-footer-hint">
              <kbd className="kbd mono">Esc</kbd>
              <span>关闭</span>
            </span>
          </span>
          <span className="cmdk-footer-count mono">{filtered.length} 项</span>
        </div>
      </div>
    </div>
  );
}
