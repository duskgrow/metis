import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderPlus,
  Plus,
  Search,
  Server,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import {
  isInternalMetisControlCwd,
  normalizeWorkspacePath,
  pathBaseName,
} from "../bridge/path-utils";
import type { HostNode } from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";
import { RemoteDirModal } from "./RemoteDirModal";
import {
  formatHostStatusFull,
  formatHostStatusShort,
  hostStatusDotClass,
  isHostConnecting,
} from "./host-status-utils";

interface HostScopeHeaderProps {
  hosts: HostNode[];
  hostScope: string;
  onChangeHostScope: (scope: string) => void;
  onCreateSession: (hostId: string, project: string) => void;
  hiddenHostIds?: readonly string[];
  onUnhideHost?: (hostId: string) => void;
  onManageWorkspaces?: () => void;
  actionMode?: "new" | "workspace";
}

function getSelectableProjects(host: HostNode): string[] {
  if (host.workspaceEntries) {
    const validEntries = host.workspaceEntries.filter(
      (entry) =>
        entry.isManagedWorktree !== true && !isInternalMetisControlCwd(entry.cwd),
    );
    const primaryCwds = new Set<string>();
    for (const entry of validEntries) {
      if (entry.isWorktree !== true && entry.cwd) {
        const norm = normalizeWorkspacePath(entry.cwd);
        if (norm) primaryCwds.add(norm);
      }
    }
    const seen = new Set<string>();
    const projects: string[] = [];
    for (const entry of validEntries) {
      const mainRoot = entry.mainRepoRoot?.trim();
      if (
        entry.isWorktree === true &&
        mainRoot &&
        primaryCwds.has(normalizeWorkspacePath(mainRoot))
      ) {
        continue;
      }
      if (!entry.project || seen.has(entry.project)) continue;
      seen.add(entry.project);
      projects.push(entry.project);
    }
    return projects;
  }
  return host.projects;
}

export function HostScopeHeader({
  hosts,
  hostScope,
  onChangeHostScope,
  onCreateSession,
  hiddenHostIds = [],
  onUnhideHost,
  onManageWorkspaces,
  actionMode = "new",
}: HostScopeHeaderProps) {
  const { bridge } = useMetisBridge();
  const [hostMenuOpen, setHostMenuOpen] = useState(false);
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  useRegisterOverlay(hostMenuOpen || newMenuOpen);
  const [hiddenExpanded, setHiddenExpanded] = useState(false);
  const [hostQuery, setHostQuery] = useState("");
  const [remoteHost, setRemoteHost] = useState<HostNode | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const hiddenSet = useMemo(() => new Set(hiddenHostIds), [hiddenHostIds]);
  const activeHosts = useMemo(
    () => hosts.filter((h) => !hiddenSet.has(h.id) && h.lifecycle !== "hidden"),
    [hosts, hiddenSet],
  );
  const hiddenHosts = useMemo(
    () => hosts.filter((h) => hiddenSet.has(h.id) || h.lifecycle === "hidden"),
    [hosts, hiddenSet],
  );

  const onlineHosts = activeHosts.filter((h) => h.status === "online").length;
  const selectedHost = activeHosts.find((h) => h.id === hostScope);
  const query = hostQuery.trim().toLowerCase();
  const filteredHosts = query
    ? activeHosts.filter(
        (h) =>
          h.name.toLowerCase().includes(query) ||
          getSelectableProjects(h).some((p) => p.toLowerCase().includes(query)),
      )
    : activeHosts;

  useEffect(() => {
    if (!hostMenuOpen && !newMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setHostMenuOpen(false);
        setNewMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (remoteHost) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setHostMenuOpen(false);
      setNewMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [hostMenuOpen, newMenuOpen, remoteHost]);

  const finishAddWorkspace = async (hostId: string, path?: string) => {
    const res = await bridge.createWorkspace(hostId, path);
    if (!res.ok) return;
    const targetProject =
      res.project?.trim() || pathBaseName(res.cwd ?? path) || undefined;
    if (targetProject) {
      onCreateSession(hostId, targetProject);
    }
  };

  const handlePickProject = (host: HostNode) => {
    setNewMenuOpen(false);
    if (!host.isLocal) {
      setRemoteHost(host);
      return;
    }
    void finishAddWorkspace(host.id);
  };

  if (activeHosts.length <= 1) {
    return null;
  }

  return (
    <div className="host-scope-row host-scope-surface" ref={rootRef}>
      <div className="pop-anchor" style={{ flex: 1, minWidth: 0 }}>
        <button
          type="button"
          className="host-dropdown-btn host-scope-trigger"
          aria-expanded={hostMenuOpen}
          aria-label="选择节点范围"
          onClick={() => {
            setHostMenuOpen((v) => !v);
            setNewMenuOpen(false);
            setHostQuery("");
            setHiddenExpanded(false);
          }}
        >
          <span className="host-dropdown-label">
            <Server
              size={13}
              style={{ flexShrink: 0, color: "var(--metis-text-muted)" }}
            />
            <span className="host-dropdown-name">
              {selectedHost
                ? selectedHost.name
                : `全部节点 (${activeHosts.length})`}
            </span>
          </span>
          <ChevronDown
            size={13}
            style={{ flexShrink: 0, color: "var(--metis-text-muted)" }}
          />
        </button>

        {hostMenuOpen && (
          <div className="popover-menu drop-down" style={{ width: "100%" }}>
            {activeHosts.length > 2 && (
              <div className="host-search-box host-scope-search">
                <Search
                  size={12}
                  style={{ color: "var(--metis-text-muted)", flexShrink: 0 }}
                />
                <input
                  type="text"
                  value={hostQuery}
                  onChange={(e) => setHostQuery(e.target.value)}
                  placeholder="搜索节点…"
                  className="host-search-input"
                  autoFocus
                />
              </div>
            )}
            <button
              type="button"
              className={`popover-item ${hostScope === "all" || !selectedHost ? "active" : ""}`}
              onClick={() => {
                onChangeHostScope("all");
                setHostMenuOpen(false);
              }}
            >
              <span>全部节点</span>
              <span
                className="tnum"
                style={{ color: "var(--metis-text-muted)" }}
              >
                {onlineHosts}/{activeHosts.length}
              </span>
            </button>
            <div className="popover-sep" />
            {filteredHosts.map((host) => (
              <button
                key={host.id}
                type="button"
                className={`popover-item ${hostScope === host.id ? "active" : ""}`}
                onClick={() => {
                  onChangeHostScope(host.id);
                  setHostMenuOpen(false);
                }}
              >
                <span className="menu-item-label">
                  <span
                    className={`status-dot ${hostStatusDotClass(host.status)}`}
                  />
                  <span>{host.name}</span>
                </span>
                <span
                  className="tnum"
                  style={{
                    fontSize: 11,
                    color: isHostConnecting(host.status)
                      ? "var(--metis-status-working)"
                      : host.status === "degraded"
                        ? "var(--metis-status-degraded)"
                        : "var(--metis-text-muted)",
                  }}
                >
                  {host.status !== "online"
                    ? formatHostStatusFull(host.status)
                    : host.pendingCount > 0
                      ? `待处理 ${host.pendingCount}`
                      : host.runningCount > 0
                        ? `运行 ${host.runningCount}`
                        : "在线"}
                </span>
              </button>
            ))}
            {hiddenHosts.length > 0 && (
              <>
                <div className="popover-sep" />
                <button
                  type="button"
                  className="hidden-hosts-toggle"
                  aria-expanded={hiddenExpanded}
                  onClick={() => setHiddenExpanded((v) => !v)}
                >
                  {hiddenExpanded ? (
                    <ChevronDown size={12} />
                  ) : (
                    <ChevronRight size={12} />
                  )}
                  <span>已隐藏 ({hiddenHosts.length})</span>
                </button>
                {hiddenExpanded &&
                  hiddenHosts.map((host) => (
                    <div key={host.id} className="hidden-host-row">
                      <span className="hidden-host-name">{host.name}</span>
                      {onUnhideHost && (
                        <button
                          type="button"
                          className="hidden-host-restore"
                          onClick={() => onUnhideHost(host.id)}
                        >
                          恢复
                        </button>
                      )}
                    </div>
                  ))}
              </>
            )}
          </div>
        )}
      </div>

      <div className="pop-anchor">
        <button
          type="button"
          className="icon-btn new-session-btn host-scope-action"
          aria-expanded={newMenuOpen}
          aria-label={actionMode === "workspace" ? "工作区与新建" : "新建会话"}
          title={
            actionMode === "workspace"
              ? "按项目新建会话或管理工作区"
              : "新建会话"
          }
          onClick={() => {
            setNewMenuOpen((v) => !v);
            setHostMenuOpen(false);
          }}
        >
          {actionMode === "workspace" ? (
            <FolderPlus size={13} />
          ) : (
            <Plus size={14} />
          )}
        </button>

        {newMenuOpen && (
          <div className="popover-menu drop-down align-right">
            <div className="popover-label">新建会话</div>
            {activeHosts.map((host) => {
              const hostProjects = getSelectableProjects(host);
              return hostProjects.length > 0 ? (
                <div key={host.id}>
                  {hostProjects.map((proj) => (
                    <button
                      key={`${host.id}:${proj}`}
                      type="button"
                      className="popover-item"
                      disabled={
                        host.status === "offline" ||
                        isHostConnecting(host.status)
                      }
                      onClick={() => {
                        onCreateSession(host.id, proj);
                        setNewMenuOpen(false);
                      }}
                    >
                      <span>
                        {host.name} / {proj}
                      </span>
                      {host.status !== "online" ? (
                        <span
                          style={{
                            fontSize: 11,
                            color: isHostConnecting(host.status)
                              ? "var(--metis-status-working)"
                              : host.status === "degraded"
                                ? "var(--metis-status-degraded)"
                                : undefined,
                          }}
                        >
                          {formatHostStatusShort(host.status)}
                        </span>
                      ) : null}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="popover-item"
                    disabled={
                      host.status === "offline" ||
                      isHostConnecting(host.status)
                    }
                    onClick={() => handlePickProject(host)}
                  >
                    <span className="menu-item-label">
                      <FolderPlus size={12} />
                      <span>{host.name} · 添加项目文件夹…</span>
                    </span>
                    {host.status !== "online" && host.status !== "offline" && (
                      <span
                        style={{
                          fontSize: 11,
                          color: isHostConnecting(host.status)
                            ? "var(--metis-status-working)"
                            : "var(--metis-status-degraded)",
                        }}
                      >
                        {formatHostStatusShort(host.status)}
                      </span>
                    )}
                  </button>
                </div>
              ) : (
                <button
                  key={`${host.id}:pick`}
                  type="button"
                  className="popover-item"
                  disabled={
                    host.status === "offline" || isHostConnecting(host.status)
                  }
                  onClick={() => handlePickProject(host)}
                >
                  <span className="menu-item-label">
                    <FolderPlus size={12} />
                    <span>{host.name} · 选择项目文件夹开始</span>
                  </span>
                  {host.status !== "online" ? (
                    <span
                      style={{
                        fontSize: 11,
                        color: isHostConnecting(host.status)
                          ? "var(--metis-status-working)"
                          : host.status === "degraded"
                            ? "var(--metis-status-degraded)"
                            : undefined,
                      }}
                    >
                      {formatHostStatusShort(host.status)}
                    </span>
                  ) : null}
                </button>
              );
            })}
            {onManageWorkspaces && (
              <>
                <div className="popover-sep" role="separator" />
                <button
                  type="button"
                  className="popover-item host-manage-workspaces-item"
                  onClick={() => {
                    setNewMenuOpen(false);
                    onManageWorkspaces();
                  }}
                >
                  <span className="menu-item-label">
                    <Folder size={12} />
                    <span>管理工作区…</span>
                  </span>
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {remoteHost && (
        <RemoteDirModal
          nodeId={remoteHost.id}
          hostName={remoteHost.name}
          onSelectPath={(path) => finishAddWorkspace(remoteHost.id, path)}
          onClose={() => setRemoteHost(null)}
        />
      )}
    </div>
  );
}
