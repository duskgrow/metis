import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpCircle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  FileCode2,
  FolderSearch,
  Globe,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import { pathBaseName } from "../bridge/path-utils";
import type {
  AgentSkillDialect,
  DesktopSnapshot,
  MetisRoleSpec,
  MetisShadowedSkill,
  MetisSkillDetail,
  MetisSkillDiagnostic,
  MetisSkillRiskLevel,
  MetisSkillScope,
  MetisSkillSecurityAudit,
  MetisSkillSummary,
  MetisSkillTrustStatus,
  RuntimeLocalSkillCandidate,
  RuntimeSkillInstallPreviewResponse,
  RuntimeSkillInstallTrustSelection,
  RuntimeSkillUpdatePreviewResponse,
  RuntimeSkillUpdateStatusEntry,
} from "../bridge/types";
import { CodeSurface } from "./code-surface/CodeSurface";
import { formatHostStatusShort } from "./host-status-utils";
import {
  AnchoredPopover,
  MetisCheckbox,
  MetisSelect,
  MetisSwitch,
  SegmentedControl,
} from "./primitives/index";

export interface SettingsSkillsTabProps {
  readonly snapshot: DesktopSnapshot;
  readonly nodeId: string;
  readonly onChangeNodeId: (nodeId: string) => void;
}

type RightPaneMode =
  | "detail"
  | "install_source"
  | "install_archive"
  | "discover_local"
  | "install_preview"
  | "update_preview"
  | "editor";

interface RoleChoice {
  readonly id: string;
  readonly label: string;
}

const DEFAULT_ROLE_CHOICES: readonly RoleChoice[] = [
  { id: "orchestrator", label: "任务编排" },
  { id: "worker", label: "执行子代理" },
  { id: "planner", label: "架构规划" },
  { id: "explorer", label: "探索调研" },
  { id: "reviewer", label: "代码审查" },
];

const SKILL_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

const SCOPE_GROUP_ORDER: readonly {
  readonly scope: MetisSkillScope;
  readonly label: string;
}[] = [
  { scope: "workspace", label: "工作区" },
  { scope: "user", label: "全局托管" },
  { scope: "builtin", label: "平台内置" },
];

function formatScopeLabel(scope: MetisSkillScope): string {
  if (scope === "workspace") return "工作区";
  if (scope === "user") return "全局托管";
  return "平台内置";
}

function formatDialectLabel(dialect: AgentSkillDialect): string {
  if (dialect === "claude-code") return "Claude 兼容";
  if (dialect === "codex") return "Codex 兼容";
  if (dialect === "openclaw") return "OpenClaw 兼容";
  return "开放规范";
}

function formatTrustLabel(
  status: MetisSkillTrustStatus,
  scope: MetisSkillScope,
): string {
  if (scope === "builtin") return "内置受信";
  if (status === "trusted") return "已信任";
  if (status === "read_only") return "仅只读";
  if (status === "drifted") return "内容已变更";
  return "未信任";
}

function formatRiskLabel(risk: MetisSkillRiskLevel): string {
  if (risk === "low_risk") return "低风险";
  if (risk === "needs_review") return "需人工复核";
  if (risk === "high_risk") return "高风险";
  return "建议拒绝";
}

function riskBadgeTone(risk: MetisSkillRiskLevel): string {
  if (risk === "low_risk") return "is-safe";
  if (risk === "needs_review") return "is-warn";
  return "is-danger";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function buildRoleChoices(roles: readonly MetisRoleSpec[] | undefined): readonly RoleChoice[] {
  if (!roles || roles.length === 0) return DEFAULT_ROLE_CHOICES;
  const seen = new Set<string>();
  const out: RoleChoice[] = [];
  for (const role of roles) {
    if (!role.id || seen.has(role.id)) continue;
    seen.add(role.id);
    out.push({ id: role.id, label: role.name || role.id });
  }
  return out.length > 0 ? out : DEFAULT_ROLE_CHOICES;
}

function toggleRoleSelection(
  current: readonly string[],
  roleId: string,
  allRoleIds: readonly string[],
): readonly string[] {
  if (roleId === "*") {
    return current.includes("*") ? [allRoleIds[0] ?? "orchestrator"] : ["*"];
  }
  const base = current.includes("*")
    ? allRoleIds.filter((id) => id !== roleId)
    : current.includes(roleId)
      ? current.filter((id) => id !== roleId)
      : [...current, roleId];
  if (base.length === 0) return [roleId];
  return base;
}

function createSkillTemplate(name: string): string {
  const safeName = name.trim() || "my-skill";
  return [
    "---",
    `name: ${safeName}`,
    "description: 在此简要描述该技能的适用场景与核心目标。",
    "---",
    "",
    `# ${safeName}`,
    "",
    "1. 说明触发条件与输入约定。",
    "2. 列出关键执行步骤与输出检查清单。",
    "",
  ].join("\n");
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取归档文件失败"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

function SkillRoleChips({
  allowedRoles,
  roleChoices,
  disabled,
  onChange,
  testIdPrefix,
}: {
  readonly allowedRoles: readonly string[];
  readonly roleChoices: readonly RoleChoice[];
  readonly disabled?: boolean;
  readonly onChange: (next: readonly string[]) => void;
  readonly testIdPrefix: string;
}) {
  const isAll = allowedRoles.includes("*");
  const allIds = useMemo(() => roleChoices.map((r) => r.id), [roleChoices]);
  return (
    <div className="st-skills-role-chips" data-testid={`${testIdPrefix}-role-chips`}>
      <button
        type="button"
        disabled={disabled}
        aria-pressed={isAll}
        className={`st-model-chip st-skills-chip ${isAll ? "active" : ""}`}
        data-testid={`${testIdPrefix}-role-all`}
        onClick={() => onChange(toggleRoleSelection(allowedRoles, "*", allIds))}
      >
        {isAll && <Check size={11} />}
        <span>全部角色</span>
      </button>
      {roleChoices.map((role) => {
        const active = !isAll && allowedRoles.includes(role.id);
        return (
          <button
            key={role.id}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            className={`st-model-chip st-skills-chip ${active ? "active" : ""}`}
            data-testid={`${testIdPrefix}-role-${role.id}`}
            onClick={() => onChange(toggleRoleSelection(allowedRoles, role.id, allIds))}
          >
            {active && <Check size={11} />}
            <span>{role.label}</span>
          </button>
        );
      })}
    </div>
  );
}

function SkillAuditSummaryCard({
  audit,
  defaultExpandedDetails = false,
}: {
  readonly audit: MetisSkillSecurityAudit;
  readonly defaultExpandedDetails?: boolean;
}) {
  const [scriptsOpen, setScriptsOpen] = useState(
    defaultExpandedDetails && (audit.scripts.length > 0 || audit.inlineCommands.length > 0),
  );
  const [findingsOpen, setFindingsOpen] = useState(
    defaultExpandedDetails &&
      (audit.riskFindings.length > 0 || audit.stegoFindings.length > 0),
  );

  const llm = audit.llmAudit;
  const totalExecCount = audit.scripts.length + audit.inlineCommands.length;
  const totalRiskCount =
    audit.riskFindings.length +
    audit.stegoFindings.length +
    (llm?.findings?.length ?? 0);

  return (
    <div className="st-skills-audit-card" data-testid="skill-audit-card">
      <div className="st-skills-audit-head">
        <div className="st-skills-audit-title">
          {audit.finalRisk === "low_risk" ? (
            <ShieldCheck size={14} className="st-skills-icon-safe" />
          ) : (
            <ShieldAlert size={14} className="st-skills-icon-warn" />
          )}
          <span>安全审查摘要</span>
        </div>
        <div className="st-skills-audit-badges">
          <span className={`st-skills-badge ${riskBadgeTone(audit.finalRisk)}`}>
            {formatRiskLabel(audit.finalRisk)}
          </span>
          <span className="st-skills-badge is-neutral">
            {audit.coverage === "full" ? "全量审查" : "部分覆盖"}
          </span>
          {llm?.status === "completed" && llm.claimedVsActualMatch !== undefined && (
            <span
              className={`st-skills-badge ${
                llm.claimedVsActualMatch ? "is-safe" : "is-danger"
              }`}
            >
              {llm.claimedVsActualMatch ? "声称与实际一致" : "存在行为偏差"}
            </span>
          )}
        </div>
      </div>

      {llm?.status === "completed" && llm.summary ? (
        <p className="st-skills-audit-summary">{llm.summary}</p>
      ) : (
        <p className="st-skills-audit-summary is-muted">
          {llm?.reason
            ? `模型审查暂不可用（${llm.reason}），当前评级基于静态规则扫描结果。`
            : "当前结论基于确定性静态扫描结果，未包含额外模型语义审查。"}
        </p>
      )}

      {llm?.promptInjectionDetected && (
        <div className="st-skills-alert is-danger" role="alert">
          <AlertTriangle size={13} />
          <span>
            检测到疑似提示词注入或诱导绕过指令，请谨慎审阅后再决定是否保留或信任。
          </span>
        </div>
      )}

      {audit.hasHooks && (
        <div className="st-skills-alert is-warn" role="status">
          <AlertTriangle size={13} />
          <span>
            {audit.hooksWarning ||
              "此技能声明了第三方钩子配置，Metis 已自动忽略，不会接入宿主钩子链。"}
          </span>
        </div>
      )}

      {audit.coverage === "partial" && (
        <div className="st-skills-alert is-warn" role="status">
          <AlertTriangle size={13} />
          <span>
            部分超大或二进制文件未纳入全文审查，系统已自动提高风险等级并取消默认信任。
          </span>
        </div>
      )}

      {llm?.capabilitiesObserved && llm.capabilitiesObserved.length > 0 && (
        <div className="st-skills-kv-line">
          <span className="st-skills-kv-key">观察能力</span>
          <div className="st-skills-tag-row">
            {llm.capabilitiesObserved.map((cap) => (
              <span key={cap} className="st-skills-mini-tag">
                {cap}
              </span>
            ))}
          </div>
        </div>
      )}

      {llm?.discrepancies && llm.discrepancies.length > 0 && (
        <div className="st-skills-alert is-danger">
          <AlertTriangle size={13} />
          <span>行为偏差：{llm.discrepancies.join("；")}</span>
        </div>
      )}

      {(audit.declaredRequirements.compatibility ||
        (audit.declaredRequirements.bins && audit.declaredRequirements.bins.length > 0) ||
        (audit.declaredRequirements.env && audit.declaredRequirements.env.length > 0)) && (
        <div className="st-skills-kv-line">
          <span className="st-skills-kv-key">运行依赖</span>
          <div className="st-skills-tag-row">
            {audit.declaredRequirements.compatibility && (
              <span className="st-skills-mini-tag">
                {audit.declaredRequirements.compatibility}
              </span>
            )}
            {audit.declaredRequirements.bins?.map((b) => (
              <span key={`bin:${b}`} className="st-skills-mini-tag mono">
                bin:{b}
              </span>
            ))}
            {audit.declaredRequirements.env?.map((e) => (
              <span key={`env:${e}`} className="st-skills-mini-tag mono">
                env:{e}
              </span>
            ))}
          </div>
        </div>
      )}

      {totalExecCount > 0 && (
        <div className="st-skills-disclosure">
          <button
            type="button"
            className="st-hidden-toggle"
            aria-expanded={scriptsOpen}
            onClick={() => setScriptsOpen((v) => !v)}
          >
            {scriptsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span>
              内含脚本与行内命令 ({audit.scripts.length} 个脚本 / {audit.inlineCommands.length} 条行内命令)
            </span>
          </button>
          {scriptsOpen && (
            <div className="st-skills-disclosure-body">
              {audit.scripts.map((sc) => (
                <div key={sc.relativePath} className="st-skills-script-item">
                  <div className="st-skills-script-head">
                    <code className="mono">{sc.relativePath}</code>
                    <span className="st-muted tnum">
                      {formatBytes(sc.bytes)} · {sc.sha256.slice(0, 12)}
                    </span>
                  </div>
                  {sc.preview && (
                    <pre className="st-skills-pre mono">{sc.preview}</pre>
                  )}
                </div>
              ))}
              {audit.inlineCommands.map((cmd, idx) => (
                <div key={`${cmd.line}-${idx}`} className="st-skills-script-item">
                  <div className="st-skills-script-head">
                    <span className="st-muted tnum">SKILL.md 第 {cmd.line} 行</span>
                  </div>
                  <pre className="st-skills-pre mono">{cmd.command}</pre>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {totalRiskCount > 0 && (
        <div className="st-skills-disclosure">
          <button
            type="button"
            className="st-hidden-toggle"
            aria-expanded={findingsOpen}
            onClick={() => setFindingsOpen((v) => !v)}
          >
            {findingsOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span>风险与异常发现 ({totalRiskCount})</span>
          </button>
          {findingsOpen && (
            <div className="st-skills-disclosure-body">
              {audit.stegoFindings.map((sf, idx) => (
                <div key={`stego-${idx}`} className="st-skills-finding-row">
                  <span className="st-skills-badge is-danger">隐写异常</span>
                  <code className="mono st-skills-finding-loc">
                    {sf.file}:{sf.line}
                  </code>
                  <span className="st-skills-finding-msg">{sf.kind}</span>
                </div>
              ))}
              {audit.riskFindings.map((rf, idx) => (
                <div key={`rf-${idx}`} className="st-skills-finding-row">
                  <span
                    className={`st-skills-badge ${
                      rf.severity === "high"
                        ? "is-danger"
                        : rf.severity === "medium"
                          ? "is-warn"
                          : "is-neutral"
                    }`}
                  >
                    {rf.severity === "high"
                      ? "高危"
                      : rf.severity === "medium"
                        ? "关注"
                        : "提示"}
                  </span>
                  <code className="mono st-skills-finding-loc">
                    {rf.file}
                    {rf.line ? `:${rf.line}` : rf.lineRange ? `:${rf.lineRange}` : ""}
                  </code>
                  <span className="st-skills-finding-msg">{rf.message}</span>
                </div>
              ))}
              {llm?.findings?.map((lf, idx) => (
                <div key={`lf-${idx}`} className="st-skills-finding-row">
                  <span
                    className={`st-skills-badge ${
                      lf.severity === "high"
                        ? "is-danger"
                        : lf.severity === "medium"
                          ? "is-warn"
                          : "is-neutral"
                    }`}
                  >
                    模型复核
                  </span>
                  <code className="mono st-skills-finding-loc">
                    {lf.file}
                    {lf.lineRange ? `:${lf.lineRange}` : ""}
                  </code>
                  <span className="st-skills-finding-msg">{lf.explanation}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function SettingsSkillsTab({
  snapshot,
  nodeId,
  onChangeNodeId,
}: SettingsSkillsTabProps) {
  const { bridge } = useMetisBridge();
  const host = snapshot.hosts.find((h) => h.id === nodeId);
  const hostOffline = Boolean(host && host.status !== "online");
  const roleChoices = useMemo(
    () => buildRoleChoices(snapshot.rolesByNode?.[nodeId]),
    [snapshot.rolesByNode, nodeId],
  );

  // Determine workspaces for current node and default active cwd
  const nodeWorkspaces = useMemo<readonly { readonly path: string; readonly name: string }[]>(() => {
    const entries = host?.workspaceEntries ?? [];
    if (entries.length > 0) {
      return entries.map((entry) => ({
        path: entry.cwd,
        name: entry.project || pathBaseName(entry.cwd) || entry.cwd,
      }));
    }
    return (host?.projects ?? []).map((p) => ({
      path: p,
      name: pathBaseName(p) || p,
    }));
  }, [host]);
  const activeSessionCwd = useMemo(() => {
    if (snapshot.activeWorkspace?.hostId === nodeId && snapshot.activeWorkspace.cwd) {
      return snapshot.activeWorkspace.cwd;
    }
    const activeSession = snapshot.sessions.find(
      (s) => s.id === snapshot.activeSessionId && s.hostId === nodeId,
    );
    if (activeSession?.cwd) return activeSession.cwd;
    return nodeWorkspaces[0]?.path ?? "";
  }, [snapshot.activeWorkspace, snapshot.sessions, snapshot.activeSessionId, nodeWorkspaces, nodeId]);

  const [selectedCwd, setSelectedCwd] = useState<string>(activeSessionCwd);
  useEffect(() => {
    setSelectedCwd(activeSessionCwd);
  }, [activeSessionCwd, nodeId]);

  const effectiveCwd = selectedCwd.trim() || undefined;

  // Master list state
  const [loadingList, setLoadingList] = useState(false);
  const [supported, setSupported] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [skills, setSkills] = useState<readonly MetisSkillSummary[]>([]);
  const [shadowed, setShadowed] = useState<readonly MetisShadowedSkill[]>([]);
  const [listDiagnostics, setListDiagnostics] = useState<readonly MetisSkillDiagnostic[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedSkillName, setSelectedSkillName] = useState<string | null>(null);
  const [mobileShowDetail, setMobileShowDetail] = useState(false);
  const [shadowedOpen, setShadowedOpen] = useState(false);

  // Detail state
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detail, setDetail] = useState<MetisSkillDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [markdownOpen, setMarkdownOpen] = useState(false);
  const [resourcesOpen, setResourcesOpen] = useState(false);

  // Right-pane workflow state (zero nested modals)
  const [rightMode, setRightMode] = useState<RightPaneMode>("detail");
  const [busyMessage, setBusyMessage] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmDeleteName, setConfirmDeleteName] = useState<string | null>(null);
  const cancelDeleteBtnRef = useRef<HTMLButtonElement | null>(null);

  // Install popover
  const [installMenuOpen, setInstallMenuOpen] = useState(false);
  const installBtnRef = useRef<HTMLButtonElement | null>(null);

  // Install source / archive
  const [sourceInput, setSourceInput] = useState("");
  const [installTargetScope, setInstallTargetScope] = useState<"user" | "workspace">("user");
  const [archiveFile, setArchiveFile] = useState<File | null>(null);
  const archiveInputRef = useRef<HTMLInputElement | null>(null);

  // Local discovery
  const [includeNodeModules, setIncludeNodeModules] = useState(true);
  const [discoveringLocal, setDiscoveringLocal] = useState(false);
  const [localCandidates, setLocalCandidates] = useState<readonly RuntimeLocalSkillCandidate[]>([]);
  const [scannedRoots, setScannedRoots] = useState<readonly string[]>([]);
  const [selectedLocalPaths, setSelectedLocalPaths] = useState<readonly string[]>([]);

  // Install preview
  const [installPreview, setInstallPreview] =
    useState<RuntimeSkillInstallPreviewResponse | null>(null);
  const [selectedInstallNames, setSelectedInstallNames] = useState<readonly string[]>([]);
  const [installTrustMap, setInstallTrustMap] = useState<
    Record<string, RuntimeSkillInstallTrustSelection>
  >({});

  // Updates
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updateMap, setUpdateMap] = useState<Record<string, RuntimeSkillUpdateStatusEntry>>({});
  const [updatePreview, setUpdatePreview] =
    useState<RuntimeSkillUpdatePreviewResponse | null>(null);
  const [updateTrustChecked, setUpdateTrustChecked] = useState(false);
  const [updateOverwriteLocal, setUpdateOverwriteLocal] = useState(false);

  // Editor (create / edit user skill)
  const [editorIsCreate, setEditorIsCreate] = useState(false);
  const [editorName, setEditorName] = useState("");
  const [editorContent, setEditorContent] = useState("");
  const [editorRoles, setEditorRoles] = useState<readonly string[]>(["*"]);
  const [editorTrust, setEditorTrust] = useState(true);

  const feedbackTimerRef = useRef<number | null>(null);
  const flashFeedback = useCallback((ok: boolean, text: string) => {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    setFeedback({ ok, text });
    if (ok) {
      feedbackTimerRef.current = window.setTimeout(() => {
        feedbackTimerRef.current = null;
        setFeedback(null);
      }, 2800);
    }
  }, []);

  useEffect(
    () => () => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (confirmDeleteName) {
      cancelDeleteBtnRef.current?.focus();
    }
  }, [confirmDeleteName]);

  const loadSkillsList = useCallback(
    async (preferSelectName?: string | null) => {
      if (hostOffline || !bridge.listSkills) {
        setLoadingList(false);
        return;
      }
      setLoadingList(true);
      setListError(null);
      try {
        const res = await bridge.listSkills(nodeId, {
          cwd: effectiveCwd,
          includeDisabled: true,
        });
        setSupported(res.supported !== false);
        if (!res.ok) {
          setListError(res.error ?? "读取技能列表失败");
          setSkills([]);
          return;
        }
        setSkills(res.skills);
        setShadowed(res.shadowed ?? []);
        setListDiagnostics(res.diagnostics ?? []);
        setSelectedSkillName((prev) => {
          const target = preferSelectName !== undefined ? preferSelectName : prev;
          if (target && res.skills.some((s) => s.name === target)) return target;
          return res.skills[0]?.name ?? null;
        });
      } catch (err) {
        setListError(err instanceof Error ? err.message : "读取技能列表失败");
      } finally {
        setLoadingList(false);
      }
    },
    [bridge, nodeId, effectiveCwd, hostOffline],
  );

  useEffect(() => {
    setRightMode("detail");
    setConfirmDeleteName(null);
    setFeedback(null);
    setUpdateMap({});
    void loadSkillsList(undefined);
  }, [loadSkillsList]);

  const loadSkillDetail = useCallback(
    async (skillName: string | null) => {
      if (!skillName || hostOffline || !supported || !bridge.getSkill) {
        setDetail(null);
        setDetailError(null);
        return;
      }
      setLoadingDetail(true);
      setDetailError(null);
      try {
        const res = await bridge.getSkill(nodeId, {
          name: skillName,
          cwd: effectiveCwd,
        });
        if (!res.ok || !res.skill) {
          setDetailError(res.error ?? "加载技能详情失败");
          setDetail(null);
          return;
        }
        setDetail(res.skill);
      } catch (err) {
        setDetailError(err instanceof Error ? err.message : "加载技能详情失败");
        setDetail(null);
      } finally {
        setLoadingDetail(false);
      }
    },
    [bridge, nodeId, effectiveCwd, hostOffline, supported],
  );

  useEffect(() => {
    setConfirmDeleteName(null);
    setMarkdownOpen(false);
    setResourcesOpen(false);
    void loadSkillDetail(selectedSkillName);
  }, [loadSkillDetail, selectedSkillName]);

  const filteredSkills = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q),
    );
  }, [skills, searchQuery]);

  const groupedSkills = useMemo(
    () =>
      SCOPE_GROUP_ORDER.map((group) => ({
        ...group,
        items: filteredSkills.filter((s) => s.scope === group.scope),
      })).filter((g) => g.items.length > 0),
    [filteredSkills],
  );

  const readOnly = hostOffline || !supported;

  const handleToggleEnabled = async (skill: MetisSkillSummary, nextEnabled: boolean) => {
    if (readOnly || !bridge.mutateSkill) return;
    setSkills((prev) =>
      prev.map((item) =>
        item.name === skill.name ? { ...item, enabled: nextEnabled } : item,
      ),
    );
    const res = await bridge.mutateSkill(nodeId, {
      action: "set_enabled",
      name: skill.name,
      enabled: nextEnabled,
      cwd: effectiveCwd,
    });
    if (!res.ok) {
      flashFeedback(false, res.error ?? "更新技能启用状态失败");
      await loadSkillsList(selectedSkillName);
      return;
    }
    if (res.skill && detail?.name === skill.name) {
      setDetail(res.skill);
    }
    flashFeedback(true, nextEnabled ? `已启用 ${skill.name}` : `已停用 ${skill.name}`);
  };

  const handleChangeRoles = async (nextRoles: readonly string[]) => {
    if (readOnly || !detail || !bridge.mutateSkill) return;
    const prevDetail = detail;
    setDetail({ ...detail, allowedRoles: nextRoles, hasExplicitRoleScope: true });
    const res = await bridge.mutateSkill(nodeId, {
      action: "set_role_scope",
      name: detail.name,
      allowedRoles: nextRoles,
      cwd: effectiveCwd,
    });
    if (!res.ok || !res.skill) {
      setDetail(prevDetail);
      flashFeedback(false, res.error ?? "更新适用角色失败");
      return;
    }
    setDetail(res.skill);
    setSkills((prev) =>
      prev.map((item) =>
        item.name === res.skill!.name
          ? {
              ...item,
              allowedRoles: res.skill!.allowedRoles,
              hasExplicitRoleScope: res.skill!.hasExplicitRoleScope,
            }
          : item,
      ),
    );
    flashFeedback(true, "已更新适用角色范围");
  };

  const handleChangeTrust = async (nextVal: string) => {
    if (readOnly || !detail || detail.scope === "builtin" || !bridge.mutateSkill) return;
    if (nextVal !== "trusted" && nextVal !== "read_only" && nextVal !== "revoke") return;
    setBusyMessage("正在更新信任状态…");
    try {
      const res = await bridge.mutateSkill(nodeId, {
        action: "set_trust",
        name: detail.name,
        trustLevel: nextVal,
        expectedContentHash: detail.contentHash,
        cwd: effectiveCwd,
      });
      if (!res.ok || !res.skill) {
        flashFeedback(false, res.error ?? "更新信任状态失败");
        return;
      }
      setDetail(res.skill);
      setSkills((prev) =>
        prev.map((item) =>
          item.name === res.skill!.name
            ? {
                ...item,
                trustStatus: res.skill!.trustStatus,
                trustDrifted: res.skill!.trustDrifted,
              }
            : item,
        ),
      );
      flashFeedback(true, "已更新技能信任状态");
    } finally {
      setBusyMessage(null);
    }
  };

  const handleReAudit = async () => {
    if (readOnly || !detail || !bridge.auditSkill) return;
    setBusyMessage("正在重新执行静态扫描与模型审查…");
    try {
      const res = await bridge.auditSkill(nodeId, {
        name: detail.name,
        cwd: effectiveCwd,
      });
      if (!res.ok || !res.audit) {
        flashFeedback(false, res.error ?? "安全审查失败");
        return;
      }
      setDetail({ ...detail, audit: res.audit });
      flashFeedback(true, "已完成最新安全审查");
    } finally {
      setBusyMessage(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (readOnly || !detail || !detail.deletable || !bridge.deleteSkill) return;
    setBusyMessage(`正在删除 ${detail.name}…`);
    try {
      const res = await bridge.deleteSkill(nodeId, {
        name: detail.name,
        cwd: effectiveCwd,
      });
      if (!res.ok) {
        flashFeedback(false, res.error ?? "删除技能失败");
        return;
      }
      setConfirmDeleteName(null);
      flashFeedback(true, `已删除技能 ${detail.name}`);
      await loadSkillsList(null);
    } finally {
      setBusyMessage(null);
    }
  };

  const handleCheckUpdates = async () => {
    if (readOnly || checkingUpdates || !bridge.checkSkillUpdates) return;
    setCheckingUpdates(true);
    try {
      const res = await bridge.checkSkillUpdates(nodeId, { cwd: effectiveCwd });
      if (!res.ok) {
        flashFeedback(false, res.error ?? "检查更新失败");
        return;
      }
      const nextMap: Record<string, RuntimeSkillUpdateStatusEntry> = {};
      let availableCount = 0;
      for (const entry of res.entries) {
        nextMap[entry.name] = entry;
        if (entry.updateAvailable) availableCount += 1;
      }
      setUpdateMap(nextMap);
      setSkills((prev) =>
        prev.map((item) => {
          const st = nextMap[item.name];
          if (!st) return item;
          return {
            ...item,
            updateAvailable: st.updateAvailable,
            latestRevision: st.latestRevision,
          };
        }),
      );
      flashFeedback(
        true,
        availableCount > 0
          ? `发现 ${availableCount} 个技能可更新`
          : "所有受管技能均已是最新版本",
      );
    } finally {
      setCheckingUpdates(false);
    }
  };

  const enterInstallPreview = (data: RuntimeSkillInstallPreviewResponse) => {
    setInstallPreview(data);
    setSelectedInstallNames(data.candidates.map((c) => c.name));
    const trustInit: Record<string, RuntimeSkillInstallTrustSelection> = {};
    for (const c of data.candidates) {
      trustInit[c.name] = {
        trustLevel: c.audit.defaultTrustRecommended ? "trusted" : "read_only",
        expectedContentHash: c.audit.contentHash,
        allowedRoles: [...c.defaultAllowedRoles],
      };
    }
    setInstallTrustMap(trustInit);
    setRightMode("install_preview");
    setMobileShowDetail(true);
  };

  const handlePreviewSourceInstall = async () => {
    if (readOnly || !bridge.previewInstallSkill) return;
    const src = sourceInput.trim();
    if (!src) {
      flashFeedback(false, "请输入 GitHub 仓库、npm 包名或 HTTPS 技能地址");
      return;
    }
    setBusyMessage("正在拉取技能并执行安全预检…");
    try {
      const res = await bridge.previewInstallSkill(nodeId, {
        phase: "preview",
        source: src,
        cwd: effectiveCwd,
      });
      if (!res.ok || !res.data) {
        flashFeedback(false, res.error ?? "技能安装预检失败");
        return;
      }
      enterInstallPreview(res.data);
    } finally {
      setBusyMessage(null);
    }
  };

  const handlePreviewArchiveInstall = async () => {
    if (readOnly || !bridge.previewInstallSkill || !archiveFile) {
      flashFeedback(false, "请先选择 .skill、.zip 或 .tar.gz 归档文件");
      return;
    }
    setBusyMessage("正在解压归档并执行安全预检…");
    try {
      const archiveBase64 = await fileToBase64(archiveFile);
      const res = await bridge.previewInstallSkill(nodeId, {
        phase: "preview",
        archiveBase64,
        archiveFilename: archiveFile.name,
        cwd: effectiveCwd,
      });
      if (!res.ok || !res.data) {
        flashFeedback(false, res.error ?? "归档安全预检失败");
        return;
      }
      enterInstallPreview(res.data);
    } catch (err) {
      flashFeedback(false, err instanceof Error ? err.message : "读取归档失败");
    } finally {
      setBusyMessage(null);
    }
  };

  const runDiscoverLocal = useCallback(
    async (withNodeModules: boolean) => {
      if (readOnly || !bridge.discoverLocalSkills) return;
      setDiscoveringLocal(true);
      try {
        const res = await bridge.discoverLocalSkills(nodeId, {
          cwd: effectiveCwd,
          includeNodeModules: withNodeModules,
        });
        if (!res.ok) {
          flashFeedback(false, res.error ?? "扫描本机技能失败");
          return;
        }
        setLocalCandidates(res.candidates);
        setScannedRoots(res.scannedRoots);
        setSelectedLocalPaths(
          res.candidates.filter((c) => !c.alreadyInstalled).map((c) => c.path),
        );
      } finally {
        setDiscoveringLocal(false);
      }
    },
    [bridge, nodeId, effectiveCwd, readOnly, flashFeedback],
  );

  const handlePreviewLocalImport = async () => {
    if (readOnly || !bridge.previewInstallSkill || selectedLocalPaths.length === 0) {
      flashFeedback(false, "请至少勾选 1 个待导入技能");
      return;
    }
    setBusyMessage("正在对已选本机技能执行安全预检…");
    try {
      const res = await bridge.previewInstallSkill(nodeId, {
        phase: "preview",
        localPaths: selectedLocalPaths,
        cwd: effectiveCwd,
      });
      if (!res.ok || !res.data) {
        flashFeedback(false, res.error ?? "本机技能预检失败");
        return;
      }
      enterInstallPreview(res.data);
    } finally {
      setBusyMessage(null);
    }
  };

  const handleApplyInstall = async () => {
    if (
      readOnly ||
      !bridge.applyInstallSkill ||
      !installPreview ||
      selectedInstallNames.length === 0
    ) {
      return;
    }
    setBusyMessage("正在写入受管目录并钉死安全哈希…");
    try {
      const filteredTrust: Record<string, RuntimeSkillInstallTrustSelection> = {};
      for (const name of selectedInstallNames) {
        if (installTrustMap[name]) filteredTrust[name] = installTrustMap[name]!;
      }
      const res = await bridge.applyInstallSkill(nodeId, {
        phase: "apply",
        stageId: installPreview.stageId,
        selectedNames: selectedInstallNames,
        targetScope: effectiveCwd ? installTargetScope : "user",
        cwd: effectiveCwd,
        trustSelection: filteredTrust,
      });
      if (!res.ok) {
        flashFeedback(false, res.error ?? "安装技能失败");
        return;
      }
      const firstInstalled = res.installed?.[0]?.name ?? selectedInstallNames[0] ?? null;
      setInstallPreview(null);
      setRightMode("detail");
      flashFeedback(true, `已成功安装 ${selectedInstallNames.length} 个技能`);
      await loadSkillsList(firstInstalled);
    } finally {
      setBusyMessage(null);
    }
  };

  const handleOpenUpdatePreview = async (skillName: string) => {
    if (readOnly || !bridge.previewSkillUpdate) return;
    setBusyMessage("正在拉取上游版本并生成差异审查…");
    try {
      const res = await bridge.previewSkillUpdate(nodeId, {
        phase: "preview",
        name: skillName,
        cwd: effectiveCwd,
      });
      if (!res.ok || !res.data) {
        flashFeedback(false, res.error ?? "拉取更新预览失败");
        return;
      }
      setUpdatePreview(res.data);
      setUpdateTrustChecked(
        res.data.audit.defaultTrustRecommended &&
          res.data.newScriptsAdded.length === 0 &&
          res.data.newRisksAdded === 0,
      );
      setUpdateOverwriteLocal(false);
      setRightMode("update_preview");
      setMobileShowDetail(true);
    } finally {
      setBusyMessage(null);
    }
  };

  const handleApplyUpdate = async () => {
    if (readOnly || !bridge.applySkillUpdate || !updatePreview) return;
    if (updatePreview.locallyModified && !updateOverwriteLocal) {
      flashFeedback(false, "检测到本地修改，请先勾选「覆盖本地修改」后再应用更新");
      return;
    }
    setBusyMessage("正在原子替换技能并更新锁文件…");
    try {
      const res = await bridge.applySkillUpdate(nodeId, {
        phase: "apply",
        stageId: updatePreview.stageId,
        name: updatePreview.name,
        expectedNewContentHash: updatePreview.newContentHash,
        trustLevel: updateTrustChecked ? "trusted" : "read_only",
        overwriteLocalChanges: updatePreview.locallyModified ? updateOverwriteLocal : undefined,
        cwd: effectiveCwd,
      });
      if (!res.ok || !res.skill) {
        flashFeedback(false, res.error ?? "应用更新失败");
        return;
      }
      setDetail(res.skill);
      setUpdatePreview(null);
      setRightMode("detail");
      setUpdateMap((prev) => {
        const next = { ...prev };
        delete next[res.skill!.name];
        return next;
      });
      flashFeedback(true, `已将 ${res.skill.name} 更新至最新版本`);
      await loadSkillsList(res.skill.name);
    } finally {
      setBusyMessage(null);
    }
  };

  const handleSaveEditor = async () => {
    if (readOnly || !bridge.mutateSkill) return;
    const cleanName = editorName.trim().toLowerCase();
    if (!SKILL_NAME_RE.test(cleanName)) {
      flashFeedback(
        false,
        "技能名称需为小写字母或数字开头，仅允许小写字母、数字和单个连字符（最长 64 位）",
      );
      return;
    }
    if (!editorContent.trim()) {
      flashFeedback(false, "请填写 SKILL.md 内容");
      return;
    }
    setBusyMessage("正在校验并保存技能…");
    try {
      const res = await bridge.mutateSkill(nodeId, {
        action: "upsert",
        name: cleanName,
        content: editorContent,
        allowedRoles: editorRoles,
        trustCurrentVersion: editorTrust,
        cwd: effectiveCwd,
      });
      if (!res.ok || !res.skill) {
        flashFeedback(false, res.error ?? "保存技能失败");
        return;
      }
      setDetail(res.skill);
      setRightMode("detail");
      flashFeedback(true, editorIsCreate ? `已创建技能 ${cleanName}` : `已保存 ${cleanName}`);
      await loadSkillsList(res.skill.name);
    } finally {
      setBusyMessage(null);
    }
  };

  const openEditorForCreate = () => {
    setInstallMenuOpen(false);
    setEditorIsCreate(true);
    setEditorName("");
    setEditorContent(createSkillTemplate("my-skill"));
    setEditorRoles(["*"]);
    setEditorTrust(true);
    setRightMode("editor");
    setMobileShowDetail(true);
  };

  const openEditorForEdit = (skill: MetisSkillDetail) => {
    setEditorIsCreate(false);
    setEditorName(skill.name);
    setEditorContent(skill.rawMarkdown);
    setEditorRoles([...skill.allowedRoles]);
    setEditorTrust(skill.trustStatus === "trusted");
    setRightMode("editor");
    setMobileShowDetail(true);
  };

  const selectedSummary = useMemo(
    () => skills.find((s) => s.name === selectedSkillName) ?? null,
    [skills, selectedSkillName],
  );
  const selectedUpdateEntry = selectedSkillName ? updateMap[selectedSkillName] : undefined;
  const hasUpdateForSelected = Boolean(
    selectedUpdateEntry?.updateAvailable ||
      selectedSummary?.updateAvailable ||
      detail?.updateAvailable,
  );

  const scopeOptions = useMemo(
    () => [
      { value: "user" as const, label: "全局托管" },
      {
        value: "workspace" as const,
        label: "当前工作区",
        disabled: !effectiveCwd,
        title: effectiveCwd ? effectiveCwd : "当前未选择工作区",
      },
    ],
    [effectiveCwd],
  );

  const trustSelectValue =
    detail?.trustStatus === "trusted"
      ? "trusted"
      : detail?.trustStatus === "read_only"
        ? "read_only"
        : "revoke";

  return (
    <div className="st-skills-root" data-testid="settings-skills-tab">
      {(snapshot.hosts.length > 1 || nodeWorkspaces.length > 0) && (
        <div className="st-skills-context-bar">
          {snapshot.hosts.length > 1 && (
            <div className="st-skills-context-field">
              <span className="st-skills-context-label">节点</span>
              <MetisSelect
                className="st-select"
                aria-label="技能管理目标节点"
                size="sm"
                value={nodeId}
                options={snapshot.hosts.map((h) => ({
                  value: h.id,
                  label: `${h.name} (${formatHostStatusShort(h.status)})`,
                }))}
                onChange={(nextNodeId) => onChangeNodeId(nextNodeId)}
              />
            </div>
          )}
          {nodeWorkspaces.length > 0 && (
            <div className="st-skills-context-field is-grow">
              <span className="st-skills-context-label">工作区</span>
              <MetisSelect
                className="st-select st-field-grow"
                aria-label="技能管理工作区"
                size="sm"
                value={selectedCwd}
                options={[
                  ...nodeWorkspaces.map((w) => ({
                    value: w.path,
                    label: `${w.name} (${w.path})`,
                  })),
                  { value: "", label: "仅查看全局与内置技能" },
                ]}
                onChange={(nextCwd) => setSelectedCwd(nextCwd)}
              />
            </div>
          )}
        </div>
      )}

      {hostOffline && (
        <div className="st-hint-banner" role="status">
          当前节点处于离线状态，恢复连接后可查看和管理技能。
        </div>
      )}

      {!hostOffline && !supported && (
        <div className="st-hint-banner" role="status">
          当前远端节点版本过旧，暂不支持统一技能管理接口。
        </div>
      )}

      {feedback && (
        <div
          className={`st-skills-toast ${feedback.ok ? "is-ok" : "is-error"}`}
          role={feedback.ok ? "status" : "alert"}
        >
          <span>{feedback.text}</span>
        </div>
      )}

      {busyMessage && (
        <div className="st-skills-busy-bar" role="status">
          <RefreshCw size={12} className="spin" />
          <span>{busyMessage}</span>
        </div>
      )}

      <div
        className={`st-skills-split ${mobileShowDetail ? "is-mobile-detail" : ""}`}
      >
        {/* Left Master Pane */}
        <aside className="st-skills-master" aria-label="技能列表">
          <div className="st-skills-master-tools">
            <div className="st-skills-search-wrap">
              <Search size={12} className="st-skills-search-icon" aria-hidden="true" />
              <input
                type="text"
                className="st-input st-skills-search"
                value={searchQuery}
                placeholder="筛选技能…"
                aria-label="筛选技能"
                data-testid="skills-search-input"
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
            <div className="st-skills-master-actions">
              <button
                ref={installBtnRef}
                type="button"
                disabled={readOnly}
                className="btn-primary st-btn-sm st-skills-action-btn"
                data-testid="skills-install-menu-btn"
                aria-expanded={installMenuOpen}
                onClick={() => setInstallMenuOpen((v) => !v)}
              >
                <Plus size={12} />
                <span>安装</span>
                <ChevronDown size={11} />
              </button>
              <AnchoredPopover
                open={installMenuOpen}
                onClose={() => setInstallMenuOpen(false)}
                anchorRef={installBtnRef}
                placement="down"
                align="start"
                minWidth={210}
                className="st-skills-popover"
                role="menu"
                ariaLabel="安装与新建技能选项"
                testId="skills-install-popover"
              >
                <button
                  type="button"
                  role="menuitem"
                  className="st-skills-menu-item"
                  data-testid="skills-menu-install-source"
                  onClick={() => {
                    setInstallMenuOpen(false);
                    setRightMode("install_source");
                    setMobileShowDetail(true);
                  }}
                >
                  <Globe size={13} />
                  <span>从 GitHub / npm / 网址安装</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="st-skills-menu-item"
                  data-testid="skills-menu-install-archive"
                  onClick={() => {
                    setInstallMenuOpen(false);
                    setRightMode("install_archive");
                    setMobileShowDetail(true);
                  }}
                >
                  <Upload size={13} />
                  <span>上传 .skill / .zip 归档</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="st-skills-menu-item"
                  data-testid="skills-menu-discover-local"
                  onClick={() => {
                    setInstallMenuOpen(false);
                    setRightMode("discover_local");
                    setMobileShowDetail(true);
                    void runDiscoverLocal(includeNodeModules);
                  }}
                >
                  <FolderSearch size={13} />
                  <span>扫描本机 / 依赖导入</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="st-skills-menu-item"
                  data-testid="skills-menu-create-custom"
                  onClick={openEditorForCreate}
                >
                  <FileCode2 size={13} />
                  <span>新建自定义技能</span>
                </button>
              </AnchoredPopover>

              <button
                type="button"
                disabled={readOnly || checkingUpdates}
                className="btn-secondary st-btn-sm st-skills-action-btn"
                data-testid="skills-check-updates-btn"
                title="检查受管技能是否有上游更新"
                onClick={() => void handleCheckUpdates()}
              >
                <RefreshCw size={12} className={checkingUpdates ? "spin" : ""} />
                <span>检查更新</span>
              </button>
            </div>
          </div>

          <div className="st-skills-list" data-testid="skills-master-list">
            {listError && (
              <div className="st-error" role="alert">
                {listError}
              </div>
            )}
            {loadingList && skills.length === 0 ? (
              <div className="st-skills-empty">正在读取技能列表…</div>
            ) : groupedSkills.length === 0 ? (
              <div className="st-skills-empty">
                {searchQuery.trim()
                  ? "未找到匹配的技能。"
                  : "当前范围内暂无可用技能，可点击上方「安装」添加。"}
              </div>
            ) : (
              groupedSkills.map((group) => (
                <div key={group.scope} className="st-skills-group">
                  <div className="st-skills-group-title tnum">
                    <span>{group.label}</span>
                    <span>{group.items.length}</span>
                  </div>
                  {group.items.map((skill) => {
                    const isSelected =
                      rightMode === "detail" && selectedSkillName === skill.name;
                    const hasUpdate = Boolean(
                      updateMap[skill.name]?.updateAvailable || skill.updateAvailable,
                    );
                    const dotClass = !skill.enabled
                      ? "is-off"
                      : hasUpdate
                        ? "is-update"
                        : skill.trustDrifted || skill.trustStatus === "untrusted"
                          ? "is-warn"
                          : skill.trustStatus === "trusted" || skill.scope === "builtin"
                            ? "is-ok"
                            : "is-off";
                    return (
                      <div
                        key={`${skill.scope}:${skill.name}`}
                        className={`st-skills-item ${isSelected ? "is-selected" : ""} ${
                          skill.enabled ? "" : "is-disabled"
                        }`}
                        data-testid={`skill-list-item-${skill.name}`}
                      >
                        <button
                          type="button"
                          className="st-skills-item-main"
                          onClick={() => {
                            setSelectedSkillName(skill.name);
                            setRightMode("detail");
                            setMobileShowDetail(true);
                          }}
                        >
                          <span
                            className={`st-skills-dot ${dotClass}`}
                            aria-hidden="true"
                          />
                          <span className="st-skills-item-name is-truncate">
                            {skill.name}
                          </span>
                          {hasUpdate && (
                            <span className="st-skills-item-flag is-update">
                              更新
                            </span>
                          )}
                          {!hasUpdate && skill.trustDrifted && (
                            <span className="st-skills-item-flag is-warn">
                              变更
                            </span>
                          )}
                        </button>
                        <MetisSwitch
                          size="sm"
                          checked={skill.enabled}
                          disabled={readOnly}
                          aria-label={`启用或停用技能 ${skill.name}`}
                          testId={`skill-toggle-${skill.name}`}
                          onChange={(next) => void handleToggleEnabled(skill, next)}
                        />
                      </div>
                    );
                  })}
                </div>
              ))
            )}

            {shadowed.length > 0 && (
              <div className="st-skills-shadowed">
                <button
                  type="button"
                  className="st-hidden-toggle"
                  aria-expanded={shadowedOpen}
                  onClick={() => setShadowedOpen((v) => !v)}
                >
                  {shadowedOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  <span>被高优先级覆盖的同名技能 ({shadowed.length})</span>
                </button>
                {shadowedOpen && (
                  <div className="st-skills-shadowed-list">
                    {shadowed.map((sh) => (
                      <div key={`${sh.scope}:${sh.name}`} className="st-skills-shadowed-row">
                        <code className="mono">{sh.name}</code>
                        <span className="st-muted">
                          {formatScopeLabel(sh.scope)} → 已被{formatScopeLabel(sh.shadowedByScope)}覆盖
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {listDiagnostics.length > 0 && (
              <div className="st-skills-diag-note">
                发现 {listDiagnostics.length} 条技能解析提示
              </div>
            )}
          </div>
        </aside>

        {/* Right Detail / In-place Workflow Pane */}
        <section className="st-skills-detail" aria-label="技能详情与操作">
          {mobileShowDetail && (
            <button
              type="button"
              className="st-ghost-btn st-skills-mobile-back"
              onClick={() => setMobileShowDetail(false)}
            >
              <ArrowLeft size={12} />
              <span>返回列表</span>
            </button>
          )}

          {rightMode === "detail" && (
            <div className="st-skills-pane-scroll" data-testid="skill-detail-pane">
              {loadingDetail && !detail ? (
                <div className="st-skills-empty">正在加载技能详情…</div>
              ) : detailError ? (
                <div className="st-error" role="alert">
                  {detailError}
                </div>
              ) : !detail ? (
                <div className="st-skills-empty">
                  <BookOpen size={20} className="st-skills-empty-icon" />
                  <span>从左侧选择一个技能查看安全审查、角色范围与正文内容。</span>
                </div>
              ) : (
                <>
                  <div className="st-skills-detail-head">
                    <div className="st-skills-detail-title-row">
                      <h3 className="st-skills-detail-name">{detail.name}</h3>
                      <span className="st-skills-badge is-neutral">
                        {formatScopeLabel(detail.scope)}
                      </span>
                      <span className="st-skills-badge is-neutral">
                        {formatDialectLabel(detail.dialect)}
                      </span>
                      <span
                        className={`st-skills-badge ${
                          detail.scope === "builtin" || detail.trustStatus === "trusted"
                            ? "is-safe"
                            : detail.trustDrifted || detail.trustStatus === "untrusted"
                              ? "is-warn"
                              : "is-neutral"
                        }`}
                        data-testid="skill-detail-trust-badge"
                      >
                        {formatTrustLabel(detail.trustStatus, detail.scope)}
                      </span>
                    </div>
                    <p className="st-skills-detail-desc">{detail.description}</p>

                    <div className="st-skills-detail-actions">
                      {detail.scope !== "builtin" && (
                        <MetisSelect
                          className="st-select st-skills-trust-select"
                          aria-label="信任等级"
                          data-testid="skill-trust-select"
                          size="sm"
                          disabled={readOnly}
                          value={trustSelectValue}
                          options={[
                            { value: "trusted", label: "信任当前版本" },
                            { value: "read_only", label: "仅允许只读加载" },
                            { value: "revoke", label: "取消信任" },
                          ]}
                          onChange={(nextVal) => void handleChangeTrust(nextVal)}
                        />
                      )}

                      {hasUpdateForSelected && (
                        <button
                          type="button"
                          disabled={readOnly}
                          className="btn-primary st-btn-sm"
                          data-testid="skill-update-preview-btn"
                          onClick={() => void handleOpenUpdatePreview(detail.name)}
                        >
                          <ArrowUpCircle size={12} />
                          <span>查看更新</span>
                        </button>
                      )}

                      <button
                        type="button"
                        disabled={readOnly}
                        className="btn-secondary st-btn-sm"
                        data-testid="skill-reaudit-btn"
                        onClick={() => void handleReAudit()}
                      >
                        <RefreshCw size={12} />
                        <span>重新审查</span>
                      </button>

                      {detail.editable && (
                        <button
                          type="button"
                          disabled={readOnly}
                          className="btn-secondary st-btn-sm"
                          data-testid="skill-edit-btn"
                          onClick={() => openEditorForEdit(detail)}
                        >
                          <Pencil size={12} />
                          <span>编辑</span>
                        </button>
                      )}

                      {detail.deletable && confirmDeleteName !== detail.name && (
                        <button
                          type="button"
                          disabled={readOnly}
                          className="btn-secondary st-btn-sm st-skills-btn-danger"
                          data-testid="skill-delete-btn"
                          onClick={() => setConfirmDeleteName(detail.name)}
                        >
                          <Trash2 size={12} />
                          <span>删除</span>
                        </button>
                      )}
                    </div>

                    {confirmDeleteName === detail.name && (
                      <div
                        className="st-skills-confirm-strip"
                        role="alert"
                        data-testid="skill-delete-confirm"
                      >
                        <span>确认删除全局技能「{detail.name}」？此操作不可撤销。</span>
                        <div className="st-skills-confirm-btns">
                          <button
                            ref={cancelDeleteBtnRef}
                            type="button"
                            className="btn-secondary st-btn-sm"
                            onClick={() => setConfirmDeleteName(null)}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="btn-primary st-btn-sm st-skills-btn-danger-solid"
                            data-testid="skill-delete-confirm-btn"
                            onClick={() => void handleConfirmDelete()}
                          >
                            确认删除
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Metadata strip */}
                  <div className="st-skills-meta-grid">
                    {detail.path && (
                      <div className="st-skills-meta-row">
                        <span className="st-skills-kv-key">定义路径</span>
                        <code className="mono st-skills-meta-val is-truncate" title={detail.path}>
                          {detail.path}
                        </code>
                      </div>
                    )}
                    {detail.lockEntry && (
                      <div className="st-skills-meta-row">
                        <span className="st-skills-kv-key">上游来源</span>
                        <code className="mono st-skills-meta-val is-truncate">
                          {detail.lockEntry.sourceUri}
                          {detail.lockEntry.resolvedRevision
                            ? ` @ ${detail.lockEntry.resolvedRevision.slice(0, 10)}`
                            : ""}
                        </code>
                      </div>
                    )}
                    {detail.allowedTools && detail.allowedTools.length > 0 && (
                      <div className="st-skills-meta-row">
                        <span className="st-skills-kv-key">声明工具（仅参考）</span>
                        <span className="st-skills-meta-val mono">
                          {detail.allowedTools.join(", ")}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Allowed Roles */}
                  <div className="st-skills-section">
                    <div className="st-skills-section-head">
                      <span className="st-section-title">适用角色</span>
                      <span className="st-muted">
                        决定哪些角色可见、可调用及在已信任前提下运行此技能脚本
                      </span>
                    </div>
                    <SkillRoleChips
                      allowedRoles={detail.allowedRoles}
                      roleChoices={roleChoices}
                      disabled={readOnly}
                      testIdPrefix="skill-detail"
                      onChange={(next) => void handleChangeRoles(next)}
                    />
                  </div>

                  {/* Security Audit */}
                  <SkillAuditSummaryCard audit={detail.audit} />

                  {/* Bundled Resources */}
                  {detail.resources.length > 0 && (
                    <div className="st-skills-disclosure">
                      <button
                        type="button"
                        className="st-hidden-toggle"
                        aria-expanded={resourcesOpen}
                        onClick={() => setResourcesOpen((v) => !v)}
                      >
                        {resourcesOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                        <span>附带资源文件 ({detail.resources.length})</span>
                      </button>
                      {resourcesOpen && (
                        <div className="st-skills-disclosure-body">
                          {detail.resources.map((resFile) => (
                            <div key={resFile.relativePath} className="st-skills-res-row">
                              <code className="mono">{resFile.relativePath}</code>
                              <span className="st-muted tnum">
                                {resFile.kind} · {formatBytes(resFile.bytes)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Raw SKILL.md */}
                  <div className="st-skills-disclosure">
                    <button
                      type="button"
                      className="st-hidden-toggle"
                      aria-expanded={markdownOpen}
                      data-testid="skill-toggle-markdown-btn"
                      onClick={() => setMarkdownOpen((v) => !v)}
                    >
                      {markdownOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      <span>查看 SKILL.md 原文</span>
                    </button>
                    {markdownOpen && (
                      <div className="st-role-prompt-box">
                        <CodeSurface
                          code={detail.rawMarkdown}
                          languageOrPath="markdown"
                          showLineNumbers={false}
                        />
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {rightMode === "install_source" && (
            <div className="st-skills-pane-scroll" data-testid="skill-install-source-pane">
              <div className="st-skills-workflow-head">
                <button
                  type="button"
                  className="st-ghost-btn"
                  onClick={() => setRightMode("detail")}
                >
                  <ArrowLeft size={12} />
                  <span>返回</span>
                </button>
                <h3 className="st-skills-detail-name">从 GitHub / npm / 网址安装</h3>
              </div>

              <div className="st-skills-form-stack">
                <label className="st-field-label" htmlFor="skill-source-input">
                  技能来源地址
                </label>
                <input
                  id="skill-source-input"
                  type="text"
                  className="st-input mono"
                  value={sourceInput}
                  placeholder="例如：owner/repo、owner/repo#skill-name、npm:@scope/pkg 或 https://…"
                  data-testid="skill-source-input"
                  onChange={(e) => setSourceInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handlePreviewSourceInstall();
                  }}
                />
                <span className="st-muted">
                  安装前会先拉取至隔离暂存区执行静态扫描与模型审查，确认风险后再写入受管目录。
                </span>

                <div className="st-skills-inline-row">
                  <span className="st-field-label">安装位置</span>
                  <SegmentedControl
                    value={effectiveCwd ? installTargetScope : "user"}
                    options={scopeOptions}
                    size="sm"
                    aria-label="选择安装目标作用域"
                    onChange={setInstallTargetScope}
                  />
                </div>

                <div className="st-skills-workflow-footer">
                  <button
                    type="button"
                    disabled={readOnly || !sourceInput.trim()}
                    className="btn-primary st-btn-sm"
                    data-testid="skill-source-preview-btn"
                    onClick={() => void handlePreviewSourceInstall()}
                  >
                    <Download size={12} />
                    <span>拉取并安全预检</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {rightMode === "install_archive" && (
            <div className="st-skills-pane-scroll" data-testid="skill-install-archive-pane">
              <div className="st-skills-workflow-head">
                <button
                  type="button"
                  className="st-ghost-btn"
                  onClick={() => setRightMode("detail")}
                >
                  <ArrowLeft size={12} />
                  <span>返回</span>
                </button>
                <h3 className="st-skills-detail-name">上传技能归档包</h3>
              </div>

              <div className="st-skills-form-stack">
                <input
                  ref={archiveInputRef}
                  type="file"
                  accept=".skill,.zip,.tar.gz,.tgz"
                  style={{ display: "none" }}
                  onChange={(e) => setArchiveFile(e.target.files?.[0] ?? null)}
                />
                <div className="st-skills-upload-box">
                  <button
                    type="button"
                    className="btn-secondary st-btn-sm"
                    onClick={() => archiveInputRef.current?.click()}
                  >
                    <Upload size={12} />
                    <span>选择 .skill / .zip / .tgz 文件</span>
                  </button>
                  <span className="st-muted">
                    {archiveFile
                      ? `${archiveFile.name} (${formatBytes(archiveFile.size)})`
                      : "未选择文件（单包上限 25 MB，自动拦截符号链接与路径穿越）"}
                  </span>
                </div>

                <div className="st-skills-inline-row">
                  <span className="st-field-label">安装位置</span>
                  <SegmentedControl
                    value={effectiveCwd ? installTargetScope : "user"}
                    options={scopeOptions}
                    size="sm"
                    aria-label="选择归档安装位置"
                    onChange={setInstallTargetScope}
                  />
                </div>

                <div className="st-skills-workflow-footer">
                  <button
                    type="button"
                    disabled={readOnly || !archiveFile}
                    className="btn-primary st-btn-sm"
                    onClick={() => void handlePreviewArchiveInstall()}
                  >
                    <Download size={12} />
                    <span>解析并安全预检</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {rightMode === "discover_local" && (
            <div className="st-skills-pane-scroll" data-testid="skill-discover-local-pane">
              <div className="st-skills-workflow-head">
                <button
                  type="button"
                  className="st-ghost-btn"
                  onClick={() => setRightMode("detail")}
                >
                  <ArrowLeft size={12} />
                  <span>返回</span>
                </button>
                <h3 className="st-skills-detail-name">扫描本机与项目依赖导入</h3>
              </div>

              <div className="st-skills-inline-row">
                <MetisCheckbox
                  checked={includeNodeModules}
                  label="同时扫描当前工作区 node_modules 中的技能包"
                  disabled={!effectiveCwd}
                  onChange={(checked) => {
                    setIncludeNodeModules(checked);
                    void runDiscoverLocal(checked);
                  }}
                />
                <button
                  type="button"
                  disabled={discoveringLocal}
                  className="btn-secondary st-btn-sm"
                  onClick={() => void runDiscoverLocal(includeNodeModules)}
                >
                  <RefreshCw size={12} className={discoveringLocal ? "spin" : ""} />
                  <span>重新扫描</span>
                </button>
              </div>

              {scannedRoots.length > 0 && (
                <div className="st-muted">
                  已扫描目录：{scannedRoots.join("、")}
                </div>
              )}

              {discoveringLocal ? (
                <div className="st-skills-empty">正在扫描本机技能目录…</div>
              ) : localCandidates.length === 0 ? (
                <div className="st-skills-empty">
                  未在常见本机技能目录中发现待导入技能。
                </div>
              ) : (
                <div className="st-skills-candidate-list">
                  {localCandidates.map((cand) => {
                    const checked = selectedLocalPaths.includes(cand.path);
                    return (
                      <div key={cand.path} className="st-skills-candidate-row">
                        <MetisCheckbox
                          checked={checked}
                          label={cand.name}
                          description={`${cand.description} · ${cand.sourceLabel}`}
                          onChange={(next) =>
                            setSelectedLocalPaths((prev) =>
                              next
                                ? [...prev, cand.path]
                                : prev.filter((p) => p !== cand.path),
                            )
                          }
                        />
                        <div className="st-skills-audit-badges">
                          <span className="st-skills-badge is-neutral">
                            {formatDialectLabel(cand.dialect)}
                          </span>
                          {cand.hasScripts && (
                            <span className="st-skills-badge is-warn">含脚本</span>
                          )}
                          {cand.alreadyInstalled && (
                            <span className="st-skills-badge is-neutral">已存在</span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="st-skills-workflow-footer">
                <SegmentedControl
                  value={effectiveCwd ? installTargetScope : "user"}
                  options={scopeOptions}
                  size="sm"
                  aria-label="选择导入目标位置"
                  onChange={setInstallTargetScope}
                />
                <button
                  type="button"
                  disabled={readOnly || selectedLocalPaths.length === 0}
                  className="btn-primary st-btn-sm"
                  data-testid="skill-local-preview-btn"
                  onClick={() => void handlePreviewLocalImport()}
                >
                  <span>对已选技能执行预检 ({selectedLocalPaths.length})</span>
                </button>
              </div>
            </div>
          )}

          {rightMode === "install_preview" && installPreview && (
            <div className="st-skills-pane-scroll" data-testid="skill-install-preview-pane">
              <div className="st-skills-workflow-head">
                <button
                  type="button"
                  className="st-ghost-btn"
                  onClick={() => setRightMode("install_source")}
                >
                  <ArrowLeft size={12} />
                  <span>返回修改</span>
                </button>
                <h3 className="st-skills-detail-name">
                  安装准入审查 ({installPreview.candidates.length})
                </h3>
              </div>

              {installPreview.warnings.length > 0 && (
                <div className="st-skills-alert is-warn">
                  <AlertTriangle size={13} />
                  <span>{installPreview.warnings.join("；")}</span>
                </div>
              )}

              <div className="st-skills-preview-cards">
                {installPreview.candidates.map((cand) => {
                  const included = selectedInstallNames.includes(cand.name);
                  const selection = installTrustMap[cand.name] ?? {
                    trustLevel: cand.audit.defaultTrustRecommended ? "trusted" : "read_only",
                    expectedContentHash: cand.audit.contentHash,
                    allowedRoles: [...cand.defaultAllowedRoles],
                  };
                  return (
                    <div key={cand.name} className="st-skills-preview-card">
                      <div className="st-skills-preview-card-head">
                        <MetisCheckbox
                          checked={included}
                          label={cand.name}
                          description={cand.description}
                          onChange={(next) =>
                            setSelectedInstallNames((prev) =>
                              next
                                ? [...prev, cand.name]
                                : prev.filter((n) => n !== cand.name),
                            )
                          }
                        />
                        <div className="st-skills-audit-badges">
                          <span className="st-skills-badge is-neutral">
                            {formatDialectLabel(cand.dialect)}
                          </span>
                          {cand.conflictScope && (
                            <span className="st-skills-badge is-warn">
                              覆盖同名{formatScopeLabel(cand.conflictScope)}技能
                            </span>
                          )}
                        </div>
                      </div>

                      <SkillAuditSummaryCard audit={cand.audit} defaultExpandedDetails />

                      <div className="st-skills-preview-controls">
                        <MetisCheckbox
                          checked={selection.trustLevel === "trusted"}
                          label="信任当前版本"
                          description={
                            cand.audit.defaultTrustRecommended
                              ? "低风险纯指令技能，可默认信任当前哈希版本"
                              : "包含可执行脚本、风险项或审查未全覆盖，默认按仅只读安装；确认安全后再勾选信任"
                          }
                          onChange={(checked) =>
                            setInstallTrustMap((prev) => ({
                              ...prev,
                              [cand.name]: {
                                ...selection,
                                trustLevel: checked ? "trusted" : "read_only",
                              },
                            }))
                          }
                        />
                        <div className="st-skills-section">
                          <span className="st-section-title">适用角色</span>
                          <SkillRoleChips
                            allowedRoles={selection.allowedRoles ?? cand.defaultAllowedRoles}
                            roleChoices={roleChoices}
                            testIdPrefix={`preview-${cand.name}`}
                            onChange={(nextRoles) =>
                              setInstallTrustMap((prev) => ({
                                ...prev,
                                [cand.name]: {
                                  ...selection,
                                  allowedRoles: nextRoles,
                                },
                              }))
                            }
                          />
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="st-skills-workflow-footer">
                <SegmentedControl
                  value={effectiveCwd ? installTargetScope : "user"}
                  options={scopeOptions}
                  size="sm"
                  aria-label="确认安装目标位置"
                  onChange={setInstallTargetScope}
                />
                <button
                  type="button"
                  disabled={readOnly || selectedInstallNames.length === 0}
                  className="btn-primary st-btn-sm"
                  data-testid="skill-install-apply-btn"
                  onClick={() => void handleApplyInstall()}
                >
                  <Check size={12} />
                  <span>确认安装 ({selectedInstallNames.length})</span>
                </button>
              </div>
            </div>
          )}

          {rightMode === "update_preview" && updatePreview && (
            <div className="st-skills-pane-scroll" data-testid="skill-update-preview-pane">
              <div className="st-skills-workflow-head">
                <button
                  type="button"
                  className="st-ghost-btn"
                  onClick={() => setRightMode("detail")}
                >
                  <ArrowLeft size={12} />
                  <span>返回详情</span>
                </button>
                <h3 className="st-skills-detail-name">
                  更新审查 · {updatePreview.name}
                </h3>
                {updatePreview.currentRevision && updatePreview.latestRevision && (
                  <code className="mono st-muted">
                    {updatePreview.currentRevision.slice(0, 8)} →{" "}
                    {updatePreview.latestRevision.slice(0, 8)}
                  </code>
                )}
              </div>

              {updatePreview.newScriptsAdded.length > 0 && (
                <div className="st-skills-alert is-warn" role="status">
                  <AlertTriangle size={13} />
                  <span>
                    本次更新新增脚本：{updatePreview.newScriptsAdded.join("、")}，已自动取消默认信任。
                  </span>
                </div>
              )}

              {updatePreview.locallyModified && (
                <div className="st-skills-alert is-warn" role="status">
                  <AlertTriangle size={13} />
                  <MetisCheckbox
                    checked={updateOverwriteLocal}
                    label="检测到本地修改，确认覆盖本地改动并应用上游更新"
                    onChange={setUpdateOverwriteLocal}
                  />
                </div>
              )}

              <SkillAuditSummaryCard audit={updatePreview.audit} defaultExpandedDetails />

              <div className="st-skills-section">
                <span className="st-section-title">
                  文件变更差异 ({updatePreview.diffs.length})
                </span>
                {updatePreview.diffs.length === 0 ? (
                  <div className="st-muted">文件内容无文本差异。</div>
                ) : (
                  <div className="st-skills-diff-list">
                    {updatePreview.diffs.map((fileDiff) => (
                      <div key={fileDiff.relativePath} className="st-skills-diff-card">
                        <div className="st-skills-diff-head">
                          <code className="mono">{fileDiff.relativePath}</code>
                          <div className="st-skills-audit-badges">
                            {fileDiff.isScript && (
                              <span className="st-skills-badge is-warn">脚本</span>
                            )}
                            <span className="st-skills-badge is-neutral">
                              {fileDiff.status === "added"
                                ? "新增"
                                : fileDiff.status === "deleted"
                                  ? "删除"
                                  : "修改"}
                            </span>
                          </div>
                        </div>
                        <pre className="st-skills-diff-pre mono">
                          {fileDiff.unifiedDiff.split("\n").map((line, i) => {
                            const cls = line.startsWith("+") && !line.startsWith("+++")
                              ? "is-add"
                              : line.startsWith("-") && !line.startsWith("---")
                                ? "is-del"
                                : line.startsWith("@@")
                                  ? "is-hunk"
                                  : "";
                            return (
                              <span key={i} className={`st-skills-diff-line ${cls}`}>
                                {line}
                                {"\n"}
                              </span>
                            );
                          })}
                        </pre>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="st-skills-workflow-footer">
                <MetisCheckbox
                  checked={updateTrustChecked}
                  label="应用后信任新版本"
                  onChange={setUpdateTrustChecked}
                />
                <button
                  type="button"
                  disabled={
                    readOnly || (updatePreview.locallyModified && !updateOverwriteLocal)
                  }
                  className="btn-primary st-btn-sm"
                  data-testid="skill-update-apply-btn"
                  onClick={() => void handleApplyUpdate()}
                >
                  <ArrowUpCircle size={12} />
                  <span>应用更新</span>
                </button>
              </div>
            </div>
          )}

          {rightMode === "editor" && (
            <div className="st-skills-pane-scroll" data-testid="skill-editor-pane">
              <div className="st-skills-workflow-head">
                <button
                  type="button"
                  className="st-ghost-btn"
                  onClick={() => setRightMode("detail")}
                >
                  <ArrowLeft size={12} />
                  <span>取消</span>
                </button>
                <h3 className="st-skills-detail-name">
                  {editorIsCreate ? "新建自定义技能" : `编辑技能 · ${editorName}`}
                </h3>
              </div>

              <div className="st-skills-form-stack">
                <label className="st-field-label" htmlFor="skill-editor-name">
                  技能标识 (name)
                </label>
                <input
                  id="skill-editor-name"
                  type="text"
                  className="st-input mono"
                  disabled={!editorIsCreate}
                  value={editorName}
                  placeholder="小写字母、数字和连字符，例如 release-check"
                  data-testid="skill-editor-name-input"
                  onChange={(e) => {
                    const nextName = e.target.value;
                    setEditorName(nextName);
                    if (
                      editorIsCreate &&
                      editorContent.includes("name: my-skill") &&
                      nextName.trim()
                    ) {
                      setEditorContent(createSkillTemplate(nextName.trim()));
                    }
                  }}
                />

                <label className="st-field-label" htmlFor="skill-editor-content">
                  SKILL.md 正文
                </label>
                <textarea
                  id="skill-editor-content"
                  className="st-textarea mono st-skills-editor-textarea"
                  rows={12}
                  value={editorContent}
                  data-testid="skill-editor-content-input"
                  onChange={(e) => setEditorContent(e.target.value)}
                />

                <div className="st-skills-section">
                  <span className="st-section-title">适用角色</span>
                  <SkillRoleChips
                    allowedRoles={editorRoles}
                    roleChoices={roleChoices}
                    testIdPrefix="skill-editor"
                    onChange={setEditorRoles}
                  />
                </div>

                <MetisCheckbox
                  checked={editorTrust}
                  label="保存后信任当前版本"
                  onChange={setEditorTrust}
                />

                <div className="st-skills-workflow-footer">
                  <button
                    type="button"
                    disabled={readOnly}
                    className="btn-primary st-btn-sm"
                    data-testid="skill-editor-save-btn"
                    onClick={() => void handleSaveEditor()}
                  >
                    <Check size={12} />
                    <span>保存技能</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
