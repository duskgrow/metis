import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Bot,
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  CornerUpRight,
  FileDiff,
  FileText,
  Folder,
  FolderPlus,
  FolderTree,
  GitBranch,
  GitFork,
  HelpCircle,
  Image as ImageIcon,
  Lock,
  Pencil,
  Plus,
  Quote,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  WifiOff,
  X,
} from "lucide-react";
import type { MetisSessionArtifact } from "@metis/protocol/runtime";
import { MetisBridgeContext, useMetisBridge } from "../bridge/context";
import { isAcpProvider, isAcpSessionId } from "../bridge/electron-acp";
import { createMarkdownImageResolver } from "../bridge/markdown-image-resolver";
import { getVisibleErrorsFromSnapshot } from "../bridge/scoped-error-store";
import { isHostConnecting } from "./host-status-utils";
import {
  isInternalMetisControlCwd,
  resolveUniqueWorkspaceFilePath,
  sameWorkspacePath,
  workspaceGitKey,
  type OpenFileReferenceOptions,
  type ParsedFileReference,
} from "../bridge/path-utils";
import {
  FALLBACK_METIS_PLATFORM_COMMANDS,
  slashCommandCacheKeyForSession,
} from "../bridge/slash-commands";
import { classifySlashCommandCategory } from "../bridge/tool-call-classifier";
import { resolveSessionQuotaSnapshot } from "../bridge/quota-store";
import {
  emitInfoToast,
  findSessionHostInWorkByNode,
  resolveHostTerminalSessionId,
} from "../bridge/snapshot-utils";
import type {
  ActiveWorkspaceContext,
  AuditReceipt,
  ComposerAttachment,
  DesktopSnapshot,
  DraftGitConfig,
  HostSessionWorkContextMeta,
  HostStatus,
  InlineDiffComment,
  MessageItem,
  PermissionMode,
  ReadingDensity,
  SendMessageOptions,
  SendMessageResult,
  SessionItem,
  WorkConflictResolution,
  WorkContextPreviewDto,
  WorkGlassBoxCardDto,
  WorkHandoffDispatchOptions,
  WorkId,
  WorkRecordDto,
  WorkStatus,
  WorkspaceFileNode,
} from "../bridge/types";
import type { DiffCommentPayload } from "../bridge/types-session";
import { useKeyboard } from "../keyboard/context";
import { formatBinding, getCommandPrimaryBinding } from "../keyboard/registry";
import { AssistantBlocks, SystemContextRow } from "./AssistantBlocks";
import { StreamScrollAnchorContext } from "./CollapsibleSpineBlock";
import type { FoldSignal } from "./ToolTimeline";
import {
  buildSafeImageDataUrl,
  dispatchOpenArtifact,
  findArtifactByQuery,
  formatArtifactBytes,
  getArtifactDisplayTitle,
  isSafeInlineRasterImageMime,
  SAFE_INLINE_RASTER_IMAGE_MIMES,
} from "./artifacts-utils";
import { BottomDock } from "./BottomDock";
import { DeliverablesCard } from "./DeliverablesCard";
import {
  AttachmentKindIcon,
  FloatingComposer,
  type ComposerDraftOverride,
  type ComposerTextareaRef,
  type IncomingComposerAttachment,
} from "./FloatingComposer";
import { buildRolePresetSaveInput } from "./RunProfileCapsule";
import {
  canEditAndForkMessage,
  canForkFromAssistantMessage,
  canRewindToMessage,
  computeRewindPreview,
  findPreviousRewindTarget,
  resolveSessionCapabilities,
  SESSION_REWIND_OPEN_EVENT,
  type SessionRewindOpenDetail,
} from "./fork-rewind-utils";
import { RewindConfirmModal } from "./RewindConfirmModal";
import {
  ImageLightbox,
  SessionMediaAttachmentGrid,
  type LightboxImage,
} from "./MediaAttachments";
import {
  contentPartsToComposerDraft,
  prepareUserMessageParts,
  summarizeUserMessagePreview,
  UserMessageContentParts,
  type PreparedUserMessageParts,
} from "./UserMessageContentParts";
import { detectPrimaryTextLang, MarkdownBody } from "./MarkdownBody";
import {
  SelectionPopover,
  type SelectionPopoverAction,
} from "./SelectionPopover";
import { SessionPlanStrip } from "./SessionPlanStrip";
import {
  SessionSubagentStrip,
  collectChildSubagents,
} from "./SessionSubagentStrip";
import { getSelectionRect } from "./selection-utils";
import {
  createScrollFollowState,
  distanceFromBottom,
  onContentGrowth,
  onDetachFromBottom,
  onForceStickToBottom,
  onJumpToBottom,
  onKeyDown as onScrollFollowKeyDown,
  onPointerDown as onScrollFollowPointerDown,
  onPointerUp as onScrollFollowPointerUp,
  onProgrammaticSnap,
  onScroll as onScrollFollowScroll,
  onTouchEnd as onScrollFollowTouchEnd,
  onTouchMove as onScrollFollowTouchMove,
  onTouchStart as onScrollFollowTouchStart,
  onWheel as onScrollFollowWheel,
  type ScrollMetrics,
} from "./scroll-follow";
import { canAttachAdditionalDirectories } from "./mcp-dirs-utils";
import { RemoteDirModal } from "./RemoteDirModal";
import { SessionTelemetryStrip } from "./SessionTelemetryStrip";
import {
  CompactionDivider,
  CompactionInProgressLine,
  StreamNoticeCard,
} from "./StreamStatusItems";
import type { SettingsTab } from "./SettingsModal";
import { SubagentInstrumentBar } from "./SubagentInstrumentBar";
import { ThreadHeader } from "./ThreadHeader";
import {
  WorkSendBackModal,
  WorkStageBar,
  requiresApproveFriction,
  type WorkSendBackResult,
  type WorkSendBackSubmitPayload,
} from "./WorkSharedSections";
import {
  WORK_STATUS_LABEL,
  resolveDefaultIsolateChecked,
} from "./work-view-utils";
import {
  formatElapsed,
  resolveActiveAssistantIndex,
} from "./turn-timer-utils";
import { useLiveElapsedMs } from "./useLiveElapsedMs";
import "../styles/stream.css";

export { formatElapsed } from "./turn-timer-utils";
export { detectPrimaryTextLang } from "./MarkdownBody";

function extractAssistantProseText(msg: MessageItem): string {
  if (msg.blocks && msg.blocks.length > 0) {
    const parts: string[] = [];
    for (const blk of msg.blocks) {
      if (blk.kind === "text" && blk.text) parts.push(blk.text);
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return msg.content;
}

function extractUserProseText(
  msg: MessageItem,
  preparedParts: PreparedUserMessageParts,
): string {
  if (preparedParts.hasStructuredParts) {
    const parts: string[] = [];
    for (const part of preparedParts.displayParts) {
      if (part.type === "text" && part.text) parts.push(part.text);
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return msg.content;
}

export interface FocusedMessageTarget {
  messageId: string;
  nonce: number;
}

export interface GoalHandoffRequest {
  readonly sourceSession: SessionItem;
  readonly linkedWork: WorkRecordDto | null;
  readonly handoffPrompt: string;
}

export function buildGoalScopedHandoffPrompt(
  session: SessionItem,
  messages: readonly MessageItem[],
  linkedWork: WorkRecordDto | null,
  extraGoalNote?: string,
): string {
  const goalTitle = linkedWork?.title?.trim() || session.title.trim() || "当前任务";
  const lines: string[] = [
    `[目标级交接] 接续推进「${goalTitle}」`,
  ];
  if (session.project?.trim() || session.cwd?.trim()) {
    lines.push(
      `工作区：${[session.project?.trim(), session.cwd?.trim()].filter(Boolean).join(" · ")}`,
    );
  }
  if (linkedWork?.summary?.trim()) {
    lines.push(`事项摘要：${linkedWork.summary.trim().slice(0, 280)}`);
  }
  if (linkedWork?.livingSpec?.trim()) {
    lines.push(`当前规格要点：\n${linkedWork.livingSpec.trim().slice(0, 600)}`);
  }
  let latestAssistantSummary = "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (
      !msg ||
      msg.role !== "assistant" ||
      msg.streaming ||
      msg.receipt ||
      msg.systemContext ||
      msg.compaction
    ) {
      continue;
    }
    const prose = extractAssistantProseText(msg).trim();
    if (prose) {
      latestAssistantSummary = prose.slice(0, 600);
      break;
    }
  }
  if (latestAssistantSummary) {
    lines.push(`上一会话最新结论：\n${latestAssistantSummary}`);
  }
  if (extraGoalNote?.trim()) {
    lines.push(`交接补充要求：${extraGoalNote.trim()}`);
  }
  lines.push("请基于以上目标与进展直接接续执行，无需重复已完成的探索。");
  return lines.join("\n\n");
}

export interface ConversationPaneProps {
  snapshot: DesktopSnapshot;
  session: SessionItem | null;
  activeWorkspace?: ActiveWorkspaceContext | null;
  sidebarOpen: boolean;
  onRenameSession: (id: string, title: string) => void;
  onSelectSession?: (id: string, hostId?: string) => void;
  onArchiveToggle: (id: string) => void;
  onRestoreSession?: (
    id: string,
  ) => Promise<{ ok: boolean; code?: string; error?: string } | void> | void;
  openedFromArchive?: boolean;
  onReturnToArchive?: () => void;
  onContinueInMainRepo?: (session: SessionItem) => void;
  onDeleteSession?: (
    id: string,
  ) => Promise<{ ok: boolean; code?: string; error?: string } | void> | void;
  onCreateSession: (
    hostId: string,
    project: string,
    initialDraftGit?: DraftGitConfig,
  ) => void;
  onPickProjectFolder?: (hostId: string) => void;
  onCompactContext?: () => void;
  onSendPrompt: (
    id: string,
    text: string,
    mode: "send" | "queue" | "steer",
  ) => void;
  onStopRun: (id: string) => void;
  onRemoveQueued?: (sessionId: string, itemId: string) => void;
  onResolveApproval: (
    id: string,
    decision: "allow" | "deny",
    redirectNote?: string,
  ) => void | Promise<void | boolean>;
  onAnswerQuestion: (
    id: string,
    answer: string,
  ) => void | Promise<void | boolean>;
  onReconnectHost: (hostId: string) => void;
  onOpenDiffFile?: (path: string, turnSeq?: number) => void;
  onOpenFile?: (
    target: ParsedFileReference,
    options?: OpenFileReferenceOptions,
  ) => void;
  onOpenDiff?: () => void;
  onOpenArtifacts?: () => void;
  onOpenFiles?: () => void;
  onBrowseDirectory?: (dir: string) => void;
  onOpenTerminal?: () => void;
  onOpenSettings?: (tab?: SettingsTab) => void;
  diffPanelOpen?: boolean;
  artifactsPanelOpen?: boolean;
  workspaceHighlightNonce?: number;
  diffComments?: readonly InlineDiffComment[];
  diffCommentsCount?: number;
  onClearDiffComments?: () => void;
  onRemoveDiffComment?: (id: string) => void;
  focusedMessageTarget?: FocusedMessageTarget | null;
  onJumpToAttachment?: (
    att: ComposerAttachment,
    specificComment?: DiffCommentPayload,
  ) => void;
  draftOverride?: ComposerDraftOverride | null;
  onDraftConsumed?: () => void;
  incomingAttachment?: IncomingComposerAttachment | null;
  onIncomingAttachmentConsumed?: () => void;
  onAddAttachment?: (item: ComposerAttachment) => void;
  composerTextareaRef?: ComposerTextareaRef;
  onFocusComposer?: () => void;
  onOpenModelSettings?: (provider?: string) => void;
  isRegionActive?: boolean;
  linkedWork?: WorkRecordDto | null;
  workDockOpen?: boolean;
  onOpenWorkDock?: () => void;
  onToggleWorkDock?: () => void;
  onWorkActionCompleted?: (hostId: string) => void;
  onRequestWorkFriction?: (
    action: "approve" | "compost" | "supersede" | "resolve_conflict",
    work: WorkRecordDto,
    card?: WorkGlassBoxCardDto | null,
    opts?: {
      readonly resolution?: WorkConflictResolution;
      readonly explicitChecklist?: readonly string[];
      readonly reason?: string;
      readonly hostId?: string;
      readonly toStatus?: WorkStatus;
    },
  ) => void;
  onOpenWorkHome?: (workId: WorkId) => void;
  onSelectWork?: (workId: WorkId) => void;
  onOpenBridge?: () => void;
  onFocusProjectInGraph?: (projectKey: string) => void;
  availableWorks?: readonly WorkRecordDto[];
  onBindToWork?: (sessionId: string, workId: WorkId) => void | Promise<void>;
  onUnbindFromWork?: (sessionId: string) => void | Promise<void>;
  onGoalHandoff?: (req: GoalHandoffRequest) => void | Promise<void>;
  onHandoffWorkDispatch?: (
    work: WorkRecordDto,
    cwd?: string | null,
    opts?: WorkHandoffDispatchOptions,
  ) => void | Promise<void>;
}

interface ActiveQuoteSelection {
  text: string;
  rect: DOMRect;
  boundsRect: DOMRect;
  messageId: string;
  role: "user" | "assistant";
  turnIndex?: number;
}

function nodeToElement(node: Node | null): Element | null {
  if (!node) return null;
  return node instanceof Element ? node : node.parentElement;
}

function isEditableDescendant(el: Element | null): boolean {
  if (!el) return false;
  return Boolean(
    el.closest(
      'input, textarea, [contenteditable="true"], [contenteditable=""]',
    ),
  );
}

function canJumpSentAttachment(att: ComposerAttachment): boolean {
  if (att.kind === "quote") return Boolean(att.sourceMessageId);
  if (
    att.kind === "file_snippet" ||
    att.kind === "file" ||
    att.kind === "diff_snippet"
  ) {
    return Boolean(att.filePath);
  }
  return false;
}

function formatSentCommentRange(c: {
  filePath: string;
  line: number;
  endLine?: number;
}): string {
  const lineRange =
    typeof c.endLine === "number" && c.endLine !== c.line
      ? `L${c.line}–L${c.endLine}`
      : `L${c.line}`;
  return `${c.filePath}:${lineRange}`;
}

function hasSubstantiveAttachmentPreview(att: ComposerAttachment): boolean {
  if (att.comments && att.comments.length > 0) return true;
  if (att.content && att.content.length > 0) return true;
  if (att.kind === "file") {
    const detail = att.detail?.trim() ?? "";
    const filePath = att.filePath?.trim() ?? "";
    return Boolean(detail && detail !== filePath);
  }
  return Boolean(att.detail);
}

function getScrollMetrics(el: HTMLDivElement): ScrollMetrics {
  return {
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  };
}

function UserMessageAttachments({
  attachments,
  onJumpToAttachment,
  onOpenFile,
}: {
  attachments: readonly ComposerAttachment[];
  onJumpToAttachment?: (
    att: ComposerAttachment,
    specificComment?: DiffCommentPayload,
  ) => void;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const activeAtt = expandedId
    ? (attachments.find((a) => a.id === expandedId) ?? null)
    : null;
  const activeIsCode = activeAtt
    ? activeAtt.kind === "file_snippet" ||
      activeAtt.kind === "diff_snippet" ||
      activeAtt.kind === "paste"
    : false;
  const activeBody = activeAtt
    ? (activeAtt.content ?? activeAtt.detail ?? "")
    : "";

  const triggerAttachmentJump = (att: ComposerAttachment) => {
    if (onJumpToAttachment) {
      onJumpToAttachment(att);
      return;
    }
    if (onOpenFile && att.filePath) {
      onOpenFile({
        rawPath: att.filePath,
        ...(att.startLine !== undefined ? { startLine: att.startLine } : {}),
        ...(att.endLine !== undefined ? { endLine: att.endLine } : {}),
      });
    }
  };

  const canActivateJump = (att: ComposerAttachment): boolean =>
    Boolean(
      (onJumpToAttachment && canJumpSentAttachment(att)) ||
        (onOpenFile &&
          (att.kind === "file" || att.kind === "file_snippet") &&
          att.filePath),
    );

  return (
    <>
      <div className="msg-user-atts">
        {attachments.map((att) => {
          const hasPreview = hasSubstantiveAttachmentPreview(att);
          const isDiff =
            att.kind === "diff_snippet" || att.kind === "diff_comments";
          const isOpen = expandedId === att.id;
          if (!hasPreview) {
            if (canActivateJump(att)) {
              return (
                <button
                  key={att.id}
                  type="button"
                  className={`msg-user-att-chip clickable mono ${isDiff ? "diff" : ""}`}
                  title={`跳转到 ${att.filePath ?? att.label}`}
                  onClick={() => triggerAttachmentJump(att)}
                >
                  <AttachmentKindIcon kind={att.kind} size={11} />
                  <span className="composer-att-label">{att.label}</span>
                </button>
              );
            }
            return (
              <span
                key={att.id}
                className={`msg-user-att-chip mono ${isDiff ? "diff" : ""}`}
                title={att.filePath ?? att.label}
              >
                <AttachmentKindIcon kind={att.kind} size={11} />
                <span className="composer-att-label">{att.label}</span>
              </span>
            );
          }
          return (
            <button
              key={att.id}
              type="button"
              className={`msg-user-att-chip clickable mono ${isDiff ? "diff" : ""} ${isOpen ? "open" : ""}`}
              aria-expanded={isOpen}
              title={att.detail ?? att.label}
              onClick={() =>
                setExpandedId((cur) => (cur === att.id ? null : att.id))
              }
            >
              <AttachmentKindIcon kind={att.kind} size={11} />
              <span className="composer-att-label">{att.label}</span>
            </button>
          );
        })}
      </div>
      {activeAtt && (
        <div className="msg-user-att-preview" data-testid="msg-att-preview">
          <div className="msg-user-att-preview-head">
            <span className="msg-user-att-preview-title mono">
              <AttachmentKindIcon kind={activeAtt.kind} size={11} />
              <span>{activeAtt.label}</span>
            </span>
            <span className="msg-user-att-preview-actions">
              {canActivateJump(activeAtt) && (
                <button
                  type="button"
                  className="msg-user-att-jump"
                  data-testid="msg-att-jump"
                  onClick={() => triggerAttachmentJump(activeAtt)}
                >
                  <CornerUpRight size={10} />
                  <span>跳转</span>
                </button>
              )}
              <button
                type="button"
                className="composer-att-remove"
                aria-label="收起附件预览"
                onClick={() => setExpandedId(null)}
              >
                <X size={11} />
              </button>
            </span>
          </div>
          {activeAtt.kind === "diff_snippet" &&
            (activeAtt.focusText || activeAtt.hunkHeader) && (
              <div className="msg-user-att-preview-sub mono">
                {activeAtt.focusText && (
                  <span
                    className="composer-att-pop-focus"
                    title={activeAtt.focusText}
                  >
                    焦点: {activeAtt.focusText}
                  </span>
                )}
                {activeAtt.hunkHeader && (
                  <span
                    className="composer-att-pop-hunk"
                    title={activeAtt.hunkHeader}
                  >
                    {activeAtt.hunkHeader}
                  </span>
                )}
              </div>
            )}
          {activeAtt.kind === "diff_comments" &&
          activeAtt.comments &&
          activeAtt.comments.length > 0 ? (
            <div className="composer-att-pop-comments">
              {activeAtt.comments.map((c, idx) => (
                <div
                  key={c.id || `${c.filePath}:${c.line}:${idx}`}
                  className={`composer-att-pop-comment ${onJumpToAttachment ? "clickable" : ""}`}
                >
                  {onJumpToAttachment ? (
                    <button
                      type="button"
                      className="composer-att-pop-comment-main"
                      onClick={() => onJumpToAttachment(activeAtt, c)}
                      title={`跳转到 ${formatSentCommentRange(c)}`}
                    >
                      <span className="composer-att-pop-comment-loc mono">
                        {formatSentCommentRange(c)}
                      </span>
                      <span className="composer-att-pop-comment-body">
                        {c.body}
                      </span>
                    </button>
                  ) : (
                    <div className="composer-att-pop-comment-main">
                      <span className="composer-att-pop-comment-loc mono">
                        {formatSentCommentRange(c)}
                      </span>
                      <span className="composer-att-pop-comment-body">
                        {c.body}
                      </span>
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : activeIsCode ? (
            <pre className="msg-user-att-preview-code">{activeBody}</pre>
          ) : (
            <div className="msg-user-att-preview-body">{activeBody}</div>
          )}
        </div>
      )}
    </>
  );
}

const STARTER_PROMPTS = [
  "梳理当前工作区结构与核心入口",
  "检查最近改动并排查潜在回归",
  "运行测试并定位失败原因",
] as const;
const flattenFiles = (nodes: WorkspaceFileNode[]): string[] =>
  nodes.flatMap((n) => [
    ...(n.kind === "file" ? [n.path] : []),
    ...(n.children ? flattenFiles(n.children) : []),
  ]);
function ElapsedTimer({
  startedAt,
  initialElapsedMs,
}: {
  startedAt?: number;
  initialElapsedMs?: number;
}) {
  const elapsedMs = useLiveElapsedMs({
    active: true,
    startedAtMs: startedAt,
    settledMs: initialElapsedMs,
    cadence: "second",
  });
  return (
    <span className="tnum">
      {formatElapsed(elapsedMs, { live: true })}
    </span>
  );
}

const MAX_INLINE_ARTIFACT_PILLS = 3;
const MAX_INLINE_IMAGE_ARTIFACTS = 4;

export { isSafeInlineRasterImageMime, SAFE_INLINE_RASTER_IMAGE_MIMES };

export function InlineImageArtifactCard({
  sessionId,
  artifact,
  hostOffline = false,
  onOpenLightbox,
}: {
  sessionId: string;
  artifact: MetisSessionArtifact;
  hostOffline?: boolean;
  onOpenLightbox?: (img: LightboxImage) => void;
}) {
  const bridgeCtx = useContext(MetisBridgeContext);
  const bridge = bridgeCtx?.bridge;
  const label = getArtifactDisplayTitle(artifact);
  const allowInlineRaster = isSafeInlineRasterImageMime(artifact.mimeType);
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(() =>
    !allowInlineRaster
      ? "error"
      : hostOffline || !bridge
        ? "error"
        : "loading",
  );

  useEffect(() => {
    if (!allowInlineRaster || hostOffline || !bridge) {
      setDataUrl(null);
      setStatus("error");
      return;
    }
    let cancelled = false;
    setStatus("loading");
    void bridge
      .readSessionArtifact(sessionId, {
        artifactId: artifact.id,
        relativePath: artifact.relativePath,
      })
      .then((res) => {
        if (cancelled) return;
        const safeUrl =
          res && isSafeInlineRasterImageMime(res.artifact.mimeType)
            ? buildSafeImageDataUrl(res.artifact.mimeType, res.content)
            : null;
        if (safeUrl) {
          setDataUrl(safeUrl);
          setStatus("ready");
        } else {
          setDataUrl(null);
          setStatus("error");
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDataUrl(null);
          setStatus("error");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    bridge,
    sessionId,
    artifact.id,
    artifact.relativePath,
    artifact.revision,
    allowInlineRaster,
    hostOffline,
    retryNonce,
  ]);

  const openInPane = () =>
    dispatchOpenArtifact({
      sessionId,
      artifactId: artifact.id,
      relativePath: artifact.relativePath,
    });

  if (!allowInlineRaster) {
    return (
      <button
        type="button"
        className="msg-artifact-pill"
        title={`${label} · ${artifact.relativePath}`}
        data-testid="assistant-artifact-pill"
        data-artifact-id={artifact.id}
        onClick={openInPane}
      >
        <ImageIcon
          size={12}
          className="msg-artifact-pill-icon"
          aria-hidden="true"
        />
        <span className="msg-artifact-pill-name">{label}</span>
        <span className="msg-artifact-pill-sep" aria-hidden="true">
          ·
        </span>
        <span className="msg-artifact-pill-tag">产物</span>
        <ArrowUpRight
          size={11}
          className="msg-artifact-pill-arrow"
          aria-hidden="true"
        />
      </button>
    );
  }

  const sizeStr = formatArtifactBytes(artifact.bytes);
  const titleText = [label, sizeStr, artifact.relativePath]
    .filter(Boolean)
    .join(" · ");

  if (status === "ready" && dataUrl) {
    return (
      <button
        type="button"
        className="msg-media-thumb"
        data-testid="assistant-artifact-image-thumb"
        data-state="ready"
        data-artifact-id={artifact.id}
        title={`点击放大预览 ${titleText}`}
        aria-label={`放大预览图片产物 ${label}`}
        onClick={() => {
          if (onOpenLightbox) {
            onOpenLightbox({
              src: dataUrl,
              name: label,
              bytes: artifact.bytes,
              mediaType: artifact.mimeType,
              onInspect: openInPane,
              inspectLabel: "在产物面板中查看",
            });
          } else {
            openInPane();
          }
        }}
      >
        <img
          src={dataUrl}
          alt={label}
          className="msg-media-thumb-img"
        />
      </button>
    );
  }

  if (status === "loading") {
    return (
      <div
        className="msg-media-thumb is-loading"
        data-testid="assistant-artifact-image-thumb"
        data-state="loading"
        data-artifact-id={artifact.id}
        title={titleText}
        aria-label={`正在加载图片产物 ${label}`}
      >
        <ImageIcon
          size={16}
          className="msg-media-placeholder-icon"
          aria-hidden="true"
        />
        <span className="msg-media-placeholder-label">{label}</span>
      </div>
    );
  }

  const canRetry = Boolean(bridge && !hostOffline);
  if (canRetry) {
    return (
      <button
        type="button"
        className="msg-media-thumb is-error"
        data-testid="assistant-artifact-image-thumb"
        data-state="error"
        data-artifact-id={artifact.id}
        title={`${titleText} · 点击重试`}
        aria-label={`重试加载图片产物 ${label}`}
        onClick={() => setRetryNonce((n) => n + 1)}
      >
        <AlertCircle
          size={15}
          className="msg-media-placeholder-icon"
          aria-hidden="true"
        />
        <span className="msg-media-placeholder-label">
          {label ? `${label}（加载失败 · 点击重试）` : "图片加载失败 · 点击重试"}
        </span>
      </button>
    );
  }

  return (
    <div
      className="msg-media-thumb is-error"
      data-testid="assistant-artifact-image-thumb"
      data-state="error"
      data-artifact-id={artifact.id}
      title={titleText}
      role="status"
    >
      <AlertCircle
        size={15}
        className="msg-media-placeholder-icon"
        aria-hidden="true"
      />
      <span className="msg-media-placeholder-label">
        {hostOffline ? `${label}（节点离线）` : `${label}（加载失败）`}
      </span>
    </div>
  );
}

export function AssistantArtifactsBar({
  sessionId,
  artifacts,
  hostOffline = false,
  onOpenLightbox,
}: {
  sessionId: string;
  artifacts: readonly MetisSessionArtifact[];
  hostOffline?: boolean;
  onOpenLightbox?: (img: LightboxImage) => void;
}) {
  if (artifacts.length === 0) return null;
  const imageArtifacts = artifacts.filter(
    (a) => a.kind === "image" && isSafeInlineRasterImageMime(a.mimeType),
  );
  const docArtifacts = artifacts.filter(
    (a) => !(a.kind === "image" && isSafeInlineRasterImageMime(a.mimeType)),
  );
  const visibleImages = imageArtifacts.slice(0, MAX_INLINE_IMAGE_ARTIFACTS);
  const visibleDocs = docArtifacts.slice(0, MAX_INLINE_ARTIFACT_PILLS);
  const overflow =
    imageArtifacts.length -
    visibleImages.length +
    (docArtifacts.length - visibleDocs.length);
  return (
    <div
      className="msg-artifacts-bar"
      role="group"
      aria-label="本轮产物文档"
      data-testid="assistant-artifacts-bar"
    >
      {visibleImages.length > 0 && (
        <div
          className={`msg-media-grid${visibleImages.length === 1 ? " is-single" : ""}`}
        >
          {visibleImages.map((artifact) => (
            <InlineImageArtifactCard
              key={artifact.id}
              sessionId={sessionId}
              artifact={artifact}
              hostOffline={hostOffline}
              onOpenLightbox={onOpenLightbox}
            />
          ))}
        </div>
      )}
      {visibleDocs.map((artifact) => {
        const label = getArtifactDisplayTitle(artifact);
        return (
          <button
            key={artifact.id}
            type="button"
            className="msg-artifact-pill"
            title={`${label} · ${artifact.relativePath}`}
            data-testid="assistant-artifact-pill"
            data-artifact-id={artifact.id}
            onClick={() =>
              dispatchOpenArtifact({
                sessionId,
                artifactId: artifact.id,
                relativePath: artifact.relativePath,
              })
            }
          >
            {artifact.kind === "image" ? (
              <ImageIcon
                size={12}
                className="msg-artifact-pill-icon"
                aria-hidden="true"
              />
            ) : (
              <FileText
                size={12}
                className="msg-artifact-pill-icon"
                aria-hidden="true"
              />
            )}
            <span className="msg-artifact-pill-name">{label}</span>
            <span className="msg-artifact-pill-sep" aria-hidden="true">
              ·
            </span>
            <span className="msg-artifact-pill-tag">产物</span>
            <ArrowUpRight
              size={11}
              className="msg-artifact-pill-arrow"
              aria-hidden="true"
            />
          </button>
        );
      })}
      {overflow > 0 && (
        <button
          type="button"
          className="msg-artifact-pill msg-artifact-overflow tnum"
          title={`查看全部 ${artifacts.length} 个产物文档`}
          data-testid="assistant-artifact-overflow"
          onClick={() => dispatchOpenArtifact({ sessionId })}
        >
          +{overflow}
        </button>
      )}
    </div>
  );
}

function AssistantFooter({
  msg,
  isActiveTurn,
  isLatestCompleted,
  canFork,
  onFork,
  canRewind = false,
  onRewind,
}: {
  msg: MessageItem;
  isActiveTurn: boolean;
  isLatestCompleted: boolean;
  canFork: boolean;
  onFork: () => void;
  canRewind?: boolean;
  onRewind?: () => void;
}) {
  const [copied, setCopied] = useState(false),
    copyTimer = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      if (copyTimer.current !== undefined)
        window.clearTimeout(copyTimer.current);
    },
    [],
  );
  const hasContent = Boolean(msg.content.trim()),
    elapsedStr =
      typeof msg.elapsedMs === "number" && msg.elapsedMs > 0
        ? formatElapsed(msg.elapsedMs)
        : "";
  const metaText =
    elapsedStr && msg.timestamp
      ? `${elapsedStr} · ${msg.timestamp}`
      : elapsedStr || msg.timestamp;
  const handleCopy = () => {
    void navigator.clipboard?.writeText(msg.content).catch(() => {});
    setCopied(true);
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
  };
  return (
    <footer className="msg-assistant-footer">
      <div
        className={`msg-footer-meta ${isActiveTurn ? "msg-footer-running" : ""}`}
      >
        {isActiveTurn ? (
          <>
            <span
              className="status-dot dot-working msg-footer-dot"
              aria-hidden="true"
            />
            <ElapsedTimer
              startedAt={msg.startedAt}
              initialElapsedMs={msg.elapsedMs}
            />
          </>
        ) : metaText ? (
          <span className="tnum">{metaText}</span>
        ) : null}
      </div>
      {hasContent && (
        <div className={`msg-hover-bar ${isLatestCompleted ? "pinned" : ""}`}>
          <button
            type="button"
            className={`msg-action-btn ${copied ? "copied" : ""}`}
            onClick={handleCopy}
            aria-label="复制回复"
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
          {!isActiveTurn && canFork && (
            <button type="button" className="msg-action-btn" onClick={onFork}>
              <GitFork size={11} />
              <span>从此 Fork</span>
            </button>
          )}
          {!isActiveTurn && canFork && canRewind && onRewind && (
            <span className="msg-action-divider" aria-hidden="true" />
          )}
          {!isActiveTurn && canRewind && onRewind && (
            <button
              type="button"
              className="msg-action-btn msg-action-btn-rewind"
              data-testid="msg-assistant-rewind-btn"
              onClick={onRewind}
            >
              <RotateCcw size={11} />
              <span>回退到此处</span>
            </button>
          )}
        </div>
      )}
    </footer>
  );
}

export const STREAM_CHORD_WINDOW_MS = 400;

export interface StreamFoldChordState {
  readonly pending: "z" | null;
  readonly startedAtMs: number;
}

export type StreamFoldChordAction =
  | "none"
  | "pending"
  | "toggle-focused"
  | "collapse-all"
  | "expand-all";

export function createStreamFoldChordState(): StreamFoldChordState {
  return { pending: null, startedAtMs: 0 };
}

export function stepStreamFoldChord(
  state: StreamFoldChordState,
  key: string,
  nowMs: number,
  windowMs: number = STREAM_CHORD_WINDOW_MS,
): { readonly action: StreamFoldChordAction; readonly state: StreamFoldChordState } {
  const activePending =
    state.pending === "z" &&
    nowMs - state.startedAtMs >= 0 &&
    nowMs - state.startedAtMs <= windowMs;

  if (activePending) {
    if (key === "a") {
      return { action: "toggle-focused", state: createStreamFoldChordState() };
    }
    if (key === "M") {
      return { action: "collapse-all", state: createStreamFoldChordState() };
    }
    if (key === "R") {
      return { action: "expand-all", state: createStreamFoldChordState() };
    }
    return { action: "none", state: createStreamFoldChordState() };
  }

  if (key === "z") {
    return {
      action: "pending",
      state: { pending: "z", startedAtMs: nowMs },
    };
  }
  return { action: "none", state: createStreamFoldChordState() };
}

const MAX_SESSION_JUMPLIST_ENTRIES = 50;

export interface SessionJumplistState {
  readonly entries: readonly string[];
  readonly cursor: number;
}

export function createSessionJumplistState(): SessionJumplistState {
  return { entries: [], cursor: -1 };
}

export function pushSessionJump(
  state: SessionJumplistState,
  hop: { readonly fromSessionId: string; readonly toSessionId: string },
): SessionJumplistState {
  const from = hop.fromSessionId.trim();
  const to = hop.toSessionId.trim();
  if (!from || !to || from === to) return state;

  const base =
    state.cursor >= 0 ? state.entries.slice(0, state.cursor + 1) : [];
  if (base.length === 0 || base[base.length - 1] !== from) {
    base.push(from);
  }
  base.push(to);
  const trimmed =
    base.length > MAX_SESSION_JUMPLIST_ENTRIES
      ? base.slice(base.length - MAX_SESSION_JUMPLIST_ENTRIES)
      : base;
  return {
    entries: trimmed,
    cursor: trimmed.length - 1,
  };
}

export function jumpSessionBack(state: SessionJumplistState): {
  readonly targetSessionId: string | null;
  readonly state: SessionJumplistState;
} {
  if (state.cursor <= 0) {
    return { targetSessionId: null, state };
  }
  const nextCursor = state.cursor - 1;
  return {
    targetSessionId: state.entries[nextCursor] ?? null,
    state: { entries: state.entries, cursor: nextCursor },
  };
}

export function jumpSessionForward(state: SessionJumplistState): {
  readonly targetSessionId: string | null;
  readonly state: SessionJumplistState;
} {
  if (state.cursor < 0 || state.cursor >= state.entries.length - 1) {
    return { targetSessionId: null, state };
  }
  const nextCursor = state.cursor + 1;
  return {
    targetSessionId: state.entries[nextCursor] ?? null,
    state: { entries: state.entries, cursor: nextCursor },
  };
}

export function ReceiptCard({
  receipt,
  timestamp,
  density = "standard",
}: {
  receipt: AuditReceipt;
  timestamp: string;
  density?: ReadingDensity;
}) {
  const isCmd = receipt.kind === "command";
  const isCmdErr =
    isCmd &&
    (receipt.status === "error" ||
      receipt.decision === "error" ||
      receipt.decision.includes("失败"));
  const denied =
    isCmdErr ||
    (!isCmd &&
      (receipt.decision.includes("deny") || receipt.decision.includes("拒绝")));
  const isQ = receipt.kind === "question";
  const isCompact = density === "compact";

  const commandDisplay = isCmd
    ? receipt.commandLine?.trim() ||
      (receipt.commandName?.trim()
        ? `/${receipt.commandName.trim()}${receipt.commandArgs?.trim() ? ` ${receipt.commandArgs.trim()}` : ""}`
        : receipt.title?.trim() || "命令回执")
    : "";
  const commandCategory = isCmd
    ? (receipt.commandCategory ??
      classifySlashCommandCategory(receipt.commandName || commandDisplay))
    : undefined;
  const isMutationRule = isCmd && commandCategory === "mutation";

  const [expanded, setExpanded] = useState(
    isMutationRule ? isCmdErr : !isCompact || denied,
  );
  useEffect(() => {
    setExpanded(isMutationRule ? isCmdErr : density !== "compact" || denied);
  }, [density, denied, isCmdErr, isMutationRule]);

  const stampTitle = [receipt.hostLabel, receipt.cwd, timestamp]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join(" · ");

  if (isMutationRule) {
    const rawTitle = receipt.title?.trim() ?? "";
    const cleanedTitle =
      rawTitle &&
      rawTitle !== commandDisplay &&
      rawTitle !== `已执行 ${commandDisplay}`
        ? rawTitle
        : "";
    const rawDetail = receipt.detail?.trim() ?? "";
    const singleLineShortDetail =
      rawDetail && !rawDetail.includes("\n") && rawDetail.length <= 72
        ? rawDetail
        : "";
    const decisionFallback =
      isCmdErr
        ? "执行失败"
        : receipt.decision?.trim() &&
            receipt.decision.trim().toLowerCase() !== "success" &&
            receipt.decision.trim().toLowerCase() !== "ok"
          ? receipt.decision.trim()
          : "已应用";
    const inlineSummary =
      cleanedTitle || singleLineShortDetail || decisionFallback;
    const hasExpandableDetail = Boolean(
      rawDetail && rawDetail !== inlineSummary,
    );

    return (
      <div
        className={`receipt-editorial-rule ${isCmdErr ? "is-error" : ""} ${isCompact ? "compact" : ""}`.trim()}
        data-testid="command-receipt"
        data-command-category="mutation"
        title={stampTitle || undefined}
      >
        <div className="receipt-rule-row">
          <span className="receipt-rule-line" aria-hidden="true" />
          {hasExpandableDetail ? (
            <button
              type="button"
              className="receipt-rule-center is-interactive"
              data-stream-nav-item="true"
              data-stream-disclosure="true"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
            >
              <span className="receipt-rule-cmd mono">{commandDisplay}</span>
              <span className="receipt-rule-sep" aria-hidden="true">
                ·
              </span>
              <span className="receipt-rule-summary">{inlineSummary}</span>
              <ChevronRight
                size={11}
                className={`tool-chevron ${expanded ? "open" : ""}`}
                aria-hidden="true"
              />
            </button>
          ) : (
            <span className="receipt-rule-center">
              <span className="receipt-rule-cmd mono">{commandDisplay}</span>
              <span className="receipt-rule-sep" aria-hidden="true">
                ·
              </span>
              <span className="receipt-rule-summary">{inlineSummary}</span>
            </span>
          )}
          <span className="receipt-rule-line" aria-hidden="true" />
        </div>
        {hasExpandableDetail && expanded && (
          <div className="tool-spine-indent receipt-rule-detail-indent">
            <div className="receipt-detail mono">{rawDetail}</div>
          </div>
        )}
      </div>
    );
  }

  const label = isCmd
    ? commandDisplay
    : isQ
      ? `回复：${receipt.decision}`
      : denied
        ? "已拒绝"
        : receipt.decision.includes("allow_session") ||
            receipt.decision.includes("本会话")
          ? "本会话允许"
          : "单次允许";
  const rawDetail = receipt.detail?.trim() ?? "";
  const canToggle = isCompact && Boolean(rawDetail) && !denied;
  const toneClass = isCmd
    ? isCmdErr
      ? "deny"
      : "command"
    : isQ
      ? "question"
      : denied
        ? "deny"
        : "allow";

  const headMain = (
    <span className="receipt-log-head-main">
      {isCmd ? (
        isCmdErr ? (
          <AlertCircle
            size={12}
            className="receipt-log-icon is-danger"
            aria-hidden="true"
          />
        ) : null
      ) : isQ ? (
        <HelpCircle
          size={12}
          className="receipt-log-icon is-accent"
          aria-hidden="true"
        />
      ) : denied ? (
        <ShieldAlert
          size={12}
          className="receipt-log-icon is-danger"
          aria-hidden="true"
        />
      ) : (
        <CheckCircle2
          size={12}
          className="receipt-log-icon is-online"
          aria-hidden="true"
        />
      )}
      <span className={isCmd ? "receipt-log-cmd mono" : "receipt-log-label"}>
        {label}
      </span>
      {isCmd &&
        receipt.title?.trim() &&
        receipt.title.trim() !== commandDisplay &&
        receipt.title.trim() !== `已执行 ${commandDisplay}` && (
          <span className="receipt-log-subtitle">{receipt.title.trim()}</span>
        )}
    </span>
  );

  return (
    <div
      className={`receipt-editorial-log tone-${toneClass} ${isCompact ? "compact" : ""}`.trim()}
      data-testid={isCmd ? "command-receipt" : "audit-receipt"}
      data-command-category={commandCategory}
      title={stampTitle || undefined}
    >
      {canToggle ? (
        <button
          type="button"
          className="receipt-log-top receipt-log-btn"
          data-stream-nav-item="true"
          data-stream-disclosure="true"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {headMain}
          <ChevronRight
            size={11}
            className={`tool-chevron ${expanded ? "open" : ""}`}
            aria-hidden="true"
          />
        </button>
      ) : (
        <div className="receipt-log-top">{headMain}</div>
      )}
      {rawDetail && (!canToggle || expanded) && (
        <div className="receipt-detail mono">{rawDetail}</div>
      )}
    </div>
  );
}

export function ConversationPane({
  snapshot,
  session,
  activeWorkspace,
  sidebarOpen,
  onRenameSession,
  onSelectSession,
  onArchiveToggle,
  onRestoreSession,
  openedFromArchive = false,
  onReturnToArchive,
  onContinueInMainRepo,
  onDeleteSession,
  onCreateSession,
  onPickProjectFolder,
  onCompactContext,
  onSendPrompt,
  onStopRun,
  onRemoveQueued,
  onResolveApproval,
  onAnswerQuestion,
  onReconnectHost,
  onOpenDiffFile,
  onOpenFile,
  onOpenDiff,
  onOpenArtifacts,
  onOpenFiles,
  onBrowseDirectory,
  onOpenTerminal,
  onOpenSettings,
  diffPanelOpen = false,
  artifactsPanelOpen = false,
  workspaceHighlightNonce = 0,
  diffComments,
  diffCommentsCount,
  onClearDiffComments,
  onRemoveDiffComment,
  focusedMessageTarget,
  onJumpToAttachment,
  draftOverride,
  onDraftConsumed,
  incomingAttachment,
  onIncomingAttachmentConsumed,
  onAddAttachment,
  composerTextareaRef,
  onFocusComposer,
  onOpenModelSettings,
  isRegionActive,
  linkedWork,
  workDockOpen = false,
  onOpenWorkDock,
  onToggleWorkDock,
  onWorkActionCompleted,
  onRequestWorkFriction,
  onOpenWorkHome,
  onSelectWork,
  onOpenBridge,
  onFocusProjectInGraph,
  availableWorks,
  onBindToWork,
  onUnbindFromWork,
  onGoalHandoff,
  onHandoffWorkDispatch,
}: ConversationPaneProps) {
  const { bridge } = useMetisBridge();
  const kb = useKeyboard();
  const [densityOverride, setDensityOverride] = useState<ReadingDensity | null>(
    null,
  );
  const density: ReadingDensity =
    densityOverride ?? snapshot.defaultDensity ?? "standard";
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const [hasScrollBelow, setHasScrollBelow] = useState(false);
  const [localDraft, setLocalDraft] = useState<ComposerDraftOverride | null>(
      null,
    ),
    [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const [workspaceFilesTruncated, setWorkspaceFilesTruncated] = useState(false);
  const [localAttachment, setLocalAttachment] =
    useState<IncomingComposerAttachment | null>(null);
  const [quoteSel, setQuoteSel] = useState<ActiveQuoteSelection | null>(null);
  const [flashingMessageId, setFlashingMessageId] = useState<string | null>(
    null,
  );
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [rewindModal, setRewindModal] = useState<{
    readonly cursorId: string;
    readonly messageId: string;
    readonly removedTurnCount: number;
    readonly firstRemovedSnippet?: string;
  } | null>(null);
  const [rewinding, setRewinding] = useState(false);
  const [rewindError, setRewindError] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(
    null,
  );
  const [remoteExtraDirModal, setRemoteExtraDirModal] = useState<{
    readonly sessionId: string;
    readonly nodeId: string;
    readonly hostName: string;
  } | null>(null);
  const [foldSignal, setFoldSignal] = useState<FoldSignal>({
    version: 0,
    collapsed: false,
  });
  const [dismissedHandoffSessionId, setDismissedHandoffSessionId] = useState<
    string | null
  >(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const columnRef = useRef<HTMLDivElement | null>(null);
  const scrollFollowRef = useRef(createScrollFollowState());
  const msgRefs = useRef<Record<string, HTMLElement | null>>({});
  const quoteSeqRef = useRef(0);
  const rafSelectionRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | undefined>(undefined);
  const flashRafRef = useRef<number | null>(null);
  const foldChordRef = useRef<StreamFoldChordState>(
    createStreamFoldChordState(),
  );
  const jumplistRef = useRef<SessionJumplistState>(
    createSessionJumplistState(),
  );

  const sessionId = session?.id ?? null;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const sessionsRef = useRef(snapshot.sessions);
  sessionsRef.current = snapshot.sessions;
  const childSubagents = useMemo(
    () =>
      session && session.origin !== "subagent"
        ? collectChildSubagents(session.id, snapshot.sessions)
        : [],
    [session, snapshot.sessions],
  );
  const siblingSubagents = useMemo(
    () =>
      session && session.origin === "subagent" && session.parentSessionId
        ? collectChildSubagents(session.parentSessionId, snapshot.sessions)
        : [],
    [session, snapshot.sessions],
  );
  const sessionHostId = session?.hostId ?? "";
  const sessionCwd = session?.cwd ?? "";
  const nodeWorkState = sessionHostId
    ? snapshot.workByNode?.[sessionHostId]
    : undefined;
  const effectiveAvailableWorks = useMemo(
    () => availableWorks ?? nodeWorkState?.works ?? [],
    [availableWorks, nodeWorkState?.works],
  );
  const boundWorkId = session?.isDraft
    ? session.pendingWorkId
    : ((sessionId && nodeWorkState?.bridge?.sessionBindings?.[sessionId]) ??
        session?.workId);
  const effectiveLinkedWork = useMemo(() => {
    if (linkedWork !== undefined) return linkedWork;
    if (!boundWorkId) return null;
    return effectiveAvailableWorks.find((w) => w.id === boundWorkId) ?? null;
  }, [linkedWork, boundWorkId, effectiveAvailableWorks]);
  const effectiveLinkedWorkCard = effectiveLinkedWork
    ? (nodeWorkState?.cardsByWorkId?.[effectiveLinkedWork.id] ?? null)
    : null;
  const effectiveLinkedWorkChildren = useMemo(() => {
    if (!effectiveLinkedWork) return [] as readonly WorkRecordDto[];
    const edges = nodeWorkState?.graph?.edges ?? [];
    if (edges.length === 0) return [] as readonly WorkRecordDto[];
    const workById = new Map(effectiveAvailableWorks.map((w) => [w.id, w]));
    return edges
      .filter((e) => e.kind === "parent_of" && e.fromId === effectiveLinkedWork.id)
      .map((e) => workById.get(e.toId))
      .filter((w): w is WorkRecordDto => Boolean(w));
  }, [effectiveAvailableWorks, effectiveLinkedWork, nodeWorkState?.graph?.edges]);
  const effectiveWorkContextMeta = useMemo<HostSessionWorkContextMeta | null>(() => {
    if (!session || !effectiveLinkedWork) return null;
    if (session.workContextMeta) return session.workContextMeta;
    if (!session.isDraft) return null;
    return {
      workId: effectiveLinkedWork.id,
      injected: false,
      deliveryMode: "pending_first_turn",
      injectedRevision: 0,
      currentWorkRevision: effectiveLinkedWork.revision,
      currentStage: effectiveLinkedWork.status,
      stale: false,
      byteLength: 0,
      sections: [
        "WORK_HEADER",
        ...(effectiveLinkedWork.livingSpec.trim() ? ["LIVING_SPEC"] : []),
        ...(effectiveLinkedWork.acceptance.length > 0
          ? ["ACCEPTANCE_AND_OUTPUTS"]
          : []),
        "STAGE_DIRECTIVE",
      ],
      artifactCount: effectiveLinkedWorkCard?.l3.artifactRefs.length ?? 0,
      blockerCount: 0,
    };
  }, [
    effectiveLinkedWork,
    effectiveLinkedWorkCard?.l3.artifactRefs.length,
    session,
  ]);
  const boundTopLevelSessions = useMemo<readonly SessionItem[]>(() => {
    if (!effectiveLinkedWork || !sessionHostId) return [];
    const bindings = nodeWorkState?.bridge?.sessionBindings ?? {};
    const list: SessionItem[] = [];
    const seen = new Set<string>();
    const addIfMatch = (s: SessionItem | null | undefined) => {
      if (!s || s.archived || s.origin === "subagent" || s.origin === "sidecar") {
        return;
      }
      if (s.hostId !== sessionHostId) return;
      if (
        bindings[s.id] === effectiveLinkedWork.id ||
        s.workId === effectiveLinkedWork.id ||
        s.pendingWorkId === effectiveLinkedWork.id
      ) {
        if (!seen.has(s.id)) {
          seen.add(s.id);
          list.push(s);
        }
      }
    };
    for (const s of snapshot.sessions) addIfMatch(s);
    addIfMatch(snapshot.draftSession);
    return list;
  }, [
    effectiveLinkedWork,
    nodeWorkState?.bridge?.sessionBindings,
    sessionHostId,
    snapshot.draftSession,
    snapshot.sessions,
  ]);
  const [threadWorkBusy, setThreadWorkBusy] = useState(false);
  const [dismissedStageReadyKey, setDismissedStageReadyKey] = useState<
    string | null
  >(null);
  const [threadSendBackModal, setThreadSendBackModal] = useState<{
    readonly open: boolean;
    readonly mode: "active" | "shaping";
    readonly criterion: string | null;
  }>({ open: false, mode: "active", criterion: null });

  const refreshLinkedWorkAfterAction = useCallback(
    async (hostId: string) => {
      await Promise.allSettled([
        bridge.loadWorkDigest?.(hostId),
        bridge.loadWorkBridge?.(hostId),
      ]);
      onWorkActionCompleted?.(hostId);
    },
    [bridge, onWorkActionCompleted],
  );

  const handleThreadWorkAction = useCallback(
    async (
      action: "approve" | "transition" | "override_block" | "reopen",
      opts?: {
        readonly toStatus?: WorkRecordDto["status"];
        readonly isolation?: "isolated" | "in_place" | "auto";
        readonly cwd?: string;
        readonly successMessage?: string;
      },
    ) => {
      if (!effectiveLinkedWork || !sessionHostId || !bridge.performWorkAction || threadWorkBusy) {
        return;
      }
      setThreadWorkBusy(true);
      try {
        const res = await bridge.performWorkAction(sessionHostId, {
          workId: effectiveLinkedWork.id,
          action,
          ...(opts?.toStatus ? { toStatus: opts.toStatus } : {}),
          ...(opts?.isolation ? { isolation: opts.isolation } : {}),
          ...(opts?.cwd ? { cwd: opts.cwd } : {}),
        });
        if (!res.ok) {
          if (
            res.code === "INTENTIONAL_FRICTION_REQUIRED" &&
            action === "approve" &&
            onRequestWorkFriction
          ) {
            const isConflict = effectiveLinkedWorkCard?.kind === "conflict";
            onRequestWorkFriction(
              isConflict ? "resolve_conflict" : "approve",
              effectiveLinkedWork,
              effectiveLinkedWorkCard,
              {
                ...(isConflict
                  ? { resolution: "supersede_peer" as const }
                  : {}),
                ...(res.requiredChecklist
                  ? { explicitChecklist: res.requiredChecklist }
                  : {}),
                hostId: sessionHostId,
              },
            );
            return;
          }
          if (res.code === "IN_PLACE_COMMIT_CONFIRMATION_REQUIRED" && !workDockOpen) {
            onOpenWorkDock?.();
          }
          emitInfoToast(res.error ?? "事项操作失败，请稍后重试");
          return;
        }
        const integrationRes = res.result?.integrationResult;
        if (integrationRes?.outcome === "awaiting_landing" && !workDockOpen) {
          onOpenWorkDock?.();
        }
        emitInfoToast(integrationRes?.message ?? opts?.successMessage ?? "事项状态已更新");
        await refreshLinkedWorkAfterAction(sessionHostId);
      } finally {
        setThreadWorkBusy(false);
      }
    },
    [
      bridge,
      effectiveLinkedWork,
      effectiveLinkedWorkCard,
      onOpenWorkDock,
      onRequestWorkFriction,
      refreshLinkedWorkAfterAction,
      sessionHostId,
      threadWorkBusy,
      workDockOpen,
    ],
  );

  const handleThreadSendBackSubmit = useCallback(
    async (payload: WorkSendBackSubmitPayload): Promise<WorkSendBackResult> => {
      if (!effectiveLinkedWork || !sessionHostId || !bridge.performWorkAction) {
        return { ok: false, error: "当前节点不支持退回操作" };
      }
      setThreadWorkBusy(true);
      try {
        const res = await bridge.performWorkAction(sessionHostId, {
          workId: effectiveLinkedWork.id,
          action: "redirect",
          toStatus: payload.toStatus,
          note: payload.note,
          ...(payload.criterion ? { criterion: payload.criterion } : {}),
          dispatchFollowup: payload.dispatchFollowup,
        });
        if (!res.ok) {
          return { ok: false, error: res.error ?? "退回失败" };
        }
        const deliveredSid = res.result?.deliveredToSessionId;
        const followupErr = res.result?.followupError;
        if (followupErr) {
          emitInfoToast(
            `已退回至「${WORK_STATUS_LABEL[payload.toStatus]}」，但主对话投递提示：${followupErr}`,
          );
        } else if (deliveredSid) {
          emitInfoToast(
            payload.toStatus === "shaping"
              ? "已退回「立项」并自动送入主对话重议方案"
              : "已退回「执行」并自动送入主对话继续修改",
          );
        } else {
          emitInfoToast(
            `已退回至「${WORK_STATUS_LABEL[payload.toStatus]}」并记录反馈`,
          );
        }
        await refreshLinkedWorkAfterAction(sessionHostId);
        return {
          ok: true,
          deliveredToSessionId: deliveredSid,
          followupError: followupErr,
        };
      } finally {
        setThreadWorkBusy(false);
      }
    },
    [bridge, effectiveLinkedWork, refreshLinkedWorkAfterAction, sessionHostId],
  );
  const canMutateWorkBinding =
    Boolean(onBindToWork || bridge.bindSessionToWork) &&
    nodeWorkState?.status !== "unsupported";
  const handleBindSessionWork = useCallback(
    async (workId: WorkId) => {
      if (!sessionId || !sessionHostId) return;
      if (onBindToWork) {
        await onBindToWork(sessionId, workId);
        return;
      }
      if (!bridge.bindSessionToWork) return;
      const res = await bridge.bindSessionToWork(sessionHostId, {
        action: "bind",
        sessionId,
        workId,
      });
      if (res.ok) {
        emitInfoToast("已关联到事项");
      }
    },
    [sessionId, sessionHostId, onBindToWork, bridge],
  );
  const handleUnbindSessionWork = useCallback(async () => {
    if (!sessionId || !sessionHostId) return;
    if (onUnbindFromWork) {
      await onUnbindFromWork(sessionId);
      return;
    }
    if (session?.isDraft) {
      bridge.setDraftPendingWorkId?.(sessionId, null);
      emitInfoToast("已取消事项关联");
      return;
    }
    if (!bridge.bindSessionToWork) return;
    const res = await bridge.bindSessionToWork(sessionHostId, {
      action: "unbind",
      sessionId,
    });
    if (res.ok) {
      emitInfoToast("已取消事项关联");
    }
  }, [session?.isDraft, sessionId, sessionHostId, onUnbindFromWork, bridge]);
  const linkedWorkMountCwd = useMemo(() => {
    if (!effectiveLinkedWork?.workspaceMountId) return "";
    const workBridge = nodeWorkState?.bridge;
    if (workBridge) {
      const findMount = (
        nodes: readonly {
          readonly work: WorkRecordDto;
          readonly mount?: {
            readonly id: string;
            readonly driver: string;
            readonly rootPath: string;
          } | null;
        }[],
      ): string => {
        for (const node of nodes) {
          if (node.work.id !== effectiveLinkedWork.id) continue;
          if (
            node.mount &&
            node.mount.driver !== "null" &&
            node.mount.id === effectiveLinkedWork.workspaceMountId
          ) {
            const root = node.mount.rootPath?.trim() ?? "";
            if (root && !isInternalMetisControlCwd(root)) return root;
          }
        }
        return "";
      };
      for (const cluster of workBridge.connectedClusters ?? []) {
        const found = findMount(cluster.nodes ?? []);
        if (found) return found;
      }
      const standaloneFound = findMount(workBridge.standaloneWorks ?? []);
      if (standaloneFound) return standaloneFound;
    }
    const leasePath = effectiveLinkedWork.activeLeases?.find(
      (l) =>
        l.status === "active" &&
        l.mountId === effectiveLinkedWork.workspaceMountId &&
        l.checkoutPath?.trim() &&
        !isInternalMetisControlCwd(l.checkoutPath),
    )?.checkoutPath?.trim();
    return leasePath || "";
  }, [
    effectiveLinkedWork?.activeLeases,
    effectiveLinkedWork?.id,
    effectiveLinkedWork?.workspaceMountId,
    nodeWorkState?.bridge,
  ]);
  const sessionGitStatus = useMemo(() => {
    if (!sessionHostId) return undefined;
    // When the linked work has an explicit mounted directory, check git status
    // against that mounted root instead of a retained pre-mount session cwd
    // (e.g. $METIS_HOME/work/scratch or another repo) so the handoff "隔离分支"
    // toggle reflects the real target mount rather than a stale session repo.
    const targetCwd = effectiveLinkedWork?.workspaceMountId
      ? linkedWorkMountCwd
      : sessionCwd.trim();
    if (!targetCwd || isInternalMetisControlCwd(targetCwd)) return undefined;
    return (
      snapshot.gitStatusByCwd[workspaceGitKey(sessionHostId, targetCwd)] ??
      (!effectiveLinkedWork?.workspaceMountId
        ? snapshot.gitStatusByCwd[workspaceGitKey(sessionHostId, sessionCwd)]
        : undefined)
    );
  }, [
    effectiveLinkedWork?.workspaceMountId,
    linkedWorkMountCwd,
    sessionHostId,
    sessionCwd,
    snapshot.gitStatusByCwd,
  ]);
  const supportsIsolatedCheckout = Boolean(sessionGitStatus?.isGitRepo);
  const [stageReadyIsolate, setStageReadyIsolate] = useState(() =>
    resolveDefaultIsolateChecked(effectiveLinkedWork, supportsIsolatedCheckout),
  );
  useEffect(() => {
    setStageReadyIsolate(
      resolveDefaultIsolateChecked(effectiveLinkedWork, supportsIsolatedCheckout),
    );
  }, [
    effectiveLinkedWork?.id,
    effectiveLinkedWork?.traits?.preferredIsolation,
    supportsIsolatedCheckout,
  ]);
  const handleFetchContextPreview = useCallback(async (): Promise<WorkContextPreviewDto | null> => {
    if (!effectiveLinkedWork || !sessionHostId || !bridge.getWorkDetail) {
      return null;
    }
    const res = await bridge.getWorkDetail(sessionHostId, effectiveLinkedWork.id, {
      includeContextPreview: true,
      ...(session?.roleId ? { previewRoleId: session.roleId } : {}),
    });
    return res.ok ? (res.detail?.contextPreview ?? null) : null;
  }, [bridge, effectiveLinkedWork, session?.roleId, sessionHostId]);
  const handleThreadHandoffDispatch = useCallback(
    async (opts?: WorkHandoffDispatchOptions) => {
      if (!effectiveLinkedWork || !sessionHostId || threadWorkBusy) return;
      const mergedOpts: WorkHandoffDispatchOptions = {
        ...opts,
        ...(opts?.handoffFromSessionId === undefined && session && !session.isDraft
          ? { handoffFromSessionId: session.id }
          : {}),
        ...(opts?.handoffSummary === undefined &&
        effectiveLinkedWork.stageReady?.summary
          ? { handoffSummary: effectiveLinkedWork.stageReady.summary }
          : {}),
      };
      // Never forward a stale pre-mount sessionCwd (such as $METIS_HOME/work/scratch
      // or an old workspace retained across delayed mount) when the work is already
      // mounted or when sessionCwd is an internal Metis control directory. Passing
      // null/omitting cwd lets App/server resolve existingMount.rootPath cleanly.
      const rawExplicitOptCwd = opts?.cwd?.trim() || "";
      const safeFallbackCwd = rawExplicitOptCwd
        ? isInternalMetisControlCwd(rawExplicitOptCwd)
          ? null
          : rawExplicitOptCwd
        : effectiveLinkedWork.workspaceMountId
          ? null
          : sessionCwd.trim() && !isInternalMetisControlCwd(sessionCwd)
            ? sessionCwd.trim()
            : null;
      if (onHandoffWorkDispatch) {
        setThreadWorkBusy(true);
        try {
          await onHandoffWorkDispatch(
            effectiveLinkedWork,
            safeFallbackCwd,
            mergedOpts,
          );
        } finally {
          setThreadWorkBusy(false);
        }
        return;
      }
      if (!bridge.dispatchWork) return;
      setThreadWorkBusy(true);
      try {
        const resolvedCwd = safeFallbackCwd ?? undefined;
        const res = await bridge.dispatchWork(sessionHostId, {
          title: effectiveLinkedWork.title,
          workId: effectiveLinkedWork.id,
          ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
          roleId: mergedOpts.roleId ?? "orchestrator",
          ...(mergedOpts.isolation ? { isolation: mergedOpts.isolation } : {}),
          ...(mergedOpts.createWorktree !== undefined
            ? { createWorktree: mergedOpts.createWorktree }
            : {}),
          ...(mergedOpts.handoffFromSessionId
            ? { handoffFromSessionId: mergedOpts.handoffFromSessionId }
            : {}),
          ...(mergedOpts.handoffSummary
            ? { handoffSummary: mergedOpts.handoffSummary }
            : {}),
          ...(effectiveLinkedWork.projectKey
            ? { projectKey: effectiveLinkedWork.projectKey }
            : {}),
        });
        if (!res?.ok || !res.data) {
          emitInfoToast(
            !effectiveLinkedWork.workspaceMountId &&
              !resolvedCwd &&
              res?.code === "ERR_INVALID_INPUT"
              ? "请先为事项关联工作目录后再移交执行"
              : (res?.error ?? "移交执行失败，请稍后重试"),
          );
          return;
        }
        await refreshLinkedWorkAfterAction(sessionHostId);
        if (
          mergedOpts.openSessionAfterDispatch !== false &&
          res.data.sessionId
        ) {
          if (onSelectSession) onSelectSession(res.data.sessionId);
          else void bridge.selectSession(res.data.sessionId, { hostId: sessionHostId });
        }
      } finally {
        setThreadWorkBusy(false);
      }
    },
    [
      bridge,
      effectiveLinkedWork,
      onHandoffWorkDispatch,
      onSelectSession,
      refreshLinkedWorkAfterAction,
      session,
      sessionCwd,
      sessionHostId,
      threadWorkBusy,
    ],
  );

  const handleRefreshGit = useCallback(
    (opts?: {
      mode?: "head" | "full";
      includeBranches?: boolean;
      cwd?: string;
    }) => {
      const targetCwd = opts?.cwd?.trim() || sessionCwd.trim();
      if (!sessionHostId || !targetCwd || !sessionId)
        return Promise.resolve(null);
      return bridge.refreshWorkspaceGit(sessionHostId, targetCwd, {
        ...(opts?.mode ? { mode: opts.mode } : {}),
        ...(opts?.includeBranches !== undefined
          ? { includeBranches: opts.includeBranches }
          : {}),
        sessionId,
      });
    },
    [bridge, sessionHostId, sessionCwd, sessionId],
  );

  const handleCheckoutBranch = useCallback(
    (req: {
      branch: string;
      create?: boolean;
      baseRef?: string;
      cwd?: string;
    }) => {
      const targetCwd = req.cwd?.trim() || sessionCwd.trim();
      if (!sessionHostId || !targetCwd || !sessionId) {
        return Promise.resolve({ ok: false, error: "当前会话无有效工作路径" });
      }
      return bridge.checkoutWorkspaceBranch(sessionHostId, targetCwd, {
        branch: req.branch,
        ...(req.create ? { create: true } : {}),
        ...(req.baseRef ? { baseRef: req.baseRef } : {}),
        sessionId,
      });
    },
    [bridge, sessionHostId, sessionCwd, sessionId],
  );

  const handleAcknowledgeBranchDrift = useCallback(() => {
    if (!sessionId) return;
    bridge.acknowledgeBranchDrift(sessionId);
  }, [bridge, sessionId]);

  const handleChangeDraftGit = useCallback(
    (config: DraftGitConfig) => {
      bridge.setDraftGitConfig(config);
    },
    [bridge],
  );
  const isArchived = Boolean(session && !session.isDraft && session.archived);
  const isArchivedCwdMissing = Boolean(
    isArchived &&
      session &&
      (() => {
        if (session.cwdExists === false) return true;
        if (session.cwdExists === true) return false;
        const cwd = session.cwd?.trim();
        if (cwd) {
          const gitStatus =
            snapshot.gitStatusByCwd[workspaceGitKey(session.hostId, cwd)];
          if (gitStatus?.pathExists === false) return true;
          const host = snapshot.hosts.find((h) => h.id === session.hostId);
          const matchedEntry = host?.workspaceEntries?.find((e) =>
            sameWorkspacePath(e.cwd, cwd),
          );
          if (matchedEntry?.pathExists === false) return true;
        }
        return false;
      })(),
  );
  const isSubagent = session?.origin === "subagent";
  const isSubagentContinuable = Boolean(
    isSubagent && session?.subagentMode === "continuable",
  );
  const isSubagentReadOnly = Boolean(isSubagent && !isSubagentContinuable);

  useEffect(() => {
    setRestoreError(null);
    setRestoring(false);
    setRewindModal(null);
    setRewinding(false);
    setRewindError(null);
    setLightboxImage(null);
  }, [sessionId, isArchived]);
  const hostOffline = session
    ? snapshot.hosts.find((h) => h.id === session.hostId)?.status === "offline"
    : false;
  const approval = session
    ? (snapshot.pendingApprovalsBySession[session.id] ?? null)
    : null;
  const question = session
    ? (snapshot.pendingQuestionsBySession[session.id] ?? null)
    : null;
  const effectiveFilesSessionId = session
    ? resolveHostTerminalSessionId(snapshot.sessions, session, null)
    : undefined;
  const canQuoteToComposer = Boolean(
    session &&
      !hostOffline &&
      !isArchived &&
      !isSubagentReadOnly &&
      !approval &&
      !question,
  );
  const sessionMessages = sessionId
    ? (snapshot.messagesBySession[sessionId] ?? [])
    : [];
  const sessionCapsForHooks = useMemo(() => {
    const effective =
      session?.isDraft && !session.provider && snapshot.activeProvider
        ? { ...session, provider: snapshot.activeProvider }
        : session;
    return resolveSessionCapabilities(effective, snapshot);
  }, [session, snapshot]);
  const sessionMessagesRef = useRef(sessionMessages);
  sessionMessagesRef.current = sessionMessages;

  useEffect(() => {
    if (!session || session.isDraft || isArchived || isSubagent || hostOffline) {
      return;
    }
    if (!sessionCapsForHooks.canRewind) return;
    const onOpenRewind = (ev: Event) => {
      const detail = (ev as CustomEvent<SessionRewindOpenDetail | undefined>)
        .detail;
      if (detail?.sessionId && detail.sessionId !== session.id) return;
      const list = sessionMessagesRef.current;
      if (detail?.cursorId && detail?.messageId) {
        const preview = computeRewindPreview(list, detail.messageId);
        setRewindError(null);
        setRewindModal({
          cursorId: detail.cursorId,
          messageId: detail.messageId,
          removedTurnCount: preview.removedTurnCount,
          ...(preview.firstRemovedSnippet
            ? { firstRemovedSnippet: preview.firstRemovedSnippet }
            : {}),
        });
        return;
      }
      const target = findPreviousRewindTarget(list);
      if (!target) return;
      setRewindError(null);
      setRewindModal({
        cursorId: target.cursorId,
        messageId: target.messageId,
        removedTurnCount: target.preview.removedTurnCount,
        ...(target.preview.firstRemovedSnippet
          ? { firstRemovedSnippet: target.preview.firstRemovedSnippet }
          : {}),
      });
    };
    window.addEventListener(SESSION_REWIND_OPEN_EVENT, onOpenRewind);
    return () =>
      window.removeEventListener(SESSION_REWIND_OPEN_EVENT, onOpenRewind);
  }, [
    session,
    isArchived,
    isSubagent,
    hostOffline,
    sessionCapsForHooks.canRewind,
  ]);
  const hasMessages = sessionMessages.length > 0;
  const lastSessionMsg = sessionMessages[sessionMessages.length - 1];
  const scrollSignal = `${sessionMessages.length}:${lastSessionMsg?.id ?? ""}:${lastSessionMsg?.content.length ?? 0}:${lastSessionMsg?.thinking?.length ?? 0}:${lastSessionMsg?.blocks?.length ?? 0}:${lastSessionMsg?.toolCalls?.length ?? 0}`;

  const inspectConversationSelection =
    useCallback((): ActiveQuoteSelection | null => {
      const scrollEl = scrollRef.current;
      if (!scrollEl || typeof window === "undefined") return null;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
      const trimmed = sel.toString().trim();
      if (trimmed.length < 2) return null;

      const anchorEl = nodeToElement(sel.anchorNode);
      const focusEl = nodeToElement(sel.focusNode);
      if (!anchorEl || !focusEl) return null;
      if (!scrollEl.contains(anchorEl) || !scrollEl.contains(focusEl))
        return null;
      if (isEditableDescendant(anchorEl) || isEditableDescendant(focusEl))
        return null;

      const anchorMsg = anchorEl.closest<HTMLElement>("[data-message-id]");
      const focusMsg = focusEl.closest<HTMLElement>("[data-message-id]");
      if (!anchorMsg || !focusMsg || anchorMsg !== focusMsg) return null;

      const range = sel.getRangeAt(0);
      const rect = getSelectionRect(range);
      if (!rect) return null;
      const boundsRect = scrollEl.getBoundingClientRect();
      if (rect.bottom <= boundsRect.top || rect.top >= boundsRect.bottom)
        return null;

      const messageId = anchorMsg.dataset.messageId ?? "";
      if (!messageId) return null;
      const role: "user" | "assistant" =
        anchorMsg.dataset.messageRole === "user" ? "user" : "assistant";
      const rawTurn = anchorMsg.dataset.turnIndex
        ? Number.parseInt(anchorMsg.dataset.turnIndex, 10)
        : NaN;
      return {
        text: trimmed,
        rect,
        boundsRect,
        messageId,
        role,
        turnIndex:
          Number.isInteger(rawTurn) && rawTurn > 0 ? rawTurn : undefined,
      };
    }, []);

  const scheduleInspectSelection = useCallback(() => {
    if (rafSelectionRef.current !== null)
      window.cancelAnimationFrame(rafSelectionRef.current);
    rafSelectionRef.current = window.requestAnimationFrame(() => {
      rafSelectionRef.current = null;
      setQuoteSel(inspectConversationSelection());
    });
  }, [inspectConversationSelection]);

  const captureSelectionToComposer = useCallback(
    (candidate?: ActiveQuoteSelection | null): boolean => {
      if (!canQuoteToComposer) return false;
      const target = candidate ?? inspectConversationSelection();
      if (!target) return false;
      quoteSeqRef.current += 1;
      const roleLabel = target.role === "user" ? "你" : "助手";
      const singleLine = target.text.replace(/\s+/g, " ").trim();
      const excerptPreview =
        singleLine.length > 26 ? `${singleLine.slice(0, 26)}…` : singleLine;
      const attachment: ComposerAttachment = {
        id: `quote-${Date.now()}-${quoteSeqRef.current}`,
        kind: "quote",
        label: `${roleLabel} · "${excerptPreview}"`,
        detail:
          target.text.length > 160
            ? `${target.text.slice(0, 160)}…`
            : target.text,
        content: target.text,
        sourceMessageId: target.messageId,
        sourceRole: target.role,
        sourceTurnIndex: target.turnIndex,
      };
      if (onAddAttachment) {
        onAddAttachment(attachment);
      } else {
        setLocalAttachment({
          item: attachment,
          nonce: Date.now() * 1000 + (quoteSeqRef.current % 1000),
        });
      }
      window.getSelection()?.removeAllRanges();
      setQuoteSel(null);
      onFocusComposer?.();
      window.setTimeout(() => composerTextareaRef?.current?.focus(), 0);
      return true;
    },
    [
      canQuoteToComposer,
      composerTextareaRef,
      inspectConversationSelection,
      onAddAttachment,
      onFocusComposer,
    ],
  );

  useEffect(
    () => () => {
      if (rafSelectionRef.current !== null)
        window.cancelAnimationFrame(rafSelectionRef.current);
      if (flashTimerRef.current !== undefined)
        window.clearTimeout(flashTimerRef.current);
      if (flashRafRef.current !== null)
        window.cancelAnimationFrame(flashRafRef.current);
    },
    [],
  );

  useEffect(() => {
    setQuoteSel(null);
    setLocalAttachment(null);
    setFlashingMessageId(null);
    if (flashTimerRef.current !== undefined) {
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = undefined;
    }
    if (flashRafRef.current !== null) {
      window.cancelAnimationFrame(flashRafRef.current);
      flashRafRef.current = null;
    }
  }, [sessionId]);

  useEffect(() => {
    if (!focusedMessageTarget) return;
    const { messageId } = focusedMessageTarget;
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    let targetEl: HTMLElement | null = null;
    const nodes = scrollEl.querySelectorAll<HTMLElement>("[data-message-id]");
    for (const node of nodes) {
      if (node.dataset.messageId === messageId) {
        targetEl = node;
        break;
      }
    }
    if (!targetEl) {
      targetEl = msgRefs.current[messageId] ?? null;
    }
    if (!targetEl) return;
    onDetachFromBottom(scrollFollowRef.current);
    targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
    if (flashTimerRef.current !== undefined)
      window.clearTimeout(flashTimerRef.current);
    if (flashRafRef.current !== null)
      window.cancelAnimationFrame(flashRafRef.current);
    setFlashingMessageId(null);
    flashRafRef.current = window.requestAnimationFrame(() => {
      flashRafRef.current = null;
      setFlashingMessageId(messageId);
      flashTimerRef.current = window.setTimeout(() => {
        setFlashingMessageId(null);
        flashTimerRef.current = undefined;
      }, 1400);
    });
  }, [focusedMessageTarget?.messageId, focusedMessageTarget?.nonce]);

  useEffect(() => {
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (
        !sel ||
        sel.isCollapsed ||
        sel.rangeCount === 0 ||
        sel.toString().trim().length < 2
      ) {
        setQuoteSel((prev) => (prev ? null : prev));
        return;
      }
      const scrollEl = scrollRef.current;
      const anchorEl = nodeToElement(sel.anchorNode);
      if (!scrollEl || !anchorEl || !scrollEl.contains(anchorEl)) {
        setQuoteSel((prev) => (prev ? null : prev));
      }
    };
    const onQuoteShortcut = (e: Event) => {
      if (e.defaultPrevented || !canQuoteToComposer) return;
      const active = inspectConversationSelection();
      if (!active) return;
      if (captureSelectionToComposer(active)) {
        e.preventDefault();
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    window.addEventListener("metis:quote-selection", onQuoteShortcut);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      window.removeEventListener("metis:quote-selection", onQuoteShortcut);
    };
  }, [
    canQuoteToComposer,
    captureSelectionToComposer,
    inspectConversationSelection,
  ]);

  const selectionActions = useMemo<readonly SelectionPopoverAction[]>(() => {
    if (!quoteSel) return [];
    const actions: SelectionPopoverAction[] = [];
    if (canQuoteToComposer) {
      actions.push({
        id: "quote",
        label: "引用到对话",
        primary: true,
        shortcut: formatBinding("mod+."),
        icon: <Quote size={12} />,
        onSelect: () => {
          captureSelectionToComposer(quoteSel);
        },
      });
    }
    actions.push({
      id: "copy",
      label: "复制",
      icon: <Copy size={12} />,
      onSelect: () => {
        void navigator.clipboard?.writeText(quoteSel.text).catch(() => {});
        setQuoteSel(null);
      },
    });
    return actions;
  }, [canQuoteToComposer, captureSelectionToComposer, quoteSel]);

  const snapToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    onProgrammaticSnap(scrollFollowRef.current, getScrollMetrics(el));
    setShowJumpBottom(false);
    setHasScrollBelow(false);
  }, []);

  const handleScroll = useCallback(() => {
    setQuoteSel((prev) => (prev ? null : prev));
    const el = scrollRef.current;
    if (!el) return;
    const metrics = getScrollMetrics(el);
    const next = onScrollFollowScroll(scrollFollowRef.current, metrics);
    setShowJumpBottom(next.showJumpBottom);
    setHasScrollBelow(distanceFromBottom(metrics) > 2);
  }, []);

  const handleJumpToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    onJumpToBottom(scrollFollowRef.current);
    setShowJumpBottom(false);
    setHasScrollBelow(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, []);

  const streamScrollAnchorValue = useMemo(
    () => ({
      onDetachFromBottom: () => {
        onDetachFromBottom(scrollFollowRef.current);
      },
    }),
    [],
  );

  useEffect(() => {
    const releasePointer = () => {
      onScrollFollowPointerUp(scrollFollowRef.current);
    };
    window.addEventListener("pointerup", releasePointer);
    window.addEventListener("pointercancel", releasePointer);
    return () => {
      window.removeEventListener("pointerup", releasePointer);
      window.removeEventListener("pointercancel", releasePointer);
    };
  }, []);

  useEffect(() => {
    setDensityOverride(null);
  }, [snapshot.defaultDensity, sessionId]);

  useLayoutEffect(() => {
    onForceStickToBottom(scrollFollowRef.current);
    setShowJumpBottom(false);
    setHasScrollBelow(false);
    snapToBottom();
  }, [sessionId, snapToBottom]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const metrics = getScrollMetrics(el);
    const decision = onContentGrowth(scrollFollowRef.current, metrics);
    if (decision.shouldSnap) {
      snapToBottom();
    } else {
      setShowJumpBottom(decision.showJumpBottom);
      setHasScrollBelow(distanceFromBottom(metrics) > 2);
    }
  }, [sessionId, scrollSignal, snapToBottom]);

  useEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl || typeof ResizeObserver === "undefined") return;
    const onResize = () => {
      const metrics = getScrollMetrics(scrollEl);
      const decision = onContentGrowth(scrollFollowRef.current, metrics);
      if (decision.shouldSnap) {
        snapToBottom();
      } else {
        setShowJumpBottom(decision.showJumpBottom);
        setHasScrollBelow(distanceFromBottom(metrics) > 2);
      }
    };
    const observer = new ResizeObserver(onResize);
    observer.observe(scrollEl);
    const colEl = columnRef.current;
    if (colEl) observer.observe(colEl);
    return () => observer.disconnect();
  }, [sessionId, hasMessages, snapToBottom]);

  useEffect(() => {
    setWorkspaceFiles([]);
    setWorkspaceFilesTruncated(false);
    if (!session || hostOffline) {
      return;
    }
    if (!effectiveFilesSessionId && !session.cwd) {
      return;
    }
    let alive = true;
    const loadRecursiveFiles = async () => {
      if (typeof bridge.searchWorkspaceFiles === "function") {
        const res = await bridge.searchWorkspaceFiles(
          session.hostId,
          effectiveFilesSessionId,
          {
            hostId: session.hostId,
            ...(session.cwd ? { cwd: session.cwd } : {}),
            filesOnly: true,
            limit: 2000,
          },
        );
        if (!alive) return;
        setWorkspaceFiles(flattenFiles(res.entries));
        setWorkspaceFilesTruncated(Boolean(res.truncated));
        return;
      }
      const nodes = await bridge.getWorkspaceFiles(
        session.hostId,
        "",
        effectiveFilesSessionId,
        {
          hostId: session.hostId,
          ...(session.cwd ? { cwd: session.cwd } : {}),
          recursive: true,
          filesOnly: true,
          limit: 2000,
        },
      );
      if (!alive) return;
      setWorkspaceFiles(flattenFiles(nodes));
      setWorkspaceFilesTruncated(false);
    };
    void loadRecursiveFiles().catch(() => {
      if (alive) {
        setWorkspaceFiles([]);
        setWorkspaceFilesTruncated(false);
      }
    });
    return () => {
      alive = false;
    };
  }, [bridge, session?.hostId, session?.cwd, effectiveFilesSessionId, hostOffline]);

  const handleSearchWorkspaceFiles = useMemo(() => {
    if (
      !session ||
      hostOffline ||
      !workspaceFilesTruncated ||
      typeof bridge.searchWorkspaceFiles !== "function"
    ) {
      return undefined;
    }
    return async (query: string): Promise<string[]> => {
      const trimmed = query.trim();
      if (!trimmed) return [];
      const res = await bridge.searchWorkspaceFiles!(
        session.hostId,
        effectiveFilesSessionId,
        {
          hostId: session.hostId,
          ...(session.cwd ? { cwd: session.cwd } : {}),
          query: trimmed,
          filesOnly: true,
          limit: 50,
        },
      );
      return flattenFiles(res.entries);
    };
  }, [
    bridge,
    session?.hostId,
    session?.cwd,
    effectiveFilesSessionId,
    workspaceFilesTruncated,
    hostOffline,
  ]);

  const handleOpenChatFile = useMemo(() => {
    if (!onOpenFile) return undefined;
    const baseCwd = session?.cwd?.trim() || undefined;
    return (target: ParsedFileReference) => {
      onOpenFile(target, baseCwd ? { baseCwd } : undefined);
    };
  }, [onOpenFile, session?.cwd]);

  const chatImageResolver = useMemo(
    () =>
      createMarkdownImageResolver({
        bridge,
        nodeId: session?.hostId,
        workspaceCwd: session?.cwd || undefined,
        sessionId: effectiveFilesSessionId,
      }),
    [bridge, session?.hostId, session?.cwd, effectiveFilesSessionId],
  );

  const handleOpenMediaFile = useMemo(() => {
    if (!handleOpenChatFile) return undefined;
    return (target: ParsedFileReference) => {
      const matched = resolveUniqueWorkspaceFilePath(
        target.rawPath,
        workspaceFiles,
      );
      handleOpenChatFile(matched ? { ...target, rawPath: matched } : target);
    };
  }, [handleOpenChatFile, workspaceFiles]);

  const handlePermissionModeChange = useCallback(
    (mode: PermissionMode) => {
      if (!sessionId) return;
      void bridge.setPermissionMode(sessionId, mode);
    },
    [bridge, sessionId],
  );

  const navigateToSession = useCallback(
    (targetSessionId: string) => {
      if (onSelectSession) onSelectSession(targetSessionId);
      else void bridge.selectSession(targetSessionId);
    },
    [bridge, onSelectSession],
  );

  const handleOpenSubagentSession = useCallback(
    (childSessionId: string) => {
      const currentId = sessionIdRef.current;
      if (currentId && childSessionId && currentId !== childSessionId) {
        jumplistRef.current = pushSessionJump(jumplistRef.current, {
          fromSessionId: currentId,
          toSessionId: childSessionId,
        });
      }
      navigateToSession(childSessionId);
    },
    [navigateToSession],
  );

  const handleEnsureSubagentLoaded = useCallback(
    (childSessionId: string) => {
      void bridge.ensureSessionMessagesLoaded?.(childSessionId);
    },
    [bridge],
  );

  const handleOpenWorkFromStream = useCallback(
    (workId: string) => {
      const targetId = workId.trim();
      if (!targetId) return;
      if (effectiveLinkedWork && targetId === effectiveLinkedWork.id && onOpenWorkDock) {
        onOpenWorkDock();
        return;
      }
      if (onSelectWork) {
        onSelectWork(targetId as WorkId);
        return;
      }
      onOpenWorkHome?.(targetId as WorkId);
    },
    [effectiveLinkedWork, onOpenWorkDock, onSelectWork, onOpenWorkHome],
  );

  const focusComposerFromStream = useCallback(() => {
    onFocusComposer?.();
    kb.focusRegion("composer");
    composerTextareaRef?.current?.focus();
  }, [composerTextareaRef, kb, onFocusComposer]);

  useEffect(() => {
    foldChordRef.current = createStreamFoldChordState();
  }, [sessionId]);

  useEffect(() => {
    if (kb.activeRegion !== "stream") {
      foldChordRef.current = createStreamFoldChordState();
      return;
    }

    const onStreamKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (kb.hasOverlay || kb.shortcutSheetOpen || kb.pendingChord) return;
      if (
        document.querySelector(
          ".modal-backdrop, .popover-menu, .session-context-menu",
        )
      ) {
        return;
      }

      const activeEl = document.activeElement;
      if (isEditableDescendant(activeEl)) return;
      const focusedRegion = activeEl
        ?.closest?.("[data-focus-region]")
        ?.getAttribute("data-focus-region");
      if (focusedRegion && focusedRegion !== "stream") return;

      // Ctrl-o / Ctrl-i session jumplist (subagent drilldown back/forward)
      if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        const lower = e.key.toLowerCase();
        if (lower === "o" || lower === "i") {
          const hop =
            lower === "o"
              ? jumpSessionBack(jumplistRef.current)
              : jumpSessionForward(jumplistRef.current);
          if (
            hop.targetSessionId &&
            (sessionsRef.current.length === 0 ||
              sessionsRef.current.some((s) => s.id === hop.targetSessionId))
          ) {
            e.preventDefault();
            jumplistRef.current = hop.state;
            foldChordRef.current = createStreamFoldChordState();
            navigateToSession(hop.targetSessionId);
          }
          return;
        }
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      // z-chords: za (toggle focused), zM (collapse all non-error), zR (expand all)
      const chordResult = stepStreamFoldChord(
        foldChordRef.current,
        e.key,
        Date.now(),
      );
      foldChordRef.current = chordResult.state;
      if (chordResult.action === "pending") {
        e.preventDefault();
        return;
      }
      if (chordResult.action === "collapse-all") {
        e.preventDefault();
        setFoldSignal((prev) => ({
          version: prev.version + 1,
          collapsed: true,
        }));
        return;
      }
      if (chordResult.action === "expand-all") {
        e.preventDefault();
        setFoldSignal((prev) => ({
          version: prev.version + 1,
          collapsed: false,
        }));
        return;
      }
      if (chordResult.action === "toggle-focused") {
        const scrollEl = scrollRef.current;
        if (
          scrollEl &&
          activeEl instanceof HTMLElement &&
          scrollEl.contains(activeEl)
        ) {
          const disclosure = activeEl.matches('[data-stream-disclosure="true"]')
            ? activeEl
            : activeEl.querySelector<HTMLElement>(
                '[data-stream-disclosure="true"]',
              );
          if (disclosure && !disclosure.hasAttribute("disabled")) {
            e.preventDefault();
            disclosure.click();
          }
        }
        return;
      }

      // i or / returns focus straight to composer
      if (!e.shiftKey && (e.key === "/" || e.key === "i")) {
        if (
          !isArchived &&
          !isSubagentReadOnly &&
          !approval &&
          !question &&
          !hostOffline &&
          composerTextareaRef?.current
        ) {
          e.preventDefault();
          focusComposerFromStream();
        }
        return;
      }

      const scrollEl = scrollRef.current;
      if (!scrollEl) return;

      // j / k step through focusable turns / trace groups / tool disclosures
      if (!e.shiftKey && (e.key === "j" || e.key === "k")) {
        const candidates = Array.from(
          scrollEl.querySelectorAll<HTMLElement>(
            '[data-stream-nav-item="true"]',
          ),
        ).filter((el) => !el.hasAttribute("disabled"));
        if (candidates.length === 0) return;

        const currentNav =
          activeEl instanceof HTMLElement && scrollEl.contains(activeEl)
            ? activeEl.closest<HTMLElement>('[data-stream-nav-item="true"]')
            : null;
        const currentIdx = currentNav ? candidates.indexOf(currentNav) : -1;

        let nextIdx: number;
        if (currentIdx === -1) {
          const viewportRect = scrollEl.getBoundingClientRect();
          if (e.key === "k") {
            let pick = candidates.length - 1;
            for (let i = candidates.length - 1; i >= 0; i -= 1) {
              const r = candidates[i]!.getBoundingClientRect();
              if (r.top <= viewportRect.bottom - 8) {
                pick = i;
                break;
              }
            }
            nextIdx = pick;
          } else {
            let pick = 0;
            for (let i = 0; i < candidates.length; i += 1) {
              const r = candidates[i]!.getBoundingClientRect();
              if (r.bottom >= viewportRect.top + 8) {
                pick = i;
                break;
              }
            }
            nextIdx = pick;
          }
        } else {
          nextIdx =
            e.key === "j"
              ? Math.min(candidates.length - 1, currentIdx + 1)
              : Math.max(0, currentIdx - 1);
        }

        const nextTarget = candidates[nextIdx];
        if (!nextTarget) return;
        e.preventDefault();
        onDetachFromBottom(scrollFollowRef.current);
        document.documentElement.dataset.kbNav = "true";
        nextTarget.focus({ preventScroll: true });
        nextTarget.scrollIntoView({ block: "nearest" });
        return;
      }

      // Enter toggles the currently focused disclosure item
      if (
        !e.shiftKey &&
        e.key === "Enter" &&
        activeEl instanceof HTMLElement &&
        scrollEl.contains(activeEl) &&
        activeEl.matches('[data-stream-nav-item="true"]')
      ) {
        if (
          activeEl.matches('[data-stream-disclosure="true"]') &&
          !activeEl.hasAttribute("disabled")
        ) {
          e.preventDefault();
          activeEl.click();
          return;
        }
        if (activeEl.tagName !== "BUTTON" && activeEl.tagName !== "A") {
          const disclosure = activeEl.querySelector<HTMLElement>(
            '[data-stream-disclosure="true"]:not([disabled])',
          );
          if (disclosure) {
            e.preventDefault();
            disclosure.click();
          }
        }
      }
    };

    window.addEventListener("keydown", onStreamKeyDown);
    return () => window.removeEventListener("keydown", onStreamKeyDown);
  }, [
    approval,
    composerTextareaRef,
    focusComposerFromStream,
    hostOffline,
    isArchived,
    isSubagentReadOnly,
    kb.activeRegion,
    kb.hasOverlay,
    kb.pendingChord,
    kb.shortcutSheetOpen,
    navigateToSession,
    question,
  ]);

  const handleExecuteArtifactCommand = useCallback(
    async (query: string) => {
      if (!session) return;
      let list: readonly MetisSessionArtifact[] = session.artifacts ?? [];
      if (
        list.length === 0 &&
        !session.isDraft &&
        !hostOffline &&
        bridge.listSessionArtifacts
      ) {
        try {
          list = await bridge.listSessionArtifacts(session.id);
        } catch {
          list = session.artifacts ?? [];
        }
      }
      if (list.length === 0) {
        emitInfoToast("当前会话暂无产物文档");
        return;
      }
      const trimmed = query.trim();
      const matched = findArtifactByQuery(list, trimmed);
      if (trimmed && !matched) {
        emitInfoToast(`未找到匹配「${trimmed}」的产物文档，已打开产物列表`);
        dispatchOpenArtifact({ sessionId: session.id });
        return;
      }
      dispatchOpenArtifact({
        sessionId: session.id,
        ...(matched
          ? { artifactId: matched.id, relativePath: matched.relativePath }
          : {}),
      });
    },
    [bridge, hostOffline, session],
  );

  const handleGoalHandoff = useCallback(
    (extraGoalNote?: string) => {
      if (
        !session ||
        session.isDraft ||
        session.archived ||
        session.origin === "subagent" ||
        hostOffline
      ) {
        return;
      }
      const sessionMessages = snapshot.messagesBySession[session.id] ?? [];
      const handoffPrompt = buildGoalScopedHandoffPrompt(
        session,
        sessionMessages,
        effectiveLinkedWork,
        extraGoalNote,
      );
      if (onGoalHandoff) {
        void onGoalHandoff({
          sourceSession: session,
          linkedWork: effectiveLinkedWork,
          handoffPrompt,
        });
        return;
      }
      onCreateSession(session.hostId, session.project);
      setLocalDraft({ text: handoffPrompt, nonce: Date.now() });
      emitInfoToast("已准备目标级交接草稿");
    },
    [
      effectiveLinkedWork,
      hostOffline,
      onCreateSession,
      onGoalHandoff,
      session,
      snapshot.messagesBySession,
    ],
  );

  useEffect(() => {
    const onEvent = () => {
      handleGoalHandoff();
    };
    window.addEventListener("metis:goal-handoff", onEvent);
    return () => {
      window.removeEventListener("metis:goal-handoff", onEvent);
    };
  }, [handleGoalHandoff]);

  if (!session) {
    const pendingSessionId =
      !snapshot.draftSession &&
      typeof snapshot.activeSessionId === "string" &&
      snapshot.activeSessionId.trim() &&
      !snapshot.activeSessionId.startsWith("draft:")
        ? snapshot.activeSessionId.trim()
        : null;
    if (pendingSessionId) {
      const pendingError =
        snapshot.sessionErrorsBySession?.[pendingSessionId] ?? null;
      const pendingHistoryStatus =
        snapshot.historyStatusBySession?.[pendingSessionId];
      const knownPendingNodeId =
        snapshot.pendingSessionHostId ??
        findSessionHostInWorkByNode(snapshot.workByNode, pendingSessionId) ??
        null;
      const fallbackPendingNodeId =
        knownPendingNodeId ??
        activeWorkspace?.hostId ??
        snapshot.activeWorkspace?.hostId ??
        null;
      const pendingHost = fallbackPendingNodeId
        ? snapshot.hosts.find((h) => h.id === fallbackPendingNodeId) ?? null
        : null;
      const isPendingError =
        Boolean(pendingError) || pendingHistoryStatus === "error";
      const isPendingMissing =
        !isPendingError && pendingHistoryStatus === "ready";
      const hasAnyOnlineVisibleHost = snapshot.hosts.some(
        (h) => h.status === "online" && h.lifecycle !== "hidden",
      );
      const isPendingHostOffline = Boolean(
        pendingHost &&
          (pendingHost.status === "offline" ||
            pendingHost.status === "degraded") &&
          (knownPendingNodeId !== null ||
            (!isPendingError && !hasAnyOnlineVisibleHost)),
      );

      if (isPendingHostOffline || isPendingError || isPendingMissing) {
        return (
          <section
            className="main-pane"
            data-testid="main-pane"
            data-region-active={isRegionActive ? "true" : undefined}
          >
            <div
              className="session-empty-canvas session-error-canvas"
              role="alert"
              data-testid="session-error-banner"
            >
              <div className="session-error-icon-wrap" aria-hidden="true">
                {isPendingHostOffline ? (
                  <WifiOff size={18} />
                ) : (
                  <AlertCircle size={18} />
                )}
              </div>
              <div className="session-empty-title">
                {isPendingHostOffline
                  ? "节点暂不可达"
                  : "加载会话内容失败"}
              </div>
              <div className="session-empty-sub session-error-detail">
                {isPendingHostOffline
                  ? pendingHost?.status === "degraded"
                    ? `节点「${pendingHost?.name ?? fallbackPendingNodeId}」连接异常，恢复连接后可查看此会话。`
                    : `节点「${pendingHost?.name ?? fallbackPendingNodeId}」已离线，恢复连接后可查看此会话。`
                  : (pendingError ??
                    "未能获取该会话详情，可能尚未就绪或已被清理。")}
              </div>
              <div className="session-error-actions">
                {isPendingHostOffline && pendingHost ? (
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => onReconnectHost(pendingHost.id)}
                    data-testid="session-error-retry-btn"
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>重试连接</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() =>
                      void bridge.selectSession(
                        pendingSessionId,
                        knownPendingNodeId
                          ? { hostId: knownPendingNodeId }
                          : undefined,
                      )
                    }
                    data-testid="session-error-retry-btn"
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>重试</span>
                  </button>
                )}
              </div>
            </div>
          </section>
        );
      }

      return (
        <section
          className="main-pane"
          data-testid="main-pane"
          data-region-active={isRegionActive ? "true" : undefined}
        >
          <div
            className="session-loading-canvas"
            role="status"
            aria-live="polite"
            data-testid="session-loading-canvas"
          >
            <div className="loading-state-head">
              <span className="status-dot dot-working" aria-hidden="true" />
              <span className="loading-state-title">
                正在加载对话内容…
              </span>
            </div>
            <div className="session-loading-skeletons" aria-hidden="true">
              <div className="session-skeleton-row is-user">
                <span
                  className="metis-skeleton-bar"
                  style={{ width: "42%" }}
                />
              </div>
              <div className="session-skeleton-row">
                <span
                  className="metis-skeleton-bar"
                  style={{ width: "78%" }}
                />
                <span
                  className="metis-skeleton-bar"
                  style={{ width: "62%" }}
                />
                <span
                  className="metis-skeleton-bar"
                  style={{ width: "48%" }}
                />
              </div>
            </div>
          </div>
        </section>
      );
    }

    const landingWs = activeWorkspace ?? snapshot.activeWorkspace ?? null;
    if (landingWs) {
      const wsCwd = (landingWs.worktreePath ?? landingWs.cwd).trim();
      const wsHost =
        snapshot.hosts.find((h) => h.id === landingWs.hostId) ?? null;
      const wsHostOffline = Boolean(wsHost && wsHost.status !== "online");
      const wsGit = wsCwd
        ? snapshot.gitStatusByCwd[workspaceGitKey(landingWs.hostId, wsCwd)]
        : undefined;
      const wsBranch =
        wsGit?.branch?.trim() ||
        (wsGit?.detached && wsGit?.headSha
          ? wsGit.headSha.slice(0, 7)
          : "");
      const wsIsWorktree = Boolean(
        landingWs.worktreePath || wsGit?.isWorktree,
      );
      const filesShortcut =
        getCommandPrimaryBinding(kb.commands, "chord.files", kb.isMac, "g f") ??
        "g f";
      const diffShortcut =
        getCommandPrimaryBinding(kb.commands, "chord.diff", kb.isMac, "g d") ??
        "g d";
      const termShortcut =
        getCommandPrimaryBinding(
          kb.commands,
          "chord.terminal",
          kb.isMac,
          "g t",
        ) ?? "g t";
      const startDraftInWorkspace = () => {
        const draftGit: DraftGitConfig | undefined = landingWs.worktreePath
          ? {
              mode: "existing-worktree",
              worktreePath: landingWs.worktreePath,
              ...(wsBranch ? { worktreeBranch: wsBranch } : {}),
            }
          : undefined;
        onCreateSession(landingWs.hostId, landingWs.project, draftGit);
      };
      return (
        <section
          className="main-pane"
          data-testid="main-pane"
          data-region-active={isRegionActive ? "true" : undefined}
        >
          <div
            className="workspace-landing"
            data-testid="workspace-landing"
          >
            <div className="workspace-landing-head">
              <div className="workspace-landing-title-row">
                <span
                  className={`workspace-landing-icon ${wsIsWorktree ? "is-worktree" : ""}`}
                  aria-hidden="true"
                >
                  {wsIsWorktree ? <GitFork size={16} /> : <Folder size={16} />}
                </span>
                <h1 className="workspace-landing-title">{landingWs.project}</h1>
                {wsHost && !wsHost.isLocal && (
                  <span
                    className="workspace-landing-badge"
                    title={`远程节点 · ${wsHost.name}`}
                  >
                    <Server size={11} aria-hidden="true" />
                    <span>{wsHost.name}</span>
                  </span>
                )}
                {wsBranch && (
                  <span
                    className="workspace-landing-badge mono"
                    title={
                      wsIsWorktree
                        ? `Worktree 分支 · ${wsBranch}`
                        : `当前分支 · ${wsBranch}`
                    }
                    data-testid="workspace-landing-branch"
                  >
                    <GitBranch size={11} aria-hidden="true" />
                    <span>{wsBranch}</span>
                    {(wsGit?.dirtyCount ?? 0) > 0 && (
                      <span
                        className="workspace-landing-dirty-dot"
                        title={`未提交改动 ${wsGit?.dirtyCount} 处`}
                      />
                    )}
                  </span>
                )}
              </div>
              {wsCwd && (
                <div
                  className="workspace-landing-path mono"
                  title={wsCwd}
                  data-selectable="true"
                  data-testid="workspace-landing-cwd"
                >
                  {wsCwd}
                </div>
              )}
            </div>

            {(onOpenFiles || onOpenDiff || onOpenTerminal) && (
              <div className="workspace-landing-actions">
                {onOpenFiles && (
                  <button
                    type="button"
                    className="workspace-landing-action-btn"
                    onClick={() => onOpenFiles()}
                    title={`浏览工作区文件 (${filesShortcut})`}
                    data-testid="workspace-landing-files-btn"
                  >
                    <FolderTree size={14} aria-hidden="true" />
                    <span>浏览文件</span>
                    <kbd className="kbd mono">{filesShortcut}</kbd>
                  </button>
                )}
                {onOpenDiff && (
                  <button
                    type="button"
                    className="workspace-landing-action-btn"
                    onClick={() => onOpenDiff()}
                    title={`查看工作区 Diff (${diffShortcut})`}
                    data-testid="workspace-landing-diff-btn"
                  >
                    <FileDiff size={14} aria-hidden="true" />
                    <span>查看 Diff</span>
                    <kbd className="kbd mono">{diffShortcut}</kbd>
                  </button>
                )}
                {onOpenTerminal && (
                  <button
                    type="button"
                    className="workspace-landing-action-btn"
                    onClick={() => onOpenTerminal()}
                    disabled={wsHostOffline}
                    title={
                      wsHostOffline
                        ? "节点已离线，无法打开终端"
                        : `打开工作区终端 (${termShortcut})`
                    }
                    data-testid="workspace-landing-terminal-btn"
                  >
                    <Terminal size={14} aria-hidden="true" />
                    <span>打开终端</span>
                    <kbd className="kbd mono">{termShortcut}</kbd>
                  </button>
                )}
              </div>
            )}

            <div className="workspace-landing-start">
              {wsHostOffline ? (
                <button
                  type="button"
                  className="btn-secondary workspace-landing-cta"
                  onClick={() => onReconnectHost(landingWs.hostId)}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  <span>节点已离线 · 重试连接</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-primary workspace-landing-cta"
                  onClick={startDraftInWorkspace}
                  data-testid="workspace-landing-new-session"
                >
                  <Plus size={14} aria-hidden="true" />
                  <span>新建会话</span>
                </button>
              )}
              <div className="workspace-landing-hint">
                {wsHostOffline
                  ? "重连后即可在此工作区发起对话或使用终端"
                  : "当前工作区暂无活跃会话 · 点击新建后进入草稿，发送首条消息再落盘"}
              </div>
              {(() => {
                const hostStatusById: Record<string, HostStatus> = {};
                for (const h of snapshot.hosts) hostStatusById[h.id] = h.status;
                const hasScopedStoreEntries = Boolean(
                  snapshot.scopedErrors && snapshot.scopedErrors.length > 0,
                );
                const scopedVisible = hasScopedStoreEntries
                  ? getVisibleErrorsFromSnapshot(snapshot, {
                      activeHostId: landingWs.hostId,
                      activeSessionId: null,
                      hostStatusById,
                    })
                  : [];
                const wsError = hasScopedStoreEntries
                  ? (scopedVisible[scopedVisible.length - 1]?.message ?? null)
                  : (snapshot.hubError ?? snapshot.lastError ?? null);
                if (!wsError) return null;
                return (
                  <div
                    className="composer-error-bar"
                    role="alert"
                    data-testid="workbench-error-banner"
                    style={{ marginTop: 14, maxWidth: 460, width: "100%" }}
                  >
                    <span className="composer-inline">
                      <AlertCircle
                        size={13}
                        style={{
                          color: "var(--metis-status-danger)",
                          flexShrink: 0,
                        }}
                      />
                      <span>{wsError}</span>
                    </span>
                    <span className="composer-error-actions">
                      <button
                        type="button"
                        className="btn-secondary"
                        data-testid="workbench-error-retry-btn"
                        onClick={() => {
                          bridge.dismissError();
                          void (bridge.refreshWorkbench
                            ? bridge.refreshWorkbench()
                            : bridge.refreshLiveState());
                        }}
                      >
                        重试
                      </button>
                      <button
                        type="button"
                        className="icon-btn icon-btn-sm"
                        aria-label="关闭错误提示"
                        title="关闭"
                        data-testid="workbench-error-dismiss-btn"
                        onClick={() => bridge.dismissError()}
                      >
                        <X size={12} />
                      </button>
                    </span>
                  </div>
                );
              })()}
            </div>
          </div>
        </section>
      );
    }

    const defaultHost =
        snapshot.hosts.find((h) => h.status === "online") ?? snapshot.hosts[0],
      defaultHostHydration = defaultHost
        ? snapshot.hostHydrationByNode?.[defaultHost.id]
        : undefined,
      isBootingOrHydratingWorkspace =
        snapshot.bootStatus === "booting" ||
        (snapshot.isLiveMode &&
          Boolean(defaultHost) &&
          (isHostConnecting(defaultHost!.status) ||
            (defaultHost!.status === "online" &&
              snapshot.hostHydrationByNode !== undefined &&
              defaultHostHydration?.tier1 !== "ready" &&
              !defaultHostHydration?.workspacesLoaded))),
      defaultProj = defaultHost
        ? defaultHost.workspaceEntries
          ? (defaultHost.workspaceEntries.find(
              (e) => e.isManagedWorktree !== true,
            )?.project ?? "")
          : (defaultHost.projects[0] ?? "")
        : "",
      needsProject = Boolean(defaultHost && !defaultProj);
    const emptyHostStatusById: Record<string, HostStatus> = {};
    for (const h of snapshot.hosts) emptyHostStatusById[h.id] = h.status;
    const hasEmptyScopedEntries = Boolean(
      snapshot.scopedErrors && snapshot.scopedErrors.length > 0,
    );
    const emptyVisibleErrors = hasEmptyScopedEntries
      ? getVisibleErrorsFromSnapshot(snapshot, {
          activeHostId: defaultHost?.id ?? null,
          activeSessionId: null,
          hostStatusById: emptyHostStatusById,
        })
      : [];
    const emptyViewError = hasEmptyScopedEntries
      ? (emptyVisibleErrors[emptyVisibleErrors.length - 1]?.message ??
        (snapshot.bootStatus === "error"
          ? (snapshot.lastError ??
            "工作台启动或连接失败，请检查服务状态后重试。")
          : null))
      : (snapshot.hubError ??
        snapshot.lastError ??
        (snapshot.bootStatus === "error"
          ? "工作台启动或连接失败，请检查服务状态后重试。"
          : null));
    if (isBootingOrHydratingWorkspace) {
      return (
        <section
          className="main-pane"
          data-testid="main-pane"
          data-region-active={isRegionActive ? "true" : undefined}
        >
          <div
            className="empty-state loading-state"
            role="status"
            aria-live="polite"
            data-testid="workspace-loading-state"
          >
            <div className="loading-state-head">
              <span className="status-dot dot-working" aria-hidden="true" />
              <span className="loading-state-title">正在连接并同步工作区…</span>
            </div>
            <div className="loading-skeleton-stack" aria-hidden="true">
              <span className="metis-skeleton-bar" style={{ width: 220 }} />
              <span className="metis-skeleton-bar" style={{ width: 164 }} />
            </div>
          </div>
        </section>
      );
    }
    if (snapshot.bootStatus === "error") {
      return (
        <section
          className="main-pane"
          data-testid="main-pane"
          data-region-active={isRegionActive ? "true" : undefined}
        >
          <div
            className="session-empty-canvas session-error-canvas"
            role="alert"
            data-testid="workbench-error-banner"
          >
            <div className="session-error-icon-wrap" aria-hidden="true">
              <AlertCircle size={18} />
            </div>
            <div className="session-empty-title">工作台连接失败</div>
            <div className="session-empty-sub session-error-detail">
              {emptyViewError}
            </div>
            <div className="session-error-actions">
              <button
                type="button"
                className="btn-primary"
                data-testid="workbench-error-retry-btn"
                onClick={() => {
                  bridge.dismissError();
                  void (bridge.refreshWorkbench
                    ? bridge.refreshWorkbench()
                    : bridge.refreshLiveState());
                }}
              >
                <RefreshCw size={13} aria-hidden="true" />
                <span>重试</span>
              </button>
              <button
                type="button"
                className="btn-secondary"
                data-testid="workbench-error-dismiss-btn"
                onClick={() => bridge.dismissError()}
              >
                <X size={13} aria-hidden="true" />
                <span>关闭</span>
              </button>
            </div>
          </div>
        </section>
      );
    }
    return (
      <section
        className="main-pane"
        data-testid="main-pane"
        data-region-active={isRegionActive ? "true" : undefined}
      >
        <div className="empty-state">
          {emptyViewError && (
            <div
              className="composer-error-bar"
              role="alert"
              data-testid="workbench-error-banner"
              style={{ marginBottom: 14, maxWidth: 460, width: "100%" }}
            >
              <span className="composer-inline">
                <AlertCircle
                  size={13}
                  style={{ color: "var(--metis-status-danger)", flexShrink: 0 }}
                />
                <span>{emptyViewError}</span>
              </span>
              <span className="composer-error-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  data-testid="workbench-error-retry-btn"
                  onClick={() => {
                    bridge.dismissError();
                    void (bridge.refreshWorkbench
                      ? bridge.refreshWorkbench()
                      : bridge.refreshLiveState());
                  }}
                >
                  重试
                </button>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  aria-label="关闭错误提示"
                  title="关闭"
                  data-testid="workbench-error-dismiss-btn"
                  onClick={() => bridge.dismissError()}
                >
                  <X size={12} />
                </button>
              </span>
            </div>
          )}
          <div style={{ fontSize: 16, fontWeight: 600 }}>
            {needsProject ? "选择项目文件夹" : "新会话"}
          </div>
          <div
            style={{
              maxWidth: 380,
              color: "var(--metis-text-secondary)",
              fontSize: 13,
            }}
          >
            {needsProject
              ? `请先在 ${defaultHost?.name ?? "本机"} 选择一个项目文件夹作为工作区，随后即可直接开始会话。`
              : "在本机或远程节点启动持久会话，随时在多端接力协作。"}
          </div>
          {needsProject && defaultHost ? (
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                if (onPickProjectFolder) onPickProjectFolder(defaultHost.id);
                else void bridge.createWorkspace(defaultHost.id);
              }}
            >
              <FolderPlus size={14} />
              <span>选择项目文件夹开始</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn-primary"
              disabled={!defaultHost || !defaultProj}
              onClick={() => {
                if (defaultHost && defaultProj)
                  onCreateSession(defaultHost.id, defaultProj);
              }}
            >
              <Plus size={14} />
              <span>
                {defaultProj
                  ? `在 ${defaultHost?.name ?? "本机"} / ${defaultProj} 新建会话`
                  : "等待节点就绪…"}
              </span>
            </button>
          )}
        </div>
      </section>
    );
  }

  const messages = sessionMessages;
  const sessionHost = snapshot.hosts.find((h) => h.id === session.hostId);
  const sessionHostHydration = snapshot.hostHydrationByNode?.[session.hostId];
  const sessionHistoryStatus = snapshot.historyStatusBySession?.[session.id];
  const isHistoryLoading =
    !hostOffline &&
    !session.isDraft &&
    !session.id.startsWith("draft:") &&
    (sessionHistoryStatus === "loading" ||
      ((sessionHistoryStatus === undefined || sessionHistoryStatus === "idle") &&
        snapshot.isLiveMode &&
        Boolean(
          sessionHost &&
            (isHostConnecting(sessionHost.status) ||
              sessionHostHydration?.tier1 === "loading"),
        )));
  const composerModelsLoaded = !snapshot.isLiveMode
    ? true
    : snapshot.hostHydrationByNode === undefined
      ? true
      : Boolean(sessionHostHydration?.modelsLoaded);
  const composerHostOnline = !snapshot.isLiveMode
    ? true
    : sessionHost?.status === "online";
  const streamGap =
      density === "compact" ? 12 : density === "detailed" ? 24 : 20,
    nodeModels = snapshot.modelCatalogByNode[session.hostId] ?? [],
    nodeProviders = snapshot.providersByNode[session.hostId] ?? [];
  const availableCommands =
    snapshot.commandsBySessionKey?.[
      slashCommandCacheKeyForSession(session, snapshot.activeProvider)
    ] ?? FALLBACK_METIS_PLATFORM_COMMANDS;
  const userTurns = messages.filter(
    (msg) =>
      msg.role === "user" &&
      !msg.systemContext &&
      !msg.receipt &&
      !msg.compaction,
  );
  const turnIndexById = new Map<string, number>();
  let runningTurnIdx = 0;
  for (const m of messages) {
    if (m.receipt || m.systemContext || m.compaction) continue;
    if (m.role === "user") runningTurnIdx += 1;
    turnIndexById.set(m.id, runningTurnIdx > 0 ? runningTurnIdx : 1);
  }
  const activeIncomingAttachment =
    localAttachment ?? incomingAttachment ?? null;
  const isSessionBusy =
    session.status === "running" ||
    session.status === "approval" ||
    session.status === "question";
  const isAcpSession =
    isAcpSessionId(session.id) || isAcpProvider(session.provider);
  const sessionError = snapshot.sessionErrorsBySession?.[session.id] ?? null;
  const sessionCaps = sessionCapsForHooks;
  const canMutateSession =
    !hostOffline &&
    !isArchived &&
    !isSubagent &&
    !session.isDraft &&
    !isSessionBusy;
  const activeAssistantIdx = resolveActiveAssistantIndex(
    messages,
    isSessionBusy,
  );
  const queuedMessages = snapshot.queuedMessagesBySession?.[session.id] ?? [];
  const lastCompletedId = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (
        !m ||
        m.role !== "assistant" ||
        m.receipt ||
        m.systemContext ||
        m.compaction ||
        m.streaming ||
        i === activeAssistantIdx
      )
        continue;
      return m.id;
    }
    return null;
  })();
  const hasQuotaSlot = Boolean(
    resolveSessionQuotaSnapshot(session, snapshot.quotaByNodeSource),
  );
  const canRetryNoticeCommand =
    !hostOffline && !isArchived && !isSubagentReadOnly && !isSessionBusy;
  const handleNoticeRetryCommand = (command: string) => {
    if (!canRetryNoticeCommand) return;
    if (command === "/compact" && onCompactContext) {
      onCompactContext();
      return;
    }
    void handleSend(command, "send");
  };
  const handleExportMarkdown = (id: string) => {
    const md = bridge.exportMarkdown(id);
    if (!md) return;
    const url = URL.createObjectURL(
      new Blob([md], { type: "text/markdown;charset=utf-8" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = `${id}.md`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const handleRestore = async (id: string) => {
    if (restoring) return;
    setRestoreError(null);
    setRestoring(true);
    try {
      const res = onRestoreSession
        ? await onRestoreSession(id)
        : await bridge.restoreSession(id);
      if (res && typeof res === "object" && res.ok === false) {
        setRestoreError(
          res.error ||
            (res.code === "CWD_MISSING"
              ? "原目录或 Worktree 已清理，无法恢复原会话"
              : "恢复会话失败"),
        );
      }
    } catch (err) {
      setRestoreError(err instanceof Error ? err.message : String(err));
    } finally {
      setRestoring(false);
    }
  };
  const handleDeleteArchivedSession = async (target: SessionItem) => {
    const res = onDeleteSession
      ? await onDeleteSession(target.id)
      : bridge.deleteSession
        ? await bridge.deleteSession(target.id)
        : { ok: false, error: "当前环境不支持删除会话" };
    if (res && typeof res === "object" && res.ok === false) {
      setRestoreError(res.error || "删除会话失败");
    }
  };
  const handleSend = async (
    text: string,
    mode: "send" | "queue" | "steer",
    opts?: SendMessageOptions,
  ): Promise<SendMessageResult | void> => {
    if (isArchived) {
      return { ok: false, error: "该会话已归档，请先恢复后再发送消息" };
    }
    const trimmedCmd = text.trim();
    if (
      !session.isDraft &&
      session.origin !== "subagent" &&
      (trimmedCmd === "/handoff" || trimmedCmd.startsWith("/handoff "))
    ) {
      if (hostOffline) {
        return { ok: false, error: "当前节点离线，无法发起目标级交接" };
      }
      const note = trimmedCmd.slice("/handoff".length).trim();
      handleGoalHandoff(note || undefined);
      return { ok: true };
    }
    onForceStickToBottom(scrollFollowRef.current);
    setShowJumpBottom(false);
    setHasScrollBelow(false);
    snapToBottom();
    if (
      opts &&
      (opts.contentParts?.length ||
        opts.resourceLinks?.length ||
        opts.attachments?.length ||
        opts.model ||
        opts.permissionPreset ||
        opts.effort)
    ) {
      return bridge.sendMessage(session.id, text, opts);
    }
    onSendPrompt(session.id, text, mode);
    return undefined;
  };
  const handleEditAndFork = async (
    target: { readonly atSeq?: number; readonly cursorId?: string },
    content: string,
    attachments?: ComposerAttachment[],
    contentParts?: MessageItem["contentParts"],
  ) => {
    const forked = await bridge.forkSession(session.id, {
      ...(target.atSeq !== undefined ? { atSeq: target.atSeq } : {}),
      ...(target.cursorId ? { cursorId: target.cursorId } : {}),
      prefillDraft: content,
    });
    if (forked?.id) {
      if (contentParts && contentParts.some((p) => p.type !== "text")) {
        const reconstructed = contentPartsToComposerDraft(
          contentParts,
          attachments,
        );
        setLocalDraft({
          text: reconstructed.doc.rawBuffer,
          inlineNodes: reconstructed.doc.inlineNodes,
          ...(reconstructed.trayAttachments.length > 0
            ? { attachments: reconstructed.trayAttachments }
            : {}),
          nonce: Date.now(),
        });
      } else {
        setLocalDraft({ text: content, attachments, nonce: Date.now() });
      }
    }
  };
  const openRewindModalForMessage = (msg: MessageItem) => {
    if (!msg.cursorId) return;
    const preview = computeRewindPreview(messages, msg.id);
    setRewindError(null);
    setRewindModal({
      cursorId: msg.cursorId,
      messageId: msg.id,
      removedTurnCount: preview.removedTurnCount,
      ...(preview.firstRemovedSnippet
        ? { firstRemovedSnippet: preview.firstRemovedSnippet }
        : {}),
    });
  };
  const handleConfirmRewind = async () => {
    if (!rewindModal || rewinding) return;
    setRewinding(true);
    setRewindError(null);
    try {
      const res = await bridge.rewindSession(session.id, {
        cursorId: rewindModal.cursorId,
        messageId: rewindModal.messageId,
      });
      if (res.ok) {
        setRewindModal(null);
      } else {
        setRewindError(res.message?.trim() || "回退会话失败");
      }
    } catch (err) {
      setRewindError(err instanceof Error ? err.message : String(err));
    } finally {
      setRewinding(false);
    }
  };
  const handleForkInsteadOfRewind = async () => {
    if (!rewindModal || rewinding) return;
    const targetCursor = rewindModal.cursorId;
    setRewindModal(null);
    setRewindError(null);
    await bridge.forkSession(
      session.id,
      sessionCaps.canCursorFork ? { cursorId: targetCursor } : undefined,
    );
  };

  return (
    <section
      className="main-pane"
      data-testid="main-pane"
      data-region-active={isRegionActive ? "true" : undefined}
    >
      <ThreadHeader
        session={session}
        hosts={snapshot.hosts}
        gitStatus={sessionGitStatus}
        sidebarOpen={sidebarOpen}
        diffPanelOpen={diffPanelOpen}
        artifactsPanelOpen={artifactsPanelOpen}
        workspaceHighlightNonce={workspaceHighlightNonce}
        density={density}
        onChangeDensity={setDensityOverride}
        onRenameSession={onRenameSession}
        onSelectSession={onSelectSession}
        onArchiveToggle={onArchiveToggle}
        onRestoreSession={(id) => void handleRestore(id)}
        isArchivedCwdMissing={isArchivedCwdMissing}
        onContinueInMainRepo={onContinueInMainRepo}
        onDeleteSession={
          onDeleteSession || bridge.deleteSession
            ? (targetSession) => {
                if (onDeleteSession) void onDeleteSession(targetSession.id);
                else void bridge.deleteSession?.(targetSession.id);
              }
            : undefined
        }
        onExportMarkdown={handleExportMarkdown}
        onOpenDiff={onOpenDiff}
        onOpenArtifacts={onOpenArtifacts}
        onBrowseDirectory={onBrowseDirectory}
        onOpenSettings={onOpenSettings}
        onSwitchWorkspace={(hostId, project) => onCreateSession(hostId, project)}
        onCreateSessionInWorktree={(hostId, project, cfg) =>
          onCreateSession(hostId, project, cfg)
        }
        onChangeDraftGit={handleChangeDraftGit}
        onPickProjectFolder={onPickProjectFolder}
        onRefreshGit={handleRefreshGit}
        onCheckoutBranch={handleCheckoutBranch}
        onAcknowledgeBranchDrift={handleAcknowledgeBranchDrift}
        linkedWork={effectiveLinkedWork}
        onOpenWorkHome={onOpenWorkHome}
        onOpenBridge={onOpenBridge}
        onFocusProjectInGraph={onFocusProjectInGraph}
        availableWorks={
          canMutateWorkBinding ? effectiveAvailableWorks : undefined
        }
        onBindToWork={canMutateWorkBinding ? handleBindSessionWork : undefined}
        onUnbindFromWork={
          canMutateWorkBinding ||
          onUnbindFromWork ||
          (session.isDraft && Boolean(effectiveLinkedWork))
            ? handleUnbindSessionWork
            : undefined
        }
      />
      {effectiveLinkedWork && !isSubagent && (
        <WorkStageBar
          work={effectiveLinkedWork}
          variant="thread"
          acceptanceChecks={effectiveLinkedWorkCard?.l2.acceptanceChecks}
          childrenWorks={effectiveLinkedWorkChildren}
          artifactCount={effectiveLinkedWorkCard?.l3.artifactRefs.length ?? 0}
          runsCount={effectiveLinkedWorkCard?.l3.runIds.length ?? 0}
          busy={threadWorkBusy}
          isDraftSession={session.isDraft === true}
          workContextMeta={effectiveWorkContextMeta}
          contextNodeId={sessionHostId || null}
          contextRoleId={session.roleId ?? null}
          onFetchContextPreview={
            bridge.getWorkDetail ? handleFetchContextPreview : undefined
          }
          boundTopLevelSessions={boundTopLevelSessions}
          rolesCatalog={snapshot.rolesByNode?.[sessionHostId]}
          supportsIsolatedCheckout={supportsIsolatedCheckout}
          onHandoffDispatch={handleThreadHandoffDispatch}
          onEnterSession={(sid) => {
            if (onSelectSession) onSelectSession(sid);
            else void bridge.selectSession(sid, { hostId: sessionHostId });
          }}
          workDockOpen={workDockOpen}
          onOpenWorkDock={onToggleWorkDock ?? onOpenWorkDock}
          onApprove={(approveOpts) => {
            if (!effectiveLinkedWork) return;
            if (
              effectiveLinkedWork.status === "plan_review" ||
              effectiveLinkedWork.status === "shaping"
            ) {
              void handleThreadWorkAction("approve", {
                ...(approveOpts?.isolation
                  ? { isolation: approveOpts.isolation }
                  : {}),
                ...(approveOpts?.cwd ? { cwd: approveOpts.cwd } : {}),
                successMessage: "方案已批准定稿，进入就绪缓冲池排队执行",
              });
              return;
            }
            const isConflict = effectiveLinkedWorkCard?.kind === "conflict";
            if (
              requiresApproveFriction(
                effectiveLinkedWork,
                effectiveLinkedWorkCard,
              ) &&
              onRequestWorkFriction
            ) {
              onRequestWorkFriction(
                isConflict ? "resolve_conflict" : "approve",
                effectiveLinkedWork,
                effectiveLinkedWorkCard,
                {
                  ...(isConflict
                    ? { resolution: "supersede_peer" as const }
                    : {}),
                  hostId: sessionHostId,
                },
              );
              return;
            }
            void handleThreadWorkAction("approve", {
              successMessage: "已确认通过并归档完成",
            });
          }}
          onOpenSendBack={(mode) =>
            setThreadSendBackModal({ open: true, mode, criterion: null })
          }
          onTransition={(nextStatus) =>
            void handleThreadWorkAction("transition", {
              toStatus: nextStatus,
              successMessage: `已流转至「${WORK_STATUS_LABEL[nextStatus]}」`,
            })
          }
          onOverrideBlock={() =>
            void handleThreadWorkAction("override_block", {
              successMessage: "已忽略误阻塞并恢复推进",
            })
          }
          onReopen={() =>
            void handleThreadWorkAction("reopen", {
              toStatus: "ready",
              successMessage: "已重新打开事项",
            })
          }
        />
      )}
      {effectiveLinkedWork && (
        <WorkSendBackModal
          open={threadSendBackModal.open}
          workTitle={effectiveLinkedWork.title}
          initialMode={threadSendBackModal.mode}
          criterion={threadSendBackModal.criterion}
          busy={threadWorkBusy}
          onClose={() =>
            setThreadSendBackModal({ open: false, mode: "active", criterion: null })
          }
          onSubmit={handleThreadSendBackSubmit}
        />
      )}
      {!isSubagent && childSubagents.length > 0 && (
        <SessionSubagentStrip
          parentSessionId={session.id}
          childSubagents={childSubagents}
          onSelectSubagent={(childId) => {
            navigateToSession(childId);
          }}
          onStopSubagent={(id) => onStopRun(id)}
        />
      )}
      {isSubagent && (
        <SubagentInstrumentBar
          session={session}
          parentSessionTitle={
            session.parentSessionId
              ? snapshot.sessions.find((s) => s.id === session.parentSessionId)
                  ?.title
              : undefined
          }
          siblingSubagents={siblingSubagents}
          onSelectSibling={(siblingId) => {
            navigateToSession(siblingId);
          }}
          onStopSubagent={(id) => onStopRun(id)}
          onReturnToParent={(parentId) => {
            navigateToSession(parentId);
          }}
        />
      )}
      {hostOffline && (
        <div className="offline-banner" data-testid="offline-banner">
          <span className="composer-inline">
            <WifiOff
              size={14}
              style={{ color: "var(--metis-status-degraded)" }}
            />
            <span>
              <strong className="mono">{session.hostName}</strong> 已离线 ·
              只读浏览
            </span>
          </span>
          <button
            type="button"
            className="btn-secondary"
            style={{ height: 26, fontSize: 12 }}
            onClick={() => onReconnectHost(session.hostId)}
          >
            <RefreshCw size={12} />
            <span>重试连接</span>
          </button>
        </div>
      )}
      {isArchived && (
        <div
          className={`archived-banner ${isArchivedCwdMissing ? "is-missing-cwd" : ""}`}
          role="status"
          data-testid="archived-banner"
        >
          <div className="archived-banner-left">
            {openedFromArchive && onReturnToArchive && (
              <>
                <button
                  type="button"
                  className="archived-back-btn"
                  onClick={onReturnToArchive}
                  data-testid="archived-back-btn"
                  title="返回已归档列表 (Esc)"
                >
                  <ArrowLeft size={13} aria-hidden="true" />
                  <span>返回已归档</span>
                </button>
                <span className="archived-banner-sep" aria-hidden="true" />
              </>
            )}
            <span className="composer-inline archived-banner-copy">
              {isArchivedCwdMissing ? (
                <>
                  <AlertTriangle
                    size={14}
                    className="archived-banner-icon is-warn"
                    aria-hidden="true"
                  />
                  <span>此会话原目录或 Worktree 已清理，仅支持只读回看</span>
                </>
              ) : (
                <>
                  <Archive
                    size={14}
                    className="archived-banner-icon"
                    aria-hidden="true"
                  />
                  <span>此会话已归档，当前为只读模式</span>
                </>
              )}
            </span>
          </div>
          <div className="archived-banner-actions">
            {isArchivedCwdMissing ? (
              <button
                type="button"
                className="btn-secondary archived-banner-restore"
                disabled={hostOffline || !onContinueInMainRepo}
                title={
                  hostOffline
                    ? "节点离线，重连后可在主仓新建会话"
                    : "在主仓新建会话"
                }
                onClick={() => onContinueInMainRepo?.(session)}
                data-testid="archived-banner-continue-btn"
              >
                <CornerUpRight size={12} aria-hidden="true" />
                <span>在主仓新建会话</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn-secondary archived-banner-restore"
                disabled={hostOffline || restoring}
                title={hostOffline ? "节点离线，重连后可恢复会话" : "恢复会话"}
                onClick={() => void handleRestore(session.id)}
                data-testid="archived-banner-restore-btn"
              >
                <RotateCcw size={12} aria-hidden="true" />
                <span>恢复会话</span>
              </button>
            )}
            {(onDeleteSession || bridge.deleteSession) && (
              <button
                type="button"
                className="archived-banner-delete-btn"
                disabled={Boolean(hostOffline)}
                title={
                  hostOffline
                    ? "主机离线，暂无法删除"
                    : "删除此会话记录（5 秒内可撤销）"
                }
                aria-label="删除对话"
                onClick={() => void handleDeleteArchivedSession(session)}
                data-testid="archived-banner-delete-btn"
              >
                <Trash2 size={12} aria-hidden="true" />
                <span>删除对话</span>
              </button>
            )}
          </div>
        </div>
      )}
      {isArchived && restoreError && (
        <div
          className="archived-restore-error"
          role="alert"
          data-testid="archived-restore-error"
        >
          <span className="composer-inline">
            <AlertCircle size={13} aria-hidden="true" />
            <span>{restoreError}</span>
          </span>
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            onClick={() => setRestoreError(null)}
            aria-label="关闭提示"
          >
            <X size={12} />
          </button>
        </div>
      )}
      <div className="thread-stage" data-density={density}>
        <div
          className="thread-scroll"
          data-select-scope="conversation"
          data-focus-primary="true"
          tabIndex={-1}
          ref={scrollRef}
          onScroll={handleScroll}
          onMouseUp={scheduleInspectSelection}
          onKeyDown={(e) => {
            if (isEditableDescendant(nodeToElement(e.target as Node | null)))
              return;
            onScrollFollowKeyDown(scrollFollowRef.current, e.key, e.shiftKey);
          }}
          onKeyUp={(e) => {
            if (
              e.shiftKey ||
              e.key.startsWith("Arrow") ||
              e.key === "Home" ||
              e.key === "End"
            ) {
              scheduleInspectSelection();
            }
          }}
          onWheel={(e) => {
            const el = scrollRef.current;
            const metrics = el ? getScrollMetrics(el) : undefined;
            const next = onScrollFollowWheel(
              scrollFollowRef.current,
              e.deltaY,
              metrics,
            );
            if (next.showJumpBottom) setShowJumpBottom(true);
            if (metrics) {
              setHasScrollBelow(
                distanceFromBottom(metrics) > 2 || next.showJumpBottom,
              );
            }
          }}
          onTouchStart={(e) => {
            const y = e.touches[0]?.clientY;
            if (typeof y === "number") {
              onScrollFollowTouchStart(scrollFollowRef.current, y);
            }
          }}
          onTouchMove={(e) => {
            const y = e.touches[0]?.clientY;
            if (typeof y === "number") {
              const el = scrollRef.current;
              const metrics = el ? getScrollMetrics(el) : undefined;
              const next = onScrollFollowTouchMove(
                scrollFollowRef.current,
                y,
                metrics,
              );
              if (next.showJumpBottom) setShowJumpBottom(true);
              if (metrics) {
                setHasScrollBelow(
                  distanceFromBottom(metrics) > 2 || next.showJumpBottom,
                );
              }
            }
          }}
          onTouchEnd={() => {
            onScrollFollowTouchEnd(scrollFollowRef.current);
          }}
          onTouchCancel={() => {
            onScrollFollowTouchEnd(scrollFollowRef.current);
          }}
          onPointerDown={(e) => {
            const el = scrollRef.current;
            let isScrollbarHit = false;
            if (el) {
              const rect = el.getBoundingClientRect();
              const hasVerticalOverflow = el.scrollHeight > el.clientHeight;
              const hitClassicScrollbar = e.clientX >= rect.left + el.clientWidth;
              const hitOverlayScrollbar =
                hasVerticalOverflow && e.clientX >= rect.right - 16;
              isScrollbarHit = hitClassicScrollbar || hitOverlayScrollbar;
            }
            onScrollFollowPointerDown(scrollFollowRef.current, {
              isScrollbarHit,
            });
          }}
        >
          {messages.length === 0 && !session.activeCompaction ? (
            sessionError ? (
              <div
                className="session-empty-canvas session-error-canvas"
                role="alert"
                data-testid="session-error-banner"
              >
                <div className="session-error-icon-wrap" aria-hidden="true">
                  <AlertCircle size={18} />
                </div>
                <div className="session-empty-title">加载会话内容失败</div>
                <div className="session-empty-sub session-error-detail">
                  {sessionError}
                </div>
                <div className="session-error-actions">
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() =>
                      void bridge.selectSession(session.id, {
                        hostId: session.hostId,
                      })
                    }
                    data-testid="session-error-retry-btn"
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>重试</span>
                  </button>
                  {isSubagent && session.parentSessionId && (
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => {
                        const parentId = session.parentSessionId;
                        if (!parentId) return;
                        if (onSelectSession)
                          onSelectSession(parentId, session.hostId);
                        else
                          void bridge.selectSession(parentId, {
                            hostId: session.hostId,
                          });
                      }}
                    >
                      <ArrowLeft size={13} aria-hidden="true" />
                      <span>返回父会话</span>
                    </button>
                  )}
                </div>
              </div>
            ) : isHistoryLoading ? (
              <div
                className="session-loading-canvas"
                role="status"
                aria-live="polite"
                data-testid="session-loading-canvas"
              >
                <div className="loading-state-head">
                  <span className="status-dot dot-working" aria-hidden="true" />
                  <span className="loading-state-title">正在加载对话内容…</span>
                </div>
                <div className="session-loading-skeletons" aria-hidden="true">
                  <div className="session-skeleton-row is-user">
                    <span
                      className="metis-skeleton-bar"
                      style={{ width: "42%" }}
                    />
                  </div>
                  <div className="session-skeleton-row">
                    <span
                      className="metis-skeleton-bar"
                      style={{ width: "78%" }}
                    />
                    <span
                      className="metis-skeleton-bar"
                      style={{ width: "62%" }}
                    />
                    <span
                      className="metis-skeleton-bar"
                      style={{ width: "48%" }}
                    />
                  </div>
                </div>
              </div>
            ) : (
              <div
                className="session-empty-canvas"
                data-testid="session-empty-canvas"
              >
                <div className="session-empty-title">
                  {isArchived
                    ? "此已归档会话暂无消息"
                    : isSubagent
                      ? session.status === "running"
                        ? "子代理正在执行任务…"
                        : isSubagentContinuable
                          ? "子代理对话"
                          : "暂无子代理消息记录"
                      : "开始对话"}
                </div>
                <div className="session-empty-sub">
                  {isArchived
                    ? isArchivedCwdMissing
                      ? "原目录或 Worktree 已清理，可在主仓新建会话继续"
                      : "恢复会话后即可继续发送消息与协作"
                    : isSubagent
                      ? isSubagentContinuable
                        ? "可继续向此子代理发送后续指令，或按 g p 返回父会话"
                        : "此子代理为一次性任务，仅支持只读查看"
                      : "描述目标、粘贴日志或引用文件，让 Metis 协作推进"}
                </div>
                {!hostOffline && !isArchived && !isSubagent && (
                  <div className="session-empty-prompts">
                    {STARTER_PROMPTS.map((p) => (
                      <button
                        key={p}
                        type="button"
                        className="session-prompt-chip"
                        onClick={() =>
                          setLocalDraft({ text: p, nonce: Date.now() })
                        }
                      >
                        {p}
                      </button>
                    ))}
                  </div>
                )}
                {!isArchived && !isSubagent && (
                  <div className="session-empty-hints" aria-hidden="true">
                    <span>
                      <kbd className="kbd mono">/</kbd> 命令
                    </span>
                    <span className="session-empty-hint-sep">·</span>
                    <span>
                      <kbd className="kbd mono">@</kbd> 文件
                    </span>
                    <span className="session-empty-hint-sep">·</span>
                    <span>
                      <kbd className="kbd mono">?</kbd> 快捷键面板
                    </span>
                  </div>
                )}
              </div>
            )
          ) : (
            <StreamScrollAnchorContext.Provider value={streamScrollAnchorValue}>
              <div
                className="thread-column"
                data-select-all-root="true"
                ref={columnRef}
                style={density === "detailed" ? { gap: streamGap } : undefined}
              >
              {messages.map((msg, idx) => {
                const prevSeq = idx > 0 ? (messages[idx - 1]?.seq ?? 0) : 0;
                const turnIdx = turnIndexById.get(msg.id);
                if (msg.receipt)
                  return (
                    <div
                      key={msg.renderKey ?? msg.id}
                      ref={(el) => {
                        msgRefs.current[msg.id] = el;
                      }}
                    >
                      <ReceiptCard
                        receipt={msg.receipt}
                        timestamp={msg.timestamp}
                        density={density}
                      />
                    </div>
                  );
                if (msg.compaction) {
                  return (
                    <div
                      key={msg.renderKey ?? msg.id}
                      ref={(el) => {
                        msgRefs.current[msg.id] = el;
                      }}
                    >
                      <CompactionDivider record={msg.compaction} />
                    </div>
                  );
                }
                if (msg.systemContext) {
                  return (
                    <div
                      key={msg.renderKey ?? msg.id}
                      ref={(el) => {
                        msgRefs.current[msg.id] = el;
                      }}
                    >
                      {msg.systemContext.severity ? (
                        <StreamNoticeCard
                          note={msg.systemContext}
                          timestamp={msg.timestamp}
                          hasQuotaSlot={hasQuotaSlot}
                          canRetryCommand={canRetryNoticeCommand}
                          authTarget={(() => {
                            const engineId = session.provider?.startsWith("acp:")
                              ? session.provider.slice("acp:".length).trim()
                              : session.id.startsWith("acp-")
                                ? (session.id
                                    .slice("acp-".length)
                                    .split("-")[0]
                                    ?.trim() ?? "")
                                : "";
                            return engineId
                              ? { nodeId: session.hostId, engineId }
                              : null;
                          })()}
                          hostOffline={Boolean(hostOffline)}
                          onRetryCommand={handleNoticeRetryCommand}
                          onOpenExternalUrl={
                            bridge.openExternalUrl
                              ? (url) => {
                                  void bridge.openExternalUrl!(url);
                                }
                              : undefined
                          }
                        />
                      ) : (
                        <SystemContextRow
                          note={msg.systemContext}
                          density={density}
                          foldSignal={foldSignal}
                        />
                      )}
                    </div>
                  );
                }
                if (msg.role === "user") {
                  const canEditAndFork = canEditAndForkMessage(
                    session,
                    msg,
                    sessionCaps,
                    canMutateSession,
                  );
                  const canRewindHere = canRewindToMessage(
                    session,
                    msg,
                    sessionCaps,
                    canMutateSession,
                  );
                  const preparedParts = prepareUserMessageParts(msg);
                  const userLang = detectPrimaryTextLang(
                    extractUserProseText(msg, preparedParts),
                  );
                  return (
                    <div
                      key={msg.renderKey ?? msg.id}
                      className="msg-user-wrap"
                      ref={(el) => {
                        msgRefs.current[msg.id] = el;
                      }}
                    >
                      <div className="msg-user-box">
                        <div
                          className={`msg-user-card${flashingMessageId === msg.id ? " msg-jump-flash" : ""}`}
                          lang={userLang}
                          data-message-id={msg.id}
                          data-message-role="user"
                          data-turn-index={turnIdx}
                          data-stream-nav-item="true"
                          tabIndex={-1}
                        >
                          {preparedParts.hasStructuredParts ? (
                            <>
                              {preparedParts.nonInterleavedAttachments.length >
                                0 && (
                                <UserMessageAttachments
                                  attachments={
                                    preparedParts.nonInterleavedAttachments
                                  }
                                  onJumpToAttachment={onJumpToAttachment}
                                  onOpenFile={handleOpenChatFile}
                                />
                              )}
                              <UserMessageContentParts
                                parts={preparedParts.displayParts}
                                mediaByReceiptId={
                                  preparedParts.mediaByReceiptId
                                }
                                hostId={session.hostId}
                                sessionId={session.id}
                                lang={userLang}
                                loadAttachment={bridge.getSessionAttachment}
                                onOpenLightbox={setLightboxImage}
                                onOpenFile={handleOpenChatFile}
                                onOpenMediaFile={handleOpenMediaFile}
                                resolveImageSrc={chatImageResolver}
                              />
                              {preparedParts.remainingMediaAttachments.length >
                                0 && (
                                <SessionMediaAttachmentGrid
                                  attachments={
                                    preparedParts.remainingMediaAttachments
                                  }
                                  hostId={session.hostId}
                                  sessionId={session.id}
                                  loadAttachment={bridge.getSessionAttachment}
                                  onOpenLightbox={setLightboxImage}
                                  onOpenFile={handleOpenMediaFile}
                                />
                              )}
                            </>
                          ) : (
                            <>
                              {msg.attachments && msg.attachments.length > 0 && (
                                <UserMessageAttachments
                                  attachments={msg.attachments}
                                  onJumpToAttachment={onJumpToAttachment}
                                  onOpenFile={handleOpenChatFile}
                                />
                              )}
                              {msg.mediaAttachments &&
                                msg.mediaAttachments.length > 0 && (
                                  <SessionMediaAttachmentGrid
                                    attachments={msg.mediaAttachments}
                                    hostId={session.hostId}
                                    sessionId={session.id}
                                    loadAttachment={bridge.getSessionAttachment}
                                    onOpenLightbox={setLightboxImage}
                                    onOpenFile={handleOpenMediaFile}
                                  />
                                )}
                              {msg.content.length > 0 && (
                                <MarkdownBody
                                  content={msg.content}
                                  compact
                                  lang={userLang}
                                  onOpenFile={handleOpenChatFile}
                                  resolveImageSrc={chatImageResolver}
                                />
                              )}
                            </>
                          )}
                        </div>
                        {(canEditAndFork || canRewindHere) && (
                          <div className="msg-hover-bar">
                            {canEditAndFork && (
                              <button
                                type="button"
                                className="msg-action-btn"
                                data-testid="msg-edit-fork-btn"
                                onClick={() =>
                                  void handleEditAndFork(
                                    isAcpSession
                                      ? { cursorId: msg.cursorId }
                                      : { atSeq: prevSeq },
                                    msg.content,
                                    msg.attachments,
                                    msg.contentParts,
                                  )
                                }
                              >
                                <Pencil size={11} />
                                <span>编辑并 Fork</span>
                              </button>
                            )}
                            {canEditAndFork && canRewindHere && (
                              <span
                                className="msg-action-divider"
                                aria-hidden="true"
                              />
                            )}
                            {canRewindHere && (
                              <button
                                type="button"
                                className="msg-action-btn msg-action-btn-rewind"
                                data-testid="msg-rewind-btn"
                                onClick={() => openRewindModalForMessage(msg)}
                              >
                                <RotateCcw size={11} />
                                <span>回退到此处</span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                }
                const isActiveTurn = Boolean(
                  msg.streaming || idx === activeAssistantIdx,
                );
                const assistantLang = detectPrimaryTextLang(
                  extractAssistantProseText(msg),
                );
                return (
                  <article
                    key={msg.renderKey ?? msg.id}
                    className={`msg-assistant${flashingMessageId === msg.id ? " msg-jump-flash" : ""}`}
                    lang={assistantLang}
                    data-message-id={msg.id}
                    data-message-role="assistant"
                    data-turn-index={turnIdx}
                    data-stream-nav-item="true"
                    tabIndex={-1}
                    ref={(el) => {
                      msgRefs.current[msg.id] = el;
                    }}
                  >
                    <AssistantBlocks
                      msg={msg}
                      density={density}
                      foldSignal={foldSignal}
                      messagesBySession={snapshot.messagesBySession}
                      onSelectSession={handleOpenSubagentSession}
                      onEnsureSubagentLoaded={handleEnsureSubagentLoaded}
                      onOpenFile={handleOpenChatFile}
                      onOpenWork={handleOpenWorkFromStream}
                      boundWorkId={effectiveLinkedWork?.id ?? boundWorkId}
                      resolveImageSrc={chatImageResolver}
                    />
                    {msg.mediaAttachments && msg.mediaAttachments.length > 0 && (
                      <SessionMediaAttachmentGrid
                        attachments={msg.mediaAttachments}
                        hostId={session.hostId}
                        sessionId={session.id}
                        loadAttachment={bridge.getSessionAttachment}
                        onOpenLightbox={setLightboxImage}
                        onOpenFile={handleOpenMediaFile}
                      />
                    )}
                    {msg.codeSnippet && !msg.content.includes("```") && (
                      <pre className="msg-code mono">{msg.codeSnippet}</pre>
                    )}
                    {msg.deliverables && (
                      <DeliverablesCard
                        deliverables={msg.deliverables}
                        density={density}
                        onOpenDiffFile={
                          onOpenDiffFile
                            ? (filePath) =>
                                onOpenDiffFile(filePath, msg.turnChangesSeq)
                            : undefined
                        }
                      />
                    )}
                    {msg.artifacts && msg.artifacts.length > 0 && (
                      <AssistantArtifactsBar
                        sessionId={session.id}
                        artifacts={msg.artifacts}
                        hostOffline={Boolean(hostOffline)}
                        onOpenLightbox={setLightboxImage}
                      />
                    )}
                    <AssistantFooter
                      msg={msg}
                      isActiveTurn={isActiveTurn}
                      isLatestCompleted={msg.id === lastCompletedId}
                      canFork={canForkFromAssistantMessage(
                        session,
                        msg,
                        msg.id === lastCompletedId,
                        sessionCaps,
                        canMutateSession,
                      )}
                      onFork={() =>
                        void bridge.forkSession(
                          session.id,
                          isAcpSession
                            ? sessionCaps.canCursorFork && msg.cursorId
                              ? { cursorId: msg.cursorId }
                              : undefined
                            : { atSeq: msg.seq },
                        )
                      }
                      canRewind={
                        canRewindToMessage(
                          session,
                          msg,
                          sessionCaps,
                          canMutateSession,
                        ) &&
                        (msg.id !== lastCompletedId || sessionCaps.rewindsFiles)
                      }
                      onRewind={() => openRewindModalForMessage(msg)}
                    />
                  </article>
                );
              })}
                {session.activeCompaction && (
                  <CompactionInProgressLine active={session.activeCompaction} />
                )}
              </div>
            </StreamScrollAnchorContext.Provider>
          )}
        </div>
        <SelectionPopover
          rect={quoteSel?.rect ?? null}
          boundsRect={quoteSel?.boundsRect ?? null}
          actions={selectionActions}
          onDismiss={() => setQuoteSel(null)}
          testId="conversation-selection-popover"
        />
        {userTurns.length > 1 && (
          <nav className="turn-rail" aria-label="轮次定位轨">
            {userTurns.map((msg, idx) => {
              const preview = summarizeUserMessagePreview(msg, 28);
              return (
                <button
                  key={msg.id}
                  type="button"
                  className="turn-tick user"
                  onClick={() => {
                    onDetachFromBottom(scrollFollowRef.current);
                    msgRefs.current[msg.id]?.scrollIntoView({
                      behavior: "smooth",
                      block: "start",
                    });
                  }}
                  aria-label={`跳转到 #${idx + 1}`}
                >
                  <span className="turn-tick-tip">
                    #{idx + 1} {preview}
                  </span>
                </button>
              );
            })}
          </nav>
        )}
        {showJumpBottom && (
          <button
            type="button"
            className="jump-bottom-btn"
            onClick={handleJumpToBottom}
            aria-label="回到底部"
          >
            <ArrowDown size={13} />
            <span>回到底部</span>
          </button>
        )}
      </div>
      <div
        className={`composer-dock-wrap${hasScrollBelow || showJumpBottom ? " has-scroll-below" : ""}`}
        onKeyDown={(e) => {
          if (e.defaultPrevented) return;
          if (e.key !== "Escape") return;
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (
            kb.hasOverlay ||
            kb.shortcutSheetOpen ||
            kb.pendingChord ||
            kb.escStopHint
          ) {
            return;
          }
          const target = e.target;
          if (
            !(target instanceof HTMLElement) ||
            (!target.classList.contains("composer-textarea") &&
              !target.closest(".composer-textarea"))
          ) {
            return;
          }
          if (
            document.querySelector(
              ".modal-backdrop, .popover-menu, .session-context-menu, .composer-popover, .composer-suggest-menu, .composer-inline-popover, .composer-preview-popover, .composer-att-popover",
            )
          ) {
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          scrollRef.current?.focus({ preventScroll: true });
          kb.focusRegion("stream");
        }}
      >
        {sessionError && messages.length > 0 && (
          <div className="composer-inner" style={{ marginBottom: 7 }}>
            <div
              className="composer-error-bar"
              role="alert"
              data-testid="session-inline-error-bar"
            >
              <span className="composer-inline">
                <AlertCircle
                  size={13}
                  style={{
                    color: "var(--metis-status-danger)",
                    flexShrink: 0,
                  }}
                />
                <span>{sessionError}</span>
              </span>
              <span className="composer-error-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() =>
                    void bridge.selectSession(session.id, {
                      hostId: session.hostId,
                    })
                  }
                >
                  重试
                </button>
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  aria-label="关闭错误提示"
                  title="关闭"
                  data-testid="session-inline-error-dismiss-btn"
                  onClick={() => bridge.dismissSessionError(session.id)}
                >
                  <X size={12} />
                </button>
              </span>
            </div>
          </div>
        )}
        {snapshot.lastError && snapshot.lastError !== sessionError && (
          <div className="composer-inner" style={{ marginBottom: 7 }}>
            <div
              className="composer-error-bar"
              role="alert"
              data-testid="composer-error-bar"
            >
              <span className="composer-inline">
                <AlertCircle
                  size={13}
                  style={{ color: "var(--metis-status-danger)", flexShrink: 0 }}
                />
                <span>{snapshot.lastError}</span>
              </span>
              <span className="composer-error-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => {
                    bridge.dismissError();
                    void (bridge.refreshWorkbench
                      ? bridge.refreshWorkbench()
                      : bridge.refreshLiveState());
                  }}
                >
                  重试
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => bridge.dismissError()}
                >
                  关闭
                </button>
              </span>
            </div>
          </div>
        )}
        {!isArchived && session.plan && session.plan.entries.length > 0 && (
          <div className="composer-inner plan-strip-slot">
            <SessionPlanStrip
              sessionId={session.id}
              plan={session.plan}
              hostOffline={Boolean(hostOffline)}
              hasBottomDock={Boolean(approval || question)}
            />
          </div>
        )}
        {isArchived ? (
          <div className="composer-inner">
            <div
              className={`archived-composer-bar ${isArchivedCwdMissing ? "is-missing-cwd" : ""}`}
              role="region"
              aria-label="已归档会话只读提示"
              data-testid="archived-composer-bar"
            >
              <span className="archived-composer-copy">
                {isArchivedCwdMissing ? (
                  <>
                    <AlertTriangle
                      size={14}
                      className="archived-composer-icon is-warn"
                      aria-hidden="true"
                    />
                    <span>原目录或 Worktree 已清理，无法继续原会话</span>
                  </>
                ) : (
                  <>
                    <Archive
                      size={14}
                      className="archived-composer-icon"
                      aria-hidden="true"
                    />
                    <span>已归档会话无法发送消息</span>
                  </>
                )}
              </span>
              {isArchivedCwdMissing ? (
                <button
                  type="button"
                  className="btn-primary archived-composer-restore"
                  disabled={hostOffline || !onContinueInMainRepo}
                  title={
                    hostOffline
                      ? "节点离线，重连后可在主仓新建会话"
                      : "在主仓新建会话"
                  }
                  onClick={() => onContinueInMainRepo?.(session)}
                  data-testid="archived-composer-continue-btn"
                >
                  <CornerUpRight size={12} aria-hidden="true" />
                  <span>在主仓新建会话</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-primary archived-composer-restore"
                  disabled={hostOffline || restoring}
                  title={
                    hostOffline ? "节点离线，重连后可恢复会话" : "恢复并继续对话"
                  }
                  onClick={() => void handleRestore(session.id)}
                  data-testid="archived-composer-restore-btn"
                >
                  <RotateCcw size={12} aria-hidden="true" />
                  <span>恢复并继续对话</span>
                </button>
              )}
            </div>
            <SessionTelemetryStrip
              session={session}
              activeModelsCount={nodeModels.length}
              showModel
            />
          </div>
        ) : approval || question ? (
          <div className="composer-inner">
            <BottomDock
              approval={approval}
              question={question}
              onResolveApproval={onResolveApproval}
              onAnswerQuestion={onAnswerQuestion}
              onRespondApproval={(id, d, n) => bridge.respondApproval(id, d, n)}
              onRespondQuestion={(id, a, target) =>
                bridge.respondQuestion(id, a, {
                  sessionId: session.id,
                  nodeId: session.hostId,
                  ...target,
                })
              }
              onRespondElicitation={
                bridge.respondElicitation
                  ? (id, r) => bridge.respondElicitation!(id, r)
                  : undefined
              }
              onOpenExternalUrl={
                bridge.openExternalUrl
                  ? (url) => bridge.openExternalUrl!(url)
                  : undefined
              }
            />
          </div>
        ) : isSubagentReadOnly ? (
          <div className="composer-inner">
            <div
              className="subagent-readonly-bar"
              role="region"
              aria-label="子代理只读提示"
              data-testid="subagent-readonly-bar"
            >
              <span className="subagent-readonly-copy">
                {session.status === "running" ? (
                  <Bot
                    size={14}
                    className="subagent-readonly-icon is-running"
                    aria-hidden="true"
                  />
                ) : (
                  <Lock
                    size={14}
                    className="subagent-readonly-icon"
                    aria-hidden="true"
                  />
                )}
                <span>此子代理为一次性任务，仅支持只读查看</span>
              </span>
              <span className="subagent-readonly-actions">
                {session.status === "running" && (
                  <button
                    type="button"
                    className="btn-danger subagent-stop-btn"
                    onClick={() => onStopRun(session.id)}
                    data-testid="subagent-stop-btn"
                  >
                    <Square size={11} aria-hidden="true" />
                    <span>中断子代理</span>
                  </button>
                )}
                {session.parentSessionId && (
                  <button
                    type="button"
                    className="btn-primary subagent-parent-btn"
                    onClick={() => {
                      const parentId = session.parentSessionId;
                      if (!parentId) return;
                      if (onSelectSession)
                        onSelectSession(parentId, session.hostId);
                      else
                        void bridge.selectSession(parentId, {
                          hostId: session.hostId,
                        });
                    }}
                    title="返回父会话 (g p)"
                    data-testid="subagent-back-parent-btn"
                  >
                    <ArrowLeft size={12} aria-hidden="true" />
                    <span>返回父会话</span>
                  </button>
                )}
              </span>
            </div>
            <SessionTelemetryStrip
              session={session}
              activeModelsCount={nodeModels.length}
              showModel
            />
          </div>
        ) : (
          <>
            {!session.isDraft &&
              !isArchived &&
              !isSubagent &&
              !hostOffline &&
              session.telemetry.contextPct >= 80 &&
              dismissedHandoffSessionId !== session.id && (
                <div className="composer-inner">
                  <div
                    className="goal-handoff-banner"
                    role="status"
                    data-testid="goal-handoff-banner"
                  >
                    <span className="goal-handoff-copy">
                      <CornerUpRight size={13} aria-hidden="true" />
                      <span>
                        当前上下文占用已达{" "}
                        <strong className="mono tnum">
                          {Math.round(session.telemetry.contextPct)}%
                        </strong>
                        ，可压缩上下文或发起目标级交接至新会话。
                      </span>
                    </span>
                    <span className="goal-handoff-actions">
                      {onCompactContext && (
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ height: 24, fontSize: 11.5 }}
                          onClick={onCompactContext}
                        >
                          压缩上下文
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-primary"
                        style={{ height: 24, fontSize: 11.5 }}
                        data-testid="goal-handoff-btn"
                        onClick={() => handleGoalHandoff()}
                      >
                        目标级交接
                      </button>
                      <button
                        type="button"
                        className="icon-btn icon-btn-sm"
                        aria-label="收起交接提示"
                        onClick={() => setDismissedHandoffSessionId(session.id)}
                      >
                        <X size={12} />
                      </button>
                    </span>
                  </div>
                </div>
              )}
            {effectiveLinkedWork?.stageReady &&
              !isSubagent &&
              (effectiveLinkedWork.status === "shaping" ||
                effectiveLinkedWork.status === "ready") &&
              (effectiveLinkedWork.stageReady.targetStage == null ||
                effectiveLinkedWork.stageReady.targetStage === "ready" ||
                effectiveLinkedWork.stageReady.targetStage === "active") &&
              dismissedStageReadyKey !==
                `${effectiveLinkedWork.id}:${effectiveLinkedWork.stageReady.emittedAt}` && (
                <div
                  className="thread-stage-ready-banner"
                  role="status"
                  data-testid="thread-stage-ready-banner"
                >
                  <span className="thread-stage-ready-text">
                    <Sparkles size={12} aria-hidden="true" />
                    <span>
                      ✦ 阶段成果已就绪：「{effectiveLinkedWork.stageReady.summary}」
                    </span>
                  </span>
                  <span className="thread-stage-ready-actions">
                    {supportsIsolatedCheckout && (
                      <button
                        type="button"
                        className={`thread-stage-ready-isolate-chip${
                          stageReadyIsolate ? " is-active" : ""
                        }`}
                        aria-pressed={stageReadyIsolate}
                        disabled={threadWorkBusy}
                        data-testid="thread-stage-ready-isolate-toggle"
                        title="在独立 Git Worktree 隔离分支中执行"
                        onClick={() => setStageReadyIsolate((v) => !v)}
                      >
                        <GitBranch size={11} aria-hidden="true" />
                        <span>隔离分支</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-primary thread-stage-ready-handoff-btn"
                      disabled={threadWorkBusy}
                      data-testid="thread-stage-ready-handoff-btn"
                      onClick={() =>
                        void handleThreadHandoffDispatch({
                          roleId: "orchestrator",
                          ...(supportsIsolatedCheckout
                            ? {
                                isolation: stageReadyIsolate
                                  ? "isolated"
                                  : "in_place",
                                ...(stageReadyIsolate
                                  ? { createWorktree: true }
                                  : {}),
                              }
                            : {}),
                          handoffFromSessionId: session.isDraft
                            ? undefined
                            : session.id,
                          handoffSummary:
                            effectiveLinkedWork.stageReady?.summary,
                        })
                      }
                    >
                      <span>移交编排执行</span>
                      <ArrowRight size={11} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="thread-stage-ready-dismiss-btn"
                      disabled={threadWorkBusy}
                      data-testid="thread-stage-ready-dismiss-btn"
                      onClick={() =>
                        setDismissedStageReadyKey(
                          `${effectiveLinkedWork.id}:${effectiveLinkedWork.stageReady!.emittedAt}`,
                        )
                      }
                    >
                      继续在此讨论
                    </button>
                  </span>
                </div>
              )}
            <FloatingComposer
            session={session}
            disabled={Boolean(hostOffline)}
            isLiveMode={snapshot.isLiveMode}
            modelsLoaded={composerModelsLoaded}
            hostOnline={composerHostOnline}
            hasGlobalError={Boolean(snapshot.lastError)}
            onSend={handleSend}
            onStop={() => onStopRun(session.id)}
            queuedMessages={queuedMessages}
            queuePaused={session.queuePaused === true}
            queuePausedReason={session.queuePausedReason}
            onRemoveQueued={(itemId) => {
              if (onRemoveQueued) onRemoveQueued(session.id, itemId);
              else void bridge.removeQueuedMessage(session.id, itemId);
            }}
            onResumeQueued={() => {
              void bridge.resumeQueuedMessages?.(session.id);
            }}
            draftOverride={draftOverride ?? localDraft}
            onDraftConsumed={() => {
              setLocalDraft(null);
              onDraftConsumed?.();
            }}
            incomingAttachment={activeIncomingAttachment}
            onIncomingAttachmentConsumed={() => {
              if (localAttachment) setLocalAttachment(null);
              else onIncomingAttachmentConsumed?.();
            }}
            diffComments={diffComments}
            diffCommentsCount={diffCommentsCount}
            onClearDiffComments={onClearDiffComments}
            onRemoveDiffComment={onRemoveDiffComment}
            onJumpToAttachment={onJumpToAttachment}
            onOpenFile={handleOpenChatFile}
            workspaceFiles={workspaceFiles}
            onSearchWorkspaceFiles={handleSearchWorkspaceFiles}
            availableCommands={availableCommands}
            textareaRef={composerTextareaRef}
            onFocusComposer={onFocusComposer}
            onOpenModelSettings={onOpenModelSettings}
            onOpenSkillsSettings={
              onOpenSettings ? () => onOpenSettings("skills") : undefined
            }
            onCompactContext={onCompactContext}
            onExecuteArtifactCommand={handleExecuteArtifactCommand}
            activeModels={nodeModels}
            configurableProviders={nodeProviders}
            effortByModel={snapshot.effortByModel}
            activeProvider={session.provider ?? snapshot.activeProvider}
            onSelectModel={(p, m, eff) =>
              bridge.selectModel(session.hostId, p, m, eff, session.id)
            }
            onPermissionModeChange={handlePermissionModeChange}
            roles={snapshot.rolesByNode?.[session.hostId]}
            onSelectRole={
              bridge.setDraftRole
                ? (roleId) => bridge.setDraftRole!(session.id, roleId)
                : undefined
            }
            onSaveRolePreset={
              bridge.saveRole
                ? (role, preset) =>
                    bridge.saveRole!(
                      session.hostId,
                      buildRolePresetSaveInput(role, preset),
                    )
                : undefined
            }
            onOpenRoleSettings={
              onOpenSettings ? () => onOpenSettings("roles") : undefined
            }
            onRevokeSessionGrant={
              bridge.revokeSessionGrant
                ? (grantId) => bridge.revokeSessionGrant!(session.id, grantId)
                : undefined
            }
            onSetConfigOption={
              bridge.setSessionConfigOption
                ? (configId, value) =>
                    bridge.setSessionConfigOption!(session.id, configId, value)
                : undefined
            }
            gitStatus={sessionGitStatus}
            canAttachDirectories={canAttachAdditionalDirectories(
              session,
              sessionCaps,
              composerHostOnline,
            )}
            onAddAdditionalDirectory={
              bridge.setDraftAdditionalDirectories
                ? (dirPath) => {
                    const prev = session.draftAdditionalDirectories ?? [];
                    bridge.setDraftAdditionalDirectories!(session.id, [
                      ...prev,
                      dirPath,
                    ]);
                  }
                : undefined
            }
            onRemoveAdditionalDirectory={
              bridge.setDraftAdditionalDirectories
                ? (dirPath) => {
                    const prev = session.draftAdditionalDirectories ?? [];
                    bridge.setDraftAdditionalDirectories!(
                      session.id,
                      prev.filter((d) => d !== dirPath),
                    );
                  }
                : undefined
            }
            onPickAdditionalDirectory={
              bridge.setDraftAdditionalDirectories
                ? async () => {
                    if (!session.isDraft) return null;
                    if (session.isRemote) {
                      setRemoteExtraDirModal({
                        sessionId: session.id,
                        nodeId: session.hostId,
                        hostName: session.hostName || "远程主机",
                      });
                      return null;
                    }
                    if (!bridge.pickDirectory) return null;
                    const res = await bridge.pickDirectory(session.hostId, {
                      defaultPath: session.cwd || undefined,
                      title: "选择附加参考目录",
                    });
                    if (!res.ok) {
                      if (res.code === "BROWSE_REQUIRED") {
                        setRemoteExtraDirModal({
                          sessionId: session.id,
                          nodeId: session.hostId,
                          hostName: session.hostName || "远程主机",
                        });
                      }
                      return null;
                    }
                    const picked = res.path?.trim();
                    if (!picked) return null;
                    const prev = session.draftAdditionalDirectories ?? [];
                    bridge.setDraftAdditionalDirectories!(session.id, [
                      ...prev,
                      picked,
                    ]);
                    return picked;
                  }
                : undefined
            }
          />
          </>
        )}
      </div>
      {rewindModal && (
        <RewindConfirmModal
          sessionTitle={session.title}
          removedTurnCount={rewindModal.removedTurnCount}
          firstRemovedSnippet={rewindModal.firstRemovedSnippet}
          rewindsFiles={sessionCaps.rewindsFiles}
          canFork={sessionCaps.canFork}
          submitting={rewinding}
          error={rewindError}
          onCancel={() => {
            if (!rewinding) {
              setRewindModal(null);
              setRewindError(null);
            }
          }}
          onConfirmRewind={() => void handleConfirmRewind()}
          onForkInstead={
            sessionCaps.canFork
              ? () => void handleForkInsteadOfRewind()
              : undefined
          }
        />
      )}
      {remoteExtraDirModal && (
        <RemoteDirModal
          nodeId={remoteExtraDirModal.nodeId}
          hostName={remoteExtraDirModal.hostName}
          title="附加参考目录"
          confirmLabel="附加此目录"
          onSelectPath={(dirPath) => {
            if (
              bridge.setDraftAdditionalDirectories &&
              session.isDraft &&
              session.id === remoteExtraDirModal.sessionId
            ) {
              const prev = session.draftAdditionalDirectories ?? [];
              bridge.setDraftAdditionalDirectories(session.id, [
                ...prev,
                dirPath,
              ]);
            }
          }}
          onClose={() => setRemoteExtraDirModal(null)}
        />
      )}
      <ImageLightbox
        item={lightboxImage}
        onClose={() => setLightboxImage(null)}
      />
    </section>
  );
}
