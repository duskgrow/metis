import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type MutableRefObject,
  type RefObject,
} from "react";
import {
  AlertCircle,
  ArrowUp,
  ClipboardList,
  Code2,
  CornerDownRight,
  CornerUpRight,
  Eye,
  FileDiff,
  FileText,
  FolderPlus,
  Image as ImageIcon,
  Paperclip,
  Plus,
  Quote,
  ShieldCheck,
  Square,
  Upload,
  X,
} from "lucide-react";
import { parseSlashCommandLine } from "@metis/protocol/runtime";
import { isAcpProvider, isAcpSessionId } from "../bridge/electron-acp";
import { resolveSessionRuntimeCapabilities } from "../bridge/session-runtime";
import {
  composerDrafts,
  resolveComposerDraftHostId,
  resolveComposerDraftKey,
} from "../bridge/composer-drafts";
import { validateWorktreeBranchName } from "../bridge/electron-actions";
import {
  buildSafeImageDataUrl,
  formatByteSize,
  prepareMediaAttachmentsFromFiles,
} from "../bridge/media-attachments";
import {
  resolveUniqueWorkspaceFilePath,
  type ParsedFileReference,
} from "../bridge/path-utils";
import {
  FALLBACK_METIS_PLATFORM_COMMANDS,
  filterSlashCommands,
  formatSlashCommandSourceLabel,
  resolvePlatformCommandName,
  SLASH_COMMAND_ATTACHMENTS_UNSUPPORTED_ERROR,
} from "../bridge/slash-commands";
import { emitInfoToast } from "../bridge/snapshot-utils";
import type {
  ComposerAttachment,
  ConfigurableProviderInfo,
  InlineDiffComment,
  MetisPromptContentPart,
  MetisRoleSpec,
  ModelCatalogEntry,
  PermissionMode,
  QueuedMessageItem,
  ReasoningEffort,
  SendMessageOptions,
  SendMessageResult,
  SessionItem,
  SlashCommandDescriptor,
  WorkspaceGitStatus,
} from "../bridge/types";
import type { DiffCommentPayload } from "../bridge/types-session";
import { useKeyboard, useRegisterOverlay } from "../keyboard/context";
import { isMacPlatform } from "../keyboard/registry";
import {
  dispatchOpenArtifact,
  findArtifactByQuery,
} from "./artifacts-utils";
import {
  composerAttachmentToInlineNode,
  createEmptyComposerDocument,
  createSentinelToken,
  detectEditorTrigger,
  findEquivalentInlineNodeId,
  hydrateComposerDocumentFromDraft,
  inlineImagesToLimitAttachments,
  insertInlineNodeInDocument,
  isInlineEmbeddableAttachment,
  pruneOrphanInlineNodes,
  serializeComposerDocument,
  type ComposerDocument,
  type ComposerEditorTrigger,
  type ComposerInlineNode,
  type ComposerPreviewBlock,
} from "./composer-document";
import {
  MarkdownComposerEditor,
  type MarkdownComposerHandle,
  type MarkdownComposerSelectionInfo,
  type MarkdownComposerSubmitMeta,
} from "./MarkdownComposerEditor";
import { ImageLightbox, type LightboxImage } from "./MediaAttachments";
import {
  canAttachAdditionalDirectories,
  formatDirBasename,
} from "./mcp-dirs-utils";
import {
  DEFAULT_METIS_ROLE_ID,
  resolveCanonicalRoleId,
} from "@metis/protocol/roles";
import { FALLBACK_DEFAULT_ROLE } from "./RolePicker";
import {
  RunProfileCapsule,
  resolveRolePresetSyncTarget,
} from "./RunProfileCapsule";
import { SessionOptionsPopover } from "./SessionOptionsPopover";
import { SessionTelemetryStrip } from "./SessionTelemetryStrip";

export interface ComposerDraftOverride {
  text: string;
  attachments?: ComposerAttachment[];
  inlineNodes?: Readonly<Record<string, ComposerInlineNode>>;
  nonce: number;
}
export interface IncomingComposerAttachment {
  item: ComposerAttachment;
  nonce: number;
}
export type ComposerTextareaRef =
  MutableRefObject<HTMLElement | null> | RefObject<HTMLElement>;
interface FloatingComposerProps {
  session: SessionItem;
  disabled: boolean;
  isLiveMode?: boolean;
  modelsLoaded?: boolean;
  hostOnline?: boolean;
  hasGlobalError?: boolean;
  onSend: (
    text: string,
    mode: "send" | "queue" | "steer",
    opts?: SendMessageOptions,
  ) => void | Promise<SendMessageResult | void>;
  onStop: () => void;
  draftOverride?: ComposerDraftOverride | null;
  onDraftConsumed?: () => void;
  incomingAttachment?: IncomingComposerAttachment | null;
  onIncomingAttachmentConsumed?: () => void;
  diffComments?: readonly InlineDiffComment[];
  diffCommentsCount?: number;
  onClearDiffComments?: () => void;
  onRemoveDiffComment?: (id: string) => void;
  onJumpToAttachment?: (
    att: ComposerAttachment,
    specificComment?: DiffCommentPayload,
  ) => void;
  onOpenFile?: (target: ParsedFileReference) => void;
  workspaceFiles?: string[];
  onSearchWorkspaceFiles?: (query: string) => Promise<string[]>;
  availableCommands?: readonly SlashCommandDescriptor[];
  textareaRef?: ComposerTextareaRef;
  onFocusComposer?: () => void;
  onOpenModelSettings?: (provider?: string) => void;
  onCompactContext?: () => void;
  onExecuteArtifactCommand?: (query: string) => void | Promise<void>;
  activeModels?: readonly ModelCatalogEntry[];
  configurableProviders?: readonly ConfigurableProviderInfo[];
  effortByModel?: Readonly<Record<string, string>>;
  activeProvider?: string;
  onSelectModel?: (
    provider: string,
    model: string,
    effort?: string,
  ) => void | boolean | Promise<boolean | void>;
  placeholder?: string;
  onPermissionModeChange?: (mode: PermissionMode) => void;
  roles?: readonly MetisRoleSpec[];
  onSelectRole?: (roleId: string) => void;
  onSaveRolePreset?: (
    role: MetisRoleSpec,
    preset: {
      readonly preferredModel: string;
      readonly effort?: string;
      readonly provider?: string;
    },
  ) =>
    | Promise<{ readonly ok: boolean; readonly error?: string }>
    | { readonly ok: boolean; readonly error?: string };
  onOpenRoleSettings?: () => void;
  onOpenSkillsSettings?: () => void;
  onRevokeSessionGrant?: (grantId: string) => void | Promise<unknown>;
  onSetConfigOption?: (
    configId: string,
    value: string | boolean,
  ) => Promise<{ ok: boolean; error?: string } | void> | void;
  queuedMessages?: readonly QueuedMessageItem[];
  queuePaused?: boolean;
  queuePausedReason?: "host_restart" | "recovery_failed";
  onRemoveQueued?: (itemId: string) => void;
  onResumeQueued?: () => void;
  gitStatus?: WorkspaceGitStatus;
  canAttachDirectories?: boolean;
  onAddAdditionalDirectory?: (dirPath: string) => void;
  onRemoveAdditionalDirectory?: (dirPath: string) => void;
  onPickAdditionalDirectory?: () => Promise<string | null> | void;
}

export function AttachmentKindIcon({
  kind,
  size = 11,
}: {
  kind: ComposerAttachment["kind"];
  size?: number;
}) {
  if (kind === "image")
    return <ImageIcon size={size} className="composer-att-icon" />;
  if (kind === "uploaded_file")
    return <Paperclip size={size} className="composer-att-icon" />;
  if (kind === "quote")
    return <Quote size={size} className="composer-att-icon" />;
  if (kind === "file_snippet")
    return <Code2 size={size} className="composer-att-icon" />;
  if (kind === "diff_snippet" || kind === "diff_comments")
    return <FileDiff size={size} className="composer-att-icon" />;
  if (kind === "paste")
    return <ClipboardList size={size} className="composer-att-icon" />;
  return <FileText size={size} className="composer-att-icon" />;
}

function findMatchingAttachment(
  list: readonly ComposerAttachment[],
  incoming: ComposerAttachment,
): ComposerAttachment | undefined {
  return list.find((a) => {
    if (a.kind !== incoming.kind) return false;
    if (incoming.kind === "file_snippet") {
      return (
        a.filePath === incoming.filePath &&
        a.startLine === incoming.startLine &&
        a.endLine === incoming.endLine
      );
    }
    if (incoming.kind === "diff_snippet") {
      return (
        a.filePath === incoming.filePath &&
        a.startLine === incoming.startLine &&
        a.endLine === incoming.endLine &&
        a.side === incoming.side &&
        a.focusText === incoming.focusText
      );
    }
    if (incoming.kind === "quote") {
      const aBody = a.content ?? a.detail ?? a.label;
      const bBody = incoming.content ?? incoming.detail ?? incoming.label;
      return a.sourceMessageId === incoming.sourceMessageId && aBody === bBody;
    }
    if (incoming.kind === "file") {
      return (a.filePath ?? a.label) === (incoming.filePath ?? incoming.label);
    }
    if (incoming.kind === "paste") {
      return Boolean(incoming.content && a.content === incoming.content);
    }
    return a.id === incoming.id;
  });
}

function formatAttachmentMeta(att: ComposerAttachment): string | null {
  if (att.truncated) return "已截断";
  if (att.filePath && typeof att.startLine === "number") {
    const range =
      typeof att.endLine === "number" && att.endLine !== att.startLine
        ? `L${att.startLine}-${att.endLine}`
        : `L${att.startLine}`;
    return `${att.filePath}:${range}`;
  }
  if (att.sourceRole) {
    const roleLabel =
      att.sourceRole === "user"
        ? "用户消息"
        : att.sourceRole === "tool"
          ? "工具输出"
          : "助手回复";
    return typeof att.sourceTurnIndex === "number"
      ? `${roleLabel} #${att.sourceTurnIndex}`
      : roleLabel;
  }
  return null;
}

function canJumpAttachment(att: ComposerAttachment): boolean {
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

function formatCommentRange(c: {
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

function pickConsistentValue<T>(
  values: readonly (T | undefined)[],
): T | undefined {
  if (values.length === 0) return undefined;
  const first = values[0];
  if (first === undefined) return undefined;
  return values.every((v) => v === first) ? first : undefined;
}

function toDiffCommentPayload(c: InlineDiffComment): DiffCommentPayload {
  return {
    id: c.id,
    filePath: c.filePath,
    line: c.line,
    ...(c.endLine !== undefined ? { endLine: c.endLine } : {}),
    ...(c.side !== undefined ? { side: c.side } : {}),
    ...(c.hunkHeader !== undefined ? { hunkHeader: c.hunkHeader } : {}),
    ...(c.codeExcerpt !== undefined ? { codeExcerpt: c.codeExcerpt } : {}),
    ...(c.scope !== undefined ? { scope: c.scope } : {}),
    ...(c.baseSha !== undefined ? { baseSha: c.baseSha } : {}),
    ...(c.turn !== undefined ? { turn: c.turn } : {}),
    body: c.body,
  };
}

function buildDiffCommentsAttachment(
  diffComments: readonly InlineDiffComment[] | undefined,
  count: number,
  id: string,
): ComposerAttachment {
  const hasList = Boolean(diffComments && diffComments.length > 0);
  const scope = hasList
    ? pickConsistentValue(diffComments!.map((c) => c.scope))
    : undefined;
  const baseSha = hasList
    ? pickConsistentValue(diffComments!.map((c) => c.baseSha))
    : undefined;
  const turn = hasList
    ? pickConsistentValue(diffComments!.map((c) => c.turn))
    : undefined;
  return {
    id,
    kind: "diff_comments",
    label: `Diff 批注 (${count})`,
    count,
    ...(scope !== undefined ? { scope } : {}),
    ...(baseSha !== undefined ? { baseSha } : {}),
    ...(turn !== undefined ? { turn } : {}),
    detail: hasList
      ? diffComments!
          .map((c) => `${formatCommentRange(c)} ${c.body}`)
          .join("\n")
      : undefined,
    comments: hasList ? diffComments!.map(toDiffCommentPayload) : undefined,
  };
}

const VIRTUAL_DIFF_CHIP_ID = "__diff_comments__";
const PASTE_COLLAPSE_UNDO_TIMEOUT_MS = 4000;

const MAX_AT_FILE_SUGGESTIONS = 8;

function scoreWorkspaceFileSuggestion(filePath: string, queryLower: string): number {
  const norm = filePath.replace(/\\/g, "/");
  const lower = norm.toLowerCase();
  const slashIdx = lower.lastIndexOf("/");
  const base = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;
  const dotIdx = base.lastIndexOf(".");
  const baseStem = dotIdx > 0 ? base.slice(0, dotIdx) : base;

  if (lower === queryLower) return 0;
  if (base === queryLower) return 1;
  if (baseStem === queryLower) return 2;
  if (base.startsWith(queryLower)) return 3;
  if (base.includes(queryLower)) return 4;
  if (lower.startsWith(queryLower)) return 5;
  if (lower.includes(`/${queryLower}`)) return 6;
  if (lower.includes(queryLower)) return 7;
  return -1;
}

/**
 * Rank workspace-relative file paths for `@` autocomplete suggestions.
 * Prioritizes exact path/basename/stem matches and basename prefix/substring
 * matches before directory path prefix/substring matches, tie-breaking by
 * shorter basename, shallower depth, and shorter path.
 */
export function rankWorkspaceFileSuggestions(
  files: readonly string[],
  query: string,
  limit = MAX_AT_FILE_SUGGESTIONS,
): string[] {
  const maxItems = Math.max(1, Math.floor(limit));
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of files) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  const q = query.trim().toLowerCase().replace(/\\/g, "/");
  if (!q) {
    return unique.slice(0, maxItems);
  }

  const scored: Array<{
    readonly path: string;
    readonly lower: string;
    readonly baseLen: number;
    readonly score: number;
    readonly depth: number;
  }> = [];
  for (const filePath of unique) {
    const score = scoreWorkspaceFileSuggestion(filePath, q);
    if (score < 0) continue;
    const norm = filePath.replace(/\\/g, "/");
    const slashIdx = norm.lastIndexOf("/");
    const baseLen = slashIdx >= 0 ? norm.length - slashIdx - 1 : norm.length;
    let depth = 0;
    for (let i = 0; i < norm.length; i += 1) {
      if (norm[i] === "/") depth += 1;
    }
    scored.push({
      path: filePath,
      lower: norm.toLowerCase(),
      baseLen,
      score,
      depth,
    });
  }

  scored.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    if (a.baseLen !== b.baseLen) return a.baseLen - b.baseLen;
    if (a.depth !== b.depth) return a.depth - b.depth;
    if (a.path.length !== b.path.length) return a.path.length - b.path.length;
    return a.lower.localeCompare(b.lower);
  });

  return scored.slice(0, maxItems).map((item) => item.path);
}

interface RecentAutoCollapseState {
  readonly nodeId: string;
  readonly lineCount: number;
  readonly label: string;
}

function formatInlineNodeLineRange(startLine?: number, endLine?: number): string {
  if (startLine === undefined || !Number.isFinite(startLine)) return "";
  const s = Math.trunc(startLine);
  if (endLine !== undefined && Number.isFinite(endLine) && Math.trunc(endLine) !== s) {
    return `L${s}-${Math.trunc(endLine)}`;
  }
  return `L${s}`;
}

function InlineNodeKindIcon({
  kind,
  hasSnippet,
  size = 12,
}: {
  kind: ComposerInlineNode["kind"];
  hasSnippet?: boolean;
  size?: number;
}) {
  if (kind === "image")
    return <ImageIcon size={size} className="composer-att-icon" />;
  if (kind === "pasted_text")
    return <ClipboardList size={size} className="composer-att-icon" />;
  if (kind === "quote")
    return <Quote size={size} className="composer-att-icon" />;
  if (kind === "diff_snippet")
    return <FileDiff size={size} className="composer-att-icon" />;
  if (kind === "directory")
    return <FolderPlus size={size} className="composer-att-icon" />;
  if (kind === "file_ref" && hasSnippet)
    return <Code2 size={size} className="composer-att-icon" />;
  return <FileText size={size} className="composer-att-icon" />;
}

function resolveInitialComposerState(
  draftOverride: ComposerDraftOverride | null | undefined,
  draftHostId: string,
  draftKey: string,
  draftPrefill: string | undefined,
): {
  readonly doc: ComposerDocument;
  readonly trayAttachments: ComposerAttachment[];
} {
  if (draftOverride) {
    return hydrateComposerDocumentFromDraft({
      text: draftOverride.text,
      inlineNodes: draftOverride.inlineNodes,
      attachments: draftOverride.attachments,
    });
  }
  const cached = composerDrafts.getSync(draftHostId, draftKey);
  if (
    cached &&
    (cached.text.length > 0 ||
      cached.attachments.length > 0 ||
      (cached.inlineNodes && Object.keys(cached.inlineNodes).length > 0))
  ) {
    return hydrateComposerDocumentFromDraft(cached);
  }
  return {
    doc: {
      rawBuffer: draftPrefill ?? "",
      inlineNodes: {},
    },
    trayAttachments: [],
  };
}

export function FloatingComposer({
  session,
  disabled,
  isLiveMode = false,
  modelsLoaded,
  hostOnline,
  hasGlobalError = false,
  onSend,
  onStop,
  draftOverride,
  onDraftConsumed,
  incomingAttachment,
  onIncomingAttachmentConsumed,
  diffComments,
  diffCommentsCount = 0,
  onClearDiffComments,
  onRemoveDiffComment,
  onJumpToAttachment,
  onOpenFile,
  workspaceFiles = [],
  onSearchWorkspaceFiles,
  availableCommands = FALLBACK_METIS_PLATFORM_COMMANDS,
  textareaRef: externalTaRef,
  onFocusComposer,
  onOpenModelSettings,
  onCompactContext,
  onExecuteArtifactCommand,
  activeModels = [],
  configurableProviders = [],
  effortByModel = {},
  activeProvider,
  onSelectModel,
  placeholder: placeholderProp,
  onPermissionModeChange: _onPermissionModeChange,
  roles,
  onSelectRole,
  onSaveRolePreset,
  onOpenRoleSettings,
  onOpenSkillsSettings,
  onRevokeSessionGrant,
  onSetConfigOption,
  queuedMessages = [],
  queuePaused = false,
  queuePausedReason,
  onRemoveQueued,
  onResumeQueued,
  gitStatus,
  canAttachDirectories,
  onAddAdditionalDirectory,
  onRemoveAdditionalDirectory,
  onPickAdditionalDirectory,
}: FloatingComposerProps) {
  const kb = useKeyboard();
  const draftHostId = resolveComposerDraftHostId(session.hostId);
  const draftKey = resolveComposerDraftKey(session.id);
  const initialComposerStateRef = useRef<{
    readonly doc: ComposerDocument;
    readonly trayAttachments: ComposerAttachment[];
  } | null>(null);
  if (initialComposerStateRef.current === null) {
    initialComposerStateRef.current = resolveInitialComposerState(
      draftOverride,
      draftHostId,
      draftKey,
      session.draftPrefill,
    );
  }
  const [doc, setDoc] = useState<ComposerDocument>(
    () => initialComposerStateRef.current!.doc,
  );
  const [attachments, setAttachments] = useState<ComposerAttachment[]>(
    () => initialComposerStateRef.current!.trayAttachments,
  );
  const [openPop, setOpenPop] = useState<
    | "attach"
    | "profile"
    | "grants"
    | "options"
    | "preview"
    | null
  >(null);
  const [remoteDirInputOpen, setRemoteDirInputOpen] = useState(false);
  const [remoteDirDraft, setRemoteDirDraft] = useState("");
  const [rolePulse, setRolePulse] = useState(false);
  const [revokingGrantId, setRevokingGrantId] = useState<string | null>(null);
  const [revokingAllGrants, setRevokingAllGrants] = useState(false);
  const [previewChipId, setPreviewChipId] = useState<string | null>(null);
  const [inspectedNodeId, setInspectedNodeId] = useState<string | null>(null);
  const [recentAutoCollapse, setRecentAutoCollapse] =
    useState<RecentAutoCollapseState | null>(null);
  const [pulsingChipId, setPulsingChipId] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(
    null,
  );
  const resolveInitialRoleId = (
    rawRoleId: string | undefined,
    roleList: readonly MetisRoleSpec[] | undefined,
  ): string => {
    if (rawRoleId?.trim()) {
      const canonical = resolveCanonicalRoleId(rawRoleId.trim());
      if (!roleList || roleList.length === 0) return canonical;
      if (roleList.some((r) => r.id === canonical)) return canonical;
      if (roleList.some((r) => r.id === rawRoleId.trim())) return rawRoleId.trim();
      return canonical;
    }
    return (
      roleList?.find((r) => r.isDefault)?.id ??
      roleList?.find((r) => r.id === DEFAULT_METIS_ROLE_ID)?.id ??
      DEFAULT_METIS_ROLE_ID
    );
  };
  const [draftRoleId, setDraftRoleId] = useState<string>(() =>
    resolveInitialRoleId(session.roleId, roles),
  );
  const draftRoleIdRef = useRef<string>(draftRoleId);
  draftRoleIdRef.current = draftRoleId;
  const onSelectRoleRef = useRef(onSelectRole);
  onSelectRoleRef.current = onSelectRole;
  const [provider, setProvider] = useState<string | undefined>(
    session.provider ?? activeProvider,
  );
  const [modelName, setModelName] = useState<string | undefined>(session.model);
  const [effort, setEffort] = useState<ReasoningEffort | undefined>(
    session.effort,
  );
  const activeModelsRef = useRef(activeModels);
  activeModelsRef.current = activeModels;
  const effortByModelRef = useRef(effortByModel);
  effortByModelRef.current = effortByModel;
  const activeProviderRef = useRef(activeProvider);
  activeProviderRef.current = activeProvider;
  const providerRef = useRef(provider);
  providerRef.current = provider;
  const modelNameRef = useRef(modelName);
  modelNameRef.current = modelName;
  const effortRef = useRef(effort);
  effortRef.current = effort;
  const handlePickerSelectModelRef = useRef<
    (p: string, m: string, eff?: string) => void
  >(() => {});
  const [modHeld, setModHeld] = useState(false);
  const [suggestIdx, setSuggestIdx] = useState(0);
  const [needModelWarn, setNeedModelWarn] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [activeTrigger, setActiveTrigger] =
    useState<ComposerEditorTrigger | null>(null);
  const [dismissedTokenKey, setDismissedTokenKey] = useState<string | null>(
    null,
  );
  const [liveAtSearch, setLiveAtSearch] = useState<{
    readonly query: string;
    readonly files: readonly string[];
  } | null>(null);
  const liveAtSearchSeqRef = useRef(0);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<MarkdownComposerHandle | null>(null);
  const contentDomRef = useRef<HTMLElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const nodeIdSeqRef = useRef(0);
  const currentSessionIdRef = useRef<string>(session.id);
  currentSessionIdRef.current = session.id;
  const modelSelectSeqRef = useRef(0);
  const committedModelRef = useRef<{
    provider: string | undefined;
    model: string | undefined;
    effort: ReasoningEffort | undefined;
  }>({
    provider: session.provider ?? activeProvider,
    model: session.model,
    effort: session.effort,
  });
  const docRef = useRef<ComposerDocument>(doc);
  docRef.current = doc;
  const attachmentsRef = useRef<ComposerAttachment[]>(attachments);
  attachmentsRef.current = attachments;
  const draftTargetRef = useRef<{ hostId: string; draftKey: string }>({
    hostId: draftHostId,
    draftKey,
  });
  draftTargetRef.current = { hostId: draftHostId, draftKey };
  const isComposingRef = useRef(false);
  const userEditedTargetRef = useRef(false);
  const prevSessionSyncRef = useRef<{
    hostId: string;
    draftKey: string;
    draftPrefill: string | undefined;
  } | null>(null);
  const pulseTimerRef = useRef<number | undefined>(undefined);
  const rolePulseTimerRef = useRef<number | undefined>(undefined);
  const autoCollapseTimerRef = useRef<number | undefined>(undefined);
  const availableRoles = useMemo<readonly MetisRoleSpec[]>(
    () => (roles && roles.length > 0 ? roles : [FALLBACK_DEFAULT_ROLE]),
    [roles],
  );
  const availableRolesRef = useRef<readonly MetisRoleSpec[]>(availableRoles);
  availableRolesRef.current = availableRoles;
  const cycleGuardRef = useRef({
    disabled,
    hasSuggestions: false,
    isDraft: Boolean(session.isDraft),
    rolesCount: availableRoles.length,
  });

  useRegisterOverlay(
    openPop === "grants" || openPop === "attach" || openPop === "preview",
  );

  const createInlineNodeId = useCallback((prefix: string): string => {
    nodeIdSeqRef.current += 1;
    const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "") || "node";
    const rand = Math.random().toString(36).slice(2, 6);
    return `${safePrefix}-${Date.now().toString(36)}-${nodeIdSeqRef.current}-${rand}`;
  }, []);

  const focusEditor = useCallback(() => {
    if (editorRef.current) {
      editorRef.current.focus();
    } else {
      contentDomRef.current?.focus();
    }
  }, []);

  const handleContentDOMChange = useCallback(
    (el: HTMLElement | null) => {
      contentDomRef.current = el;
      if (externalTaRef) {
        (externalTaRef as MutableRefObject<HTMLElement | null>).current = el;
      }
    },
    [externalTaRef],
  );

  const clearAutoCollapseBar = useCallback(() => {
    if (autoCollapseTimerRef.current !== undefined) {
      window.clearTimeout(autoCollapseTimerRef.current);
      autoCollapseTimerRef.current = undefined;
    }
    setRecentAutoCollapse(null);
  }, []);

  const triggerChipPulse = useCallback((id: string) => {
    setPulsingChipId(id);
    if (pulseTimerRef.current !== undefined)
      window.clearTimeout(pulseTimerRef.current);
    pulseTimerRef.current = window.setTimeout(
      () => setPulsingChipId(null),
      900,
    );
  }, []);

  const selectDraftRole = useCallback((roleId: string) => {
    const canonical = resolveCanonicalRoleId(roleId);
    const list = availableRolesRef.current;
    const matched = list.find((r) => r.id === canonical) ?? list.find((r) => r.id === roleId);
    const resolvedId = matched?.id ?? canonical;
    draftRoleIdRef.current = resolvedId;
    setDraftRoleId(resolvedId);
    if (onSelectRoleRef.current) {
      onSelectRoleRef.current(resolvedId);
      return;
    }

    const syncTarget = resolveRolePresetSyncTarget({
      role: matched,
      models: activeModelsRef.current,
      activeProvider: providerRef.current ?? activeProviderRef.current,
      activeModel: modelNameRef.current,
      effortByModel: effortByModelRef.current,
    });
    if (
      syncTarget &&
      (syncTarget.provider !== providerRef.current ||
        syncTarget.model !== modelNameRef.current ||
        syncTarget.effort !== effortRef.current)
    ) {
      handlePickerSelectModelRef.current(
        syncTarget.provider,
        syncTarget.model,
        syncTarget.effort,
      );
    }
  }, []);

  const cycleDraftRole = useCallback(() => {
    if (cycleGuardRef.current.disabled || !cycleGuardRef.current.isDraft) return;
    const list = availableRolesRef.current;
    if (list.length <= 1) return;
    const curIdx = list.findIndex((r) => r.id === draftRoleIdRef.current);
    const nextRole = list[(curIdx + 1) % list.length]!;
    selectDraftRole(nextRole.id);
    setRolePulse(true);
    if (rolePulseTimerRef.current !== undefined) {
      window.clearTimeout(rolePulseTimerRef.current);
    }
    rolePulseTimerRef.current = window.setTimeout(() => {
      setRolePulse(false);
      rolePulseTimerRef.current = undefined;
    }, 240);
  }, [selectDraftRole]);

  const persistComposer = useCallback(
    (
      nextDoc: ComposerDocument,
      nextAttachments: readonly ComposerAttachment[],
      opts?: { readonly immediate?: boolean; readonly isComposing?: boolean },
    ) => {
      userEditedTargetRef.current = true;
      const target = draftTargetRef.current;
      const pruned = pruneOrphanInlineNodes(nextDoc);
      composerDrafts.setComposerPart(
        target.hostId,
        target.draftKey,
        {
          text: pruned.rawBuffer,
          inlineNodes: pruned.inlineNodes,
          attachments: nextAttachments,
        },
        opts,
      );
    },
    [],
  );

  useEffect(
    () => () => {
      modelSelectSeqRef.current += 1;
      if (pulseTimerRef.current !== undefined)
        window.clearTimeout(pulseTimerRef.current);
      if (rolePulseTimerRef.current !== undefined)
        window.clearTimeout(rolePulseTimerRef.current);
      if (autoCollapseTimerRef.current !== undefined)
        window.clearTimeout(autoCollapseTimerRef.current);
      const target = draftTargetRef.current;
      if (
        userEditedTargetRef.current ||
        composerDrafts.hasDirty(target.hostId, target.draftKey)
      ) {
        const pruned = pruneOrphanInlineNodes(docRef.current);
        composerDrafts.setComposerPart(
          target.hostId,
          target.draftKey,
          {
            text: pruned.rawBuffer,
            inlineNodes: pruned.inlineNodes,
            attachments: attachmentsRef.current,
          },
          { immediate: true },
        );
        void composerDrafts.flush(target.hostId, target.draftKey);
      }
    },
    [],
  );

  useEffect(() => {
    const prev = prevSessionSyncRef.current;
    const isFirstMount = prev === null;
    const targetChanged =
      !isFirstMount &&
      (prev.hostId !== draftHostId || prev.draftKey !== draftKey);
    const prefillChangedOnSameTarget =
      !isFirstMount &&
      !targetChanged &&
      session.draftPrefill !== prev.draftPrefill;

    prevSessionSyncRef.current = {
      hostId: draftHostId,
      draftKey,
      draftPrefill: session.draftPrefill,
    };

    if (prefillChangedOnSameTarget) {
      if (session.draftPrefill) {
        const curDoc = docRef.current;
        if (!curDoc.rawBuffer && Object.keys(curDoc.inlineNodes).length === 0) {
          const nextDoc: ComposerDocument = {
            rawBuffer: session.draftPrefill,
            inlineNodes: {},
          };
          userEditedTargetRef.current = true;
          docRef.current = nextDoc;
          setDoc(nextDoc);
          editorRef.current?.setDocument(nextDoc);
          composerDrafts.setComposerPart(
            draftHostId,
            draftKey,
            {
              text: nextDoc.rawBuffer,
              inlineNodes: nextDoc.inlineNodes,
              attachments: attachmentsRef.current,
            },
            { immediate: true },
          );
        }
        window.setTimeout(() => focusEditor(), 0);
      }
      return;
    }

    if (targetChanged) {
      isComposingRef.current = false;
      if (
        userEditedTargetRef.current ||
        composerDrafts.hasDirty(prev.hostId, prev.draftKey)
      ) {
        const prunedPrev = pruneOrphanInlineNodes(docRef.current);
        composerDrafts.setComposerPart(
          prev.hostId,
          prev.draftKey,
          {
            text: prunedPrev.rawBuffer,
            inlineNodes: prunedPrev.inlineNodes,
            attachments: attachmentsRef.current,
          },
          { immediate: true },
        );
        void composerDrafts.flush(prev.hostId, prev.draftKey);
      }

      userEditedTargetRef.current = false;
      modelSelectSeqRef.current += 1;
      const nextRoleId = resolveInitialRoleId(session.roleId, availableRolesRef.current);
      const nextProvider = session.provider ?? activeProvider;
      draftRoleIdRef.current = nextRoleId;
      setDraftRoleId(nextRoleId);
      committedModelRef.current = {
        provider: nextProvider,
        model: session.model,
        effort: session.effort,
      };
      setProvider(nextProvider);
      setModelName(session.model);
      setEffort(session.effort);
      setNeedModelWarn(false);
      setSendError(null);
      setAttachmentError(null);
      setIsDragOver(false);
      dragDepthRef.current = 0;
      setLightboxImage(null);
      setPreviewChipId(null);
      setInspectedNodeId(null);
      clearAutoCollapseBar();
      setPulsingChipId(null);
      setRolePulse(false);
      setRevokingGrantId(null);
      setRevokingAllGrants(false);
      setActiveTrigger(null);
      setDismissedTokenKey(null);
      setRemoteDirInputOpen(false);
      setRemoteDirDraft("");

      const cached = composerDrafts.getSync(draftHostId, draftKey);
      if (
        cached &&
        (cached.text.length > 0 ||
          cached.attachments.length > 0 ||
          (cached.inlineNodes && Object.keys(cached.inlineNodes).length > 0))
      ) {
        const hydrated = hydrateComposerDocumentFromDraft(cached);
        docRef.current = hydrated.doc;
        attachmentsRef.current = hydrated.trayAttachments;
        setDoc(hydrated.doc);
        setAttachments(hydrated.trayAttachments);
        editorRef.current?.setDocument(hydrated.doc);
      } else {
        const fallbackDoc: ComposerDocument = {
          rawBuffer: session.draftPrefill ?? "",
          inlineNodes: {},
        };
        docRef.current = fallbackDoc;
        attachmentsRef.current = [];
        setDoc(fallbackDoc);
        setAttachments([]);
        editorRef.current?.setDocument(fallbackDoc);
        if (fallbackDoc.rawBuffer)
          window.setTimeout(() => focusEditor(), 0);
      }
    } else if (isFirstMount) {
      if (
        session.draftPrefill &&
        !draftOverride &&
        !composerDrafts.getSync(draftHostId, draftKey)
      ) {
        window.setTimeout(() => focusEditor(), 0);
      }
    }

    if (
      (isFirstMount && draftOverride) ||
      composerDrafts.hasLoaded(draftHostId, draftKey)
    ) {
      return;
    }

    let alive = true;
    void composerDrafts.load(draftHostId, draftKey).then((loaded) => {
      if (!alive || userEditedTargetRef.current) return;
      if (
        draftTargetRef.current.hostId !== draftHostId ||
        draftTargetRef.current.draftKey !== draftKey
      ) {
        return;
      }
      if (
        loaded &&
        (loaded.text.length > 0 ||
          loaded.attachments.length > 0 ||
          (loaded.inlineNodes && Object.keys(loaded.inlineNodes).length > 0))
      ) {
        const hydrated = hydrateComposerDocumentFromDraft(loaded);
        docRef.current = hydrated.doc;
        attachmentsRef.current = hydrated.trayAttachments;
        setDoc(hydrated.doc);
        setAttachments(hydrated.trayAttachments);
        editorRef.current?.setDocument(hydrated.doc);
      }
    });
    return () => {
      alive = false;
    };
  }, [draftHostId, draftKey, session.draftPrefill, focusEditor, clearAutoCollapseBar]);
  useEffect(() => {
    const nextProvider = session.provider ?? activeProvider;
    committedModelRef.current = {
      provider: nextProvider,
      model: session.model,
      effort: session.effort,
    };
    setProvider(nextProvider);
    setModelName(session.model);
    setEffort(session.effort);
  }, [session.id, session.provider, session.model, session.effort, activeProvider]);
  useEffect(() => {
    const nextRoleId = resolveInitialRoleId(session.roleId, availableRolesRef.current);
    draftRoleIdRef.current = nextRoleId;
    setDraftRoleId(nextRoleId);
  }, [session.roleId]);
  useEffect(() => {
    if (!draftOverride) return;
    const hydrated = hydrateComposerDocumentFromDraft({
      text: draftOverride.text,
      inlineNodes: draftOverride.inlineNodes,
      attachments: draftOverride.attachments ?? attachmentsRef.current,
    });
    docRef.current = hydrated.doc;
    attachmentsRef.current = hydrated.trayAttachments;
    setDoc(hydrated.doc);
    setAttachments(hydrated.trayAttachments);
    editorRef.current?.setDocument(hydrated.doc);
    persistComposer(hydrated.doc, hydrated.trayAttachments);
    onDraftConsumed?.();
    window.setTimeout(() => focusEditor(), 0);
  }, [draftOverride?.nonce, persistComposer, focusEditor]);
  useEffect(() => {
    if (!incomingAttachment) return;
    if (isInlineEmbeddableAttachment(incomingAttachment.item)) {
      const node = composerAttachmentToInlineNode(
        incomingAttachment.item,
        createInlineNodeId(incomingAttachment.item.kind),
      );
      if (node) {
        const dupId = findEquivalentInlineNodeId(docRef.current, node);
        if (!dupId) {
          if (editorRef.current) {
            editorRef.current.insertInlineNode(node);
          } else {
            const inserted = insertInlineNodeInDocument(docRef.current, node);
            docRef.current = inserted.doc;
            setDoc(inserted.doc);
            persistComposer(inserted.doc, attachmentsRef.current);
          }
        }
      }
    } else {
      const existing = findMatchingAttachment(
        attachmentsRef.current,
        incomingAttachment.item,
      );
      if (existing) {
        triggerChipPulse(existing.id);
      } else {
        const nextAttachments = [
          ...attachmentsRef.current,
          incomingAttachment.item,
        ];
        attachmentsRef.current = nextAttachments;
        setAttachments(nextAttachments);
        persistComposer(docRef.current, nextAttachments);
      }
    }
    onIncomingAttachmentConsumed?.();
    window.setTimeout(() => focusEditor(), 0);
  }, [
    incomingAttachment?.nonce,
    triggerChipPulse,
    persistComposer,
    createInlineNodeId,
    focusEditor,
  ]);

  useEffect(() => {
    const kd = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Meta" || e.key === "Control") setModHeld(true);
    };
    const ku = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Meta" || e.key === "Control") setModHeld(false);
    };
    const resetDrag = () => {
      dragDepthRef.current = 0;
      setIsDragOver(false);
    };
    const bl = () => {
      setModHeld(false);
      resetDrag();
    };
    const md = (e: MouseEvent) => {
      if (cardRef.current && !cardRef.current.contains(e.target as Node)) {
        setOpenPop(null);
        setPreviewChipId(null);
        setInspectedNodeId(null);
        setRemoteDirInputOpen(false);
      }
    };
    window.addEventListener("keydown", kd);
    window.addEventListener("keyup", ku);
    window.addEventListener("blur", bl);
    window.addEventListener("mousedown", md);
    window.addEventListener("dragend", resetDrag);
    window.addEventListener("drop", resetDrag);
    return () => {
      window.removeEventListener("keydown", kd);
      window.removeEventListener("keyup", ku);
      window.removeEventListener("blur", bl);
      window.removeEventListener("mousedown", md);
      window.removeEventListener("dragend", resetDrag);
      window.removeEventListener("drop", resetDrag);
    };
  }, []);

  useEffect(() => {
    const childOwnsEscape = openPop === "profile" || openPop === "options";
    const hasOwnPopover =
      (openPop !== null && !childOwnsEscape) ||
      Boolean(previewChipId) ||
      Boolean(inspectedNodeId);
    if (!hasOwnPopover) return;
    const onEscapePopover = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      if (
        Boolean(document.querySelector(".modal-backdrop")) ||
        (e.target instanceof Element &&
          e.target.closest('[role="dialog"][aria-modal="true"]'))
      )
        return;
      e.preventDefault();
      e.stopPropagation();
      setOpenPop(null);
      setPreviewChipId(null);
      setInspectedNodeId(null);
      setRemoteDirInputOpen(false);
      focusEditor();
    };
    window.addEventListener("keydown", onEscapePopover, true);
    return () => window.removeEventListener("keydown", onEscapePopover, true);
  }, [openPop, previewChipId, inspectedNodeId, focusEditor]);

  const isSubagent = session.origin === "subagent";
  const isContinuableSubagent =
    isSubagent && session.subagentMode === "continuable";
  const isAcpSession =
    isAcpSessionId(session.id) || isAcpProvider(provider ?? session.provider);
  const canUploadNonImageFile = !(isSubagent && !isAcpSession);
  const showAttachDirAction =
    canAttachDirectories ??
    canAttachAdditionalDirectories(session, session.capabilities, hostOnline);
  const draftAdditionalDirs = session.isDraft
    ? (session.draftAdditionalDirectories ?? [])
    : [];
  const configuredModelsCount = useMemo(
    () => activeModels.filter((m) => m.configured).length,
    [activeModels],
  );
  const modelsReady = modelsLoaded !== false;
  const hostReadyForModels = hostOnline !== false;
  const noModelConfigured =
    !isSubagent &&
    modelsReady &&
    hostReadyForModels &&
    (isLiveMode || activeModels.length === 0) &&
    configuredModelsCount === 0;
  useEffect(() => {
    if (!noModelConfigured) setNeedModelWarn(false);
  }, [noModelConfigured]);

  const serialized = useMemo(() => serializeComposerDocument(doc), [doc]);
  const activeTokenKey = activeTrigger
    ? `${activeTrigger.from}:${activeTrigger.token}`
    : null;
  useEffect(() => {
    if (dismissedTokenKey && dismissedTokenKey !== activeTokenKey) {
      setDismissedTokenKey(null);
    }
  }, [activeTokenKey, dismissedTokenKey]);
  const activeAtQuery =
    activeTrigger?.kind === "file" ? activeTrigger.query.trim() : "";

  useEffect(() => {
    liveAtSearchSeqRef.current += 1;
    setLiveAtSearch(null);
  }, [onSearchWorkspaceFiles]);

  useEffect(() => {
    if (!onSearchWorkspaceFiles || !activeAtQuery) {
      setLiveAtSearch(null);
      return;
    }
    const reqSeq = ++liveAtSearchSeqRef.current;
    let alive = true;
    const timer = window.setTimeout(() => {
      void onSearchWorkspaceFiles(activeAtQuery)
        .then((files) => {
          if (!alive || liveAtSearchSeqRef.current !== reqSeq) return;
          setLiveAtSearch({ query: activeAtQuery, files });
        })
        .catch(() => {
          // Keep cached workspace files intact on transient search failure
        });
    }, 120);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [onSearchWorkspaceFiles, activeAtQuery]);

  const suggestions = useMemo(() => {
    if (
      !activeTrigger ||
      (dismissedTokenKey && dismissedTokenKey === activeTokenKey)
    )
      return [];
    if (activeTrigger.kind === "slash") {
      if (isSubagent) return [];
      const activeRoleId = session.roleId;
      const matchedRole = activeRoleId
        ? availableRoles.find((r) => r.id === activeRoleId)
        : undefined;
      const activeRoleArchetype = matchedRole?.dispatch?.archetype;
      return filterSlashCommands(
        availableCommands,
        activeTrigger.query,
        activeRoleId
          ? { roleId: activeRoleId, roleArchetype: activeRoleArchetype }
          : undefined,
      ).map((cmd) => ({
        id: `/${cmd.name}`,
        label: `/${cmd.name}`,
        detail: cmd.description,
        inputHint: cmd.inputHint,
        source: cmd.source,
        sourceLabel: formatSlashCommandSourceLabel(cmd.source, cmd.skillScope),
        kind: "cmd" as const,
      }));
    }
    const candidateFiles =
      liveAtSearch && liveAtSearch.query === activeAtQuery
        ? [...workspaceFiles, ...liveAtSearch.files]
        : workspaceFiles;
    return rankWorkspaceFileSuggestions(
      candidateFiles,
      activeTrigger.query,
      MAX_AT_FILE_SUGGESTIONS,
    ).map((f) => {
      const norm = f.replace(/\\/g, "/");
      const slashIdx = norm.lastIndexOf("/");
      const base = slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm;
      const dirPart = slashIdx >= 0 ? norm.slice(0, slashIdx) : "";
      return {
        id: f,
        label: `@${base}`,
        detail: dirPart || "工作区根目录",
        inputHint: undefined,
        source: undefined,
        sourceLabel: undefined,
        kind: "file" as const,
      };
    });
  }, [
    availableCommands,
    availableRoles,
    session.roleId,
    activeTrigger,
    activeTokenKey,
    activeAtQuery,
    dismissedTokenKey,
    isSubagent,
    workspaceFiles,
    liveAtSearch,
  ]);
  cycleGuardRef.current = {
    disabled: disabled || isSubagent,
    hasSuggestions: suggestions.length > 0,
    isDraft: Boolean(session.isDraft),
    rolesCount: availableRoles.length,
  };

  useEffect(() => {
    return kb.registerCommands([
      {
        id: "composer.cycle-role",
        title: "切换草稿角色",
        category: "输入",
        description: "在新建会话草稿中切换智能体角色",
        keywords: ["role", "角色", "切换"],
        defaultBindings: ["shift+tab"],
        regions: ["composer"],
        inputSafe: true,
        allowRepeat: false,
        when: (ctx) => {
          if (
            ctx.hasOverlay ||
            ctx.region !== "composer" ||
            !cycleGuardRef.current.isDraft ||
            cycleGuardRef.current.rolesCount <= 1 ||
            cycleGuardRef.current.disabled ||
            cycleGuardRef.current.hasSuggestions
          ) {
            return false;
          }
          if (typeof document !== "undefined") {
            const activeEl = document.activeElement;
            if (
              activeEl &&
              activeEl !== document.body &&
              cardRef.current &&
              !cardRef.current.contains(activeEl)
            ) {
              return false;
            }
          }
          return true;
        },
        run: () => {
          cycleDraftRole();
        },
      },
    ]);
  }, [kb.registerCommands, cycleDraftRole]);

  const draftBranchError = useMemo(
    () =>
      session.isDraft &&
      gitStatus?.isGitRepo &&
      session.draftGit?.mode === "worktree" &&
      session.draftGit.branchName
        ? validateWorktreeBranchName(session.draftGit.branchName)
        : null,
    [
      session.isDraft,
      gitStatus?.isGitRepo,
      session.draftGit?.mode,
      session.draftGit?.branchName,
    ],
  );
  const effectiveDiffCommentsCount = diffComments
    ? diffComments.length
    : diffCommentsCount;
  const isRunning = session.status === "running";
  const hasTraySubmittableAttachment =
    effectiveDiffCommentsCount > 0 ||
    attachments.some(
      (a) => a.kind === "diff_comments" || a.kind === "uploaded_file",
    );
  const hasContent = !serialized.isEmpty || hasTraySubmittableAttachment;
  const orderedPreviewBlocks = useMemo<readonly ComposerPreviewBlock[]>(() => {
    const blocks: ComposerPreviewBlock[] = [...serialized.previewBlocks];
    for (const att of attachments) {
      if (att.kind === "uploaded_file") {
        blocks.push({
          index: blocks.length,
          kind: "file_ref",
          kindLabel: "上传文件",
          title: att.fileName ?? att.label,
          preview: formatByteSize(att.bytes) || att.mediaType || "文件附件",
        });
      } else if (att.kind === "diff_comments") {
        blocks.push({
          index: blocks.length,
          kind: "diff_snippet",
          kindLabel: "Diff 批注",
          title: att.label,
          preview: att.detail ?? `共 ${att.count ?? att.comments?.length ?? 0} 条批注`,
        });
      }
    }
    if (effectiveDiffCommentsCount > 0) {
      blocks.push({
        index: blocks.length,
        kind: "diff_snippet",
        kindLabel: "Diff 批注",
        title: `Diff 批注 (${effectiveDiffCommentsCount})`,
        preview: `随消息附带 ${effectiveDiffCommentsCount} 条行内审阅批注`,
      });
    }
    return blocks;
  }, [serialized.previewBlocks, attachments, effectiveDiffCommentsCount]);
  const inspectedNode = inspectedNodeId
    ? (doc.inlineNodes[inspectedNodeId] ?? null)
    : null;
  const effectiveRoleId = session.isDraft
    ? draftRoleId
    : resolveInitialRoleId(session.roleId, availableRoles);
  const matchedRole = availableRoles.find((r) => r.id === effectiveRoleId);
  const roleDisplayName = session.isDraft
    ? (matchedRole?.name ?? session.roleName ?? effectiveRoleId)
    : (session.roleName ??
      matchedRole?.name ??
      session.roleId ??
      FALLBACK_DEFAULT_ROLE.name);
  const activeSessionGrants = session.sessionGrants ?? [];
  useEffect(() => {
    if (openPop === "grants" && activeSessionGrants.length === 0) {
      setOpenPop(null);
    }
  }, [openPop, activeSessionGrants.length]);
  const handleRevokeAllGrants = () => {
    if (!onRevokeSessionGrant || revokingAllGrants) return;
    const ids = activeSessionGrants.map((g) => g.id);
    if (ids.length === 0) return;
    const targetSessionId = session.id;
    setRevokingAllGrants(true);
    void (async () => {
      try {
        for (const grantId of ids) {
          await onRevokeSessionGrant(grantId);
        }
      } finally {
        if (currentSessionIdRef.current === targetSessionId) {
          setRevokingAllGrants(false);
        }
      }
    })();
  };
  const runtimeCapabilities = useMemo(
    () =>
      resolveSessionRuntimeCapabilities(
        provider || activeProvider
          ? {
              ...session,
              provider: session.provider ?? provider ?? activeProvider,
            }
          : session,
      ),
    [activeProvider, provider, session],
  );
  const canQueue = runtimeCapabilities.canQueue;
  const canSteer = runtimeCapabilities.canSteer;
  const canSubmitWhileRunning = canQueue || canSteer;
  const activeMode: "send" | "queue" | "steer" = isRunning
    ? canSteer && modHeld
      ? "steer"
      : canQueue
        ? "queue"
        : canSteer
          ? "steer"
          : "send"
    : "send";
  const mod = isMacPlatform() ? "⌘" : "Ctrl+";

  const removeAttachment = (id: string) => {
    const nextAttachments = attachmentsRef.current.filter((x) => x.id !== id);
    attachmentsRef.current = nextAttachments;
    setAttachments(nextAttachments);
    persistComposer(docRef.current, nextAttachments);
    setPreviewChipId((cur) => (cur === id ? null : cur));
    setAttachmentError(null);
  };
  const handleIncomingFiles = useCallback(
    async (files: readonly File[], insertAtOffset?: number) => {
      if (files.length === 0 || disabled || session.archived) return;
      const targetSessionId = session.id;
      const existingForLimits = [
        ...inlineImagesToLimitAttachments(docRef.current),
        ...attachmentsRef.current,
      ];
      const result = await prepareMediaAttachmentsFromFiles(files, {
        existingAttachments: existingForLimits,
        imageLimits: session.imageLimits,
        allowNonImageFiles: canUploadNonImageFile,
        disallowNonImageReason:
          "子代理暂不支持直接上传非图片文件，请改用图片或工作区文件引用",
      });
      if (currentSessionIdRef.current !== targetSessionId) return;
      if (result.added.length > 0) {
        const localPathsByName = new Map<string, string[]>();
        for (const f of files) {
          const rawLocalPath = (f as File & { path?: unknown }).path;
          if (typeof rawLocalPath === "string" && rawLocalPath.trim()) {
            const list = localPathsByName.get(f.name) ?? [];
            list.push(rawLocalPath.trim());
            localPathsByName.set(f.name, list);
          }
        }

        const trayToAdd: ComposerAttachment[] = [];
        const inlineImagesToAdd: ComposerInlineNode[] = [];

        for (const att of result.added) {
          if (att.kind === "image") {
            const node = composerAttachmentToInlineNode(
              att,
              createInlineNodeId("img"),
            );
            if (node) inlineImagesToAdd.push(node);
          } else {
            const nameKey = att.fileName ?? att.label;
            const candidates = localPathsByName.get(nameKey);
            const localPath = candidates?.shift();
            trayToAdd.push(localPath ? { ...att, filePath: localPath } : att);
          }
        }

        if (inlineImagesToAdd.length > 0) {
          if (editorRef.current) {
            for (let idx = 0; idx < inlineImagesToAdd.length; idx += 1) {
              const node = inlineImagesToAdd[idx]!;
              const range =
                idx === 0 && insertAtOffset !== undefined
                  ? { from: insertAtOffset, to: insertAtOffset }
                  : undefined;
              editorRef.current.insertInlineNode(node, range);
            }
          } else {
            let nextDoc = docRef.current;
            for (let idx = 0; idx < inlineImagesToAdd.length; idx += 1) {
              const node = inlineImagesToAdd[idx]!;
              const range =
                idx === 0 && insertAtOffset !== undefined
                  ? { from: insertAtOffset, to: insertAtOffset }
                  : undefined;
              nextDoc = insertInlineNodeInDocument(nextDoc, node, range).doc;
            }
            docRef.current = nextDoc;
            setDoc(nextDoc);
            persistComposer(nextDoc, attachmentsRef.current);
          }
        }

        if (trayToAdd.length > 0) {
          const nextAttachments = [...attachmentsRef.current, ...trayToAdd];
          attachmentsRef.current = nextAttachments;
          setAttachments(nextAttachments);
          persistComposer(docRef.current, nextAttachments);
        }

        setSendError(null);
      }
      if (result.errors.length > 0) {
        setAttachmentError(result.errors[0] ?? "附件添加失败");
      } else {
        setAttachmentError(null);
      }
      window.setTimeout(() => focusEditor(), 0);
    },
    [
      disabled,
      session.id,
      session.archived,
      session.imageLimits,
      canUploadNonImageFile,
      persistComposer,
      createInlineNodeId,
      focusEditor,
    ],
  );
  const onFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = "";
    if (picked.length > 0) {
      void handleIncomingFiles(picked);
    }
  };
  const onDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (disabled || session.archived) return;
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  };
  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (disabled || session.archived) return;
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!isDragOver) setIsDragOver(true);
  };
  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (disabled || session.archived) return;
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragOver(false);
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (disabled || session.archived) return;
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragOver(false);
    const dropped = Array.from(e.dataTransfer.files ?? []);
    if (dropped.length > 0) {
      void handleIncomingFiles(dropped);
    }
  };
  const applySuggestion = (item: {
    id: string;
    label: string;
    kind: "cmd" | "file";
  }) => {
    if (!activeTrigger) return;
    const range = { from: activeTrigger.from, to: activeTrigger.to };
    if (item.kind === "file") {
      const node: ComposerInlineNode = {
        id: createInlineNodeId("file"),
        kind: "file_ref",
        path: item.id,
        label: item.id,
      };
      if (editorRef.current) {
        editorRef.current.insertInlineNode(node, range);
        editorRef.current.insertText(" ");
      } else {
        const inserted = insertInlineNodeInDocument(docRef.current, node, range);
        const nextDoc: ComposerDocument = {
          rawBuffer:
            inserted.doc.rawBuffer.slice(0, inserted.tokenEnd) +
            " " +
            inserted.doc.rawBuffer.slice(inserted.tokenEnd),
          inlineNodes: inserted.doc.inlineNodes,
        };
        docRef.current = nextDoc;
        setDoc(nextDoc);
        persistComposer(nextDoc, attachmentsRef.current);
      }
    } else {
      const cmdInsert = `${item.label} `;
      if (editorRef.current) {
        editorRef.current.insertText(cmdInsert, range);
      } else {
        const cur = docRef.current;
        const nextDoc: ComposerDocument = {
          rawBuffer:
            cur.rawBuffer.slice(0, range.from) +
            cmdInsert +
            cur.rawBuffer.slice(range.to),
          inlineNodes: cur.inlineNodes,
        };
        docRef.current = nextDoc;
        setDoc(nextDoc);
        persistComposer(nextDoc, attachmentsRef.current);
      }
    }
    setActiveTrigger(null);
    setDismissedTokenKey(null);
    setSuggestIdx(0);
    focusEditor();
  };
  const submit = (mode: "send" | "queue" | "steer") => {
    let effectiveMode = mode;
    if (isRunning) {
      if (effectiveMode === "steer" && !canSteer) {
        if (canQueue) effectiveMode = "queue";
        else return;
      } else if (effectiveMode === "queue" && !canQueue) {
        if (canSteer) effectiveMode = "steer";
        else return;
      } else if (effectiveMode === "send" && !canSubmitWhileRunning) {
        return;
      }
    }
    const prunedDoc = pruneOrphanInlineNodes(docRef.current);
    const ser = serializeComposerDocument(prunedDoc);
    const diffAttachment: ComposerAttachment[] =
      effectiveDiffCommentsCount > 0
        ? [
            buildDiffCommentsAttachment(
              diffComments,
              effectiveDiffCommentsCount,
              `diff-${Date.now()}`,
            ),
          ]
        : [];
    const trayMerged: ComposerAttachment[] = [...attachmentsRef.current, ...diffAttachment];
    if ((ser.isEmpty && trayMerged.length === 0) || disabled || session.archived)
      return;

    const cleanDisplay = ser.plainDisplayText;
    const rawTrimmed = prunedDoc.rawBuffer.trim();
    const parsedSlash = rawTrimmed.startsWith("/")
      ? parseSlashCommandLine(cleanDisplay)
      : undefined;
    if (
      parsedSlash &&
      !isSubagent &&
      resolvePlatformCommandName(parsedSlash.name) === "artifact"
    ) {
      if (ser.hasStructuredContent || trayMerged.length > 0) {
        setSendError(SLASH_COMMAND_ATTACHMENTS_UNSUPPORTED_ERROR);
        return;
      }
      setSendError(null);
      setAttachmentError(null);
      const emptyDoc = createEmptyComposerDocument();
      docRef.current = emptyDoc;
      setDoc(emptyDoc);
      editorRef.current?.setDocument(emptyDoc, 0);
      setActiveTrigger(null);
      setDismissedTokenKey(null);
      setPreviewChipId(null);
      setInspectedNodeId(null);
      clearAutoCollapseBar();
      void composerDrafts.delete(draftHostId, draftKey);
      if (onExecuteArtifactCommand) {
        void onExecuteArtifactCommand(parsedSlash.args);
      } else {
        const list = session.artifacts ?? [];
        if (list.length === 0) {
          emitInfoToast("当前会话暂无产物文档");
        } else {
          const matched = findArtifactByQuery(list, parsedSlash.args);
          dispatchOpenArtifact({
            sessionId: session.id,
            ...(matched
              ? { artifactId: matched.id, relativePath: matched.relativePath }
              : {}),
          });
        }
      }
      return;
    }
    if (noModelConfigured) {
      setNeedModelWarn(true);
      return;
    }
    if (draftBranchError) return;
    setSendError(null);
    setAttachmentError(null);

    const prevDoc = prunedDoc;
    const prevAttachments = [...attachmentsRef.current];
    const prevComments = diffComments ? [...diffComments] : [];
    const submitSessionId = session.id;
    const submitHostId = draftHostId;
    const submitDraftKey = draftKey;

    let outboundContentParts: MetisPromptContentPart[] | undefined;
    let outboundAttachments: ComposerAttachment[] | undefined;

    if (ser.hasStructuredContent) {
      const parts: MetisPromptContentPart[] = [...ser.contentParts];
      const remainingTray: ComposerAttachment[] = [];
      for (const att of trayMerged) {
        if (att.kind === "uploaded_file") {
          parts.push({
            type: "file",
            name: att.fileName ?? att.label ?? "file",
            mimeType: att.mediaType || "application/octet-stream",
            ...(att.dataBase64 ? { dataBase64: att.dataBase64 } : {}),
            ...(att.bytes !== undefined ? { sizeBytes: att.bytes } : {}),
          });
        } else {
          remainingTray.push(att);
        }
      }
      outboundContentParts = parts;
      outboundAttachments = remainingTray.length > 0 ? remainingTray : undefined;
    } else {
      outboundAttachments = trayMerged.length > 0 ? trayMerged : undefined;
    }

    const result = onSend(cleanDisplay, effectiveMode, {
      mode: effectiveMode,
      ...(outboundAttachments ? { attachments: outboundAttachments } : {}),
      ...(outboundContentParts ? { contentParts: outboundContentParts } : {}),
      ...(session.isDraft ? { roleId: draftRoleIdRef.current } : {}),
      model: modelName,
      effort,
    });

    isComposingRef.current = false;
    userEditedTargetRef.current = false;
    const emptyDoc = createEmptyComposerDocument();
    docRef.current = emptyDoc;
    attachmentsRef.current = [];
    setDoc(emptyDoc);
    editorRef.current?.setDocument(emptyDoc, 0);
    setActiveTrigger(null);
    setDismissedTokenKey(null);
    setAttachments([]);
    setPreviewChipId(null);
    setInspectedNodeId(null);
    setOpenPop(null);
    clearAutoCollapseBar();
    if (effectiveDiffCommentsCount > 0) onClearDiffComments?.();
    void composerDrafts.delete(submitHostId, submitDraftKey);

    if (result && typeof (result as Promise<unknown>).then === "function") {
      const restoreFailedSend = (errMsg?: string) => {
        const existing = composerDrafts.getSync(submitHostId, submitDraftKey);
        if (
          !existing ||
          (!existing.text &&
            existing.attachments.length === 0 &&
            existing.comments.length === 0 &&
            (!existing.inlineNodes ||
              Object.keys(existing.inlineNodes).length === 0))
        ) {
          composerDrafts.setDraft(
            submitHostId,
            submitDraftKey,
            {
              text: prevDoc.rawBuffer,
              inlineNodes: prevDoc.inlineNodes,
              attachments: prevAttachments,
              comments: prevComments,
            },
            { immediate: true },
          );
        }
        if (currentSessionIdRef.current !== submitSessionId) return;
        const curEmpty =
          docRef.current.rawBuffer.length === 0 &&
          Object.keys(docRef.current.inlineNodes).length === 0;
        const nextDoc = curEmpty ? prevDoc : docRef.current;
        const nextAttachments =
          attachmentsRef.current.length > 0
            ? attachmentsRef.current
            : prevAttachments;
        docRef.current = nextDoc;
        attachmentsRef.current = nextAttachments;
        setDoc(nextDoc);
        editorRef.current?.setDocument(nextDoc);
        setAttachments(nextAttachments);
        if (errMsg) setSendError(errMsg);
      };
      void (result as Promise<SendMessageResult | void>)
        .then((res) => {
          if (res && res.ok === false) {
            restoreFailedSend(res.error);
          }
        })
        .catch((err) => {
          restoreFailedSend(
            err instanceof Error ? err.message : "发送消息失败",
          );
        });
    }
  };
  const handleEditorKeyDown = (e: globalThis.KeyboardEvent): boolean => {
    if (e.isComposing || e.keyCode === 229) return false;
    if (suggestions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSuggestIdx((i) => (i + 1) % suggestions.length);
        return true;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSuggestIdx((i) => (i - 1 + suggestions.length) % suggestions.length);
        return true;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (activeTokenKey) setDismissedTokenKey(activeTokenKey);
        return true;
      }
      if (
        (e.key === "Enter" && !e.shiftKey) ||
        (e.key === "Tab" &&
          !e.shiftKey &&
          !e.metaKey &&
          !e.ctrlKey &&
          !e.altKey)
      ) {
        const hit = suggestions[Math.min(suggestIdx, suggestions.length - 1)];
        if (hit) {
          e.preventDefault();
          applySuggestion(hit);
          return true;
        }
      }
    }
    if (e.key === "Escape" && (openPop || previewChipId || inspectedNodeId)) {
      e.preventDefault();
      e.stopPropagation();
      setOpenPop(null);
      setPreviewChipId(null);
      setInspectedNodeId(null);
      return true;
    }
    return false;
  };
  const handleEditorChange = (nextDoc: ComposerDocument) => {
    docRef.current = nextDoc;
    setDoc(nextDoc);
    setDismissedTokenKey(null);
    if (sendError) setSendError(null);
    if (
      inspectedNodeId &&
      (!nextDoc.inlineNodes[inspectedNodeId] ||
        !nextDoc.rawBuffer.includes(createSentinelToken(inspectedNodeId)))
    ) {
      setInspectedNodeId(null);
    }
    if (
      recentAutoCollapse &&
      (!nextDoc.inlineNodes[recentAutoCollapse.nodeId] ||
        !nextDoc.rawBuffer.includes(
          createSentinelToken(recentAutoCollapse.nodeId),
        ))
    ) {
      clearAutoCollapseBar();
    }
    persistComposer(nextDoc, attachmentsRef.current, {
      isComposing: isComposingRef.current,
    });
  };
  const handleEditorSelectionChange = (sel: MarkdownComposerSelectionInfo) => {
    setActiveTrigger(sel.trigger);
  };
  const handleEditorSubmit = (meta: MarkdownComposerSubmitMeta) => {
    if (isRunning) {
      if (meta.modKey && canSteer) {
        submit("steer");
      } else if (canQueue) {
        submit("queue");
      } else if (canSteer) {
        submit("steer");
      }
      return;
    }
    submit("send");
  };
  const handleAutoCollapsedPaste = (
    node: Extract<ComposerInlineNode, { kind: "pasted_text" }>,
  ) => {
    if (autoCollapseTimerRef.current !== undefined) {
      window.clearTimeout(autoCollapseTimerRef.current);
    }
    setRecentAutoCollapse({
      nodeId: node.id,
      lineCount: node.lineCount,
      label: node.label,
    });
    autoCollapseTimerRef.current = window.setTimeout(() => {
      autoCollapseTimerRef.current = undefined;
      setRecentAutoCollapse(null);
    }, PASTE_COLLAPSE_UNDO_TIMEOUT_MS);
  };
  const handleInspectInlineNode = (node: ComposerInlineNode) => {
    setOpenPop(null);
    setPreviewChipId(null);
    if (node.kind === "image") {
      const imgSrc =
        buildSafeImageDataUrl(node.previewUrl, node.mimeType) ??
        buildSafeImageDataUrl(node.dataBase64, node.mimeType);
      if (imgSrc) {
        setLightboxImage({
          src: imgSrc,
          name: node.name,
          width: node.width,
          height: node.height,
          bytes: node.sizeBytes,
          mediaType: node.mimeType,
        });
      }
      return;
    }
    setInspectedNodeId((cur) => (cur === node.id ? null : node.id));
  };
  const togglePop = (pop: "attach" | "profile" | "grants" | "preview") => {
    setOpenPop(openPop === pop ? null : pop);
    setPreviewChipId(null);
    setInspectedNodeId(null);
  };
  const appendTrigger = (sym: string) => {
    const cur = docRef.current;
    if (sym === "/") {
      if (!cur.rawBuffer.trimStart().startsWith("/")) {
        if (editorRef.current) {
          editorRef.current.insertText("/", { from: 0, to: 0 });
        } else {
          const nextDoc: ComposerDocument = {
            rawBuffer: `/${cur.rawBuffer}`,
            inlineNodes: cur.inlineNodes,
          };
          docRef.current = nextDoc;
          setDoc(nextDoc);
          persistComposer(nextDoc, attachmentsRef.current);
        }
      }
      setActiveTrigger(detectEditorTrigger(docRef.current.rawBuffer, 1));
    } else {
      const needsSpace =
        cur.rawBuffer.length > 0 && !/\s$/.test(cur.rawBuffer);
      const inserted = `${needsSpace ? " " : ""}${sym}`;
      if (editorRef.current) {
        const end = cur.rawBuffer.length;
        editorRef.current.insertText(inserted, { from: end, to: end });
      } else {
        const nextDoc: ComposerDocument = {
          rawBuffer: `${cur.rawBuffer}${inserted}`,
          inlineNodes: cur.inlineNodes,
        };
        docRef.current = nextDoc;
        setDoc(nextDoc);
        persistComposer(nextDoc, attachmentsRef.current);
      }
    }
    setDismissedTokenKey(null);
    setOpenPop(null);
    focusEditor();
  };
  const placeholder = disabled
    ? "节点已离线，重连后可继续"
    : noModelConfigured
      ? "请先配置模型后再发送消息…"
      : isRunning
        ? canQueue && canSteer
          ? `继续输入… Enter 排队 · ${mod}Enter Steer`
          : canQueue
            ? "继续输入… Enter 排队（本轮结束后自动发送）"
            : canSteer
              ? "继续输入… Enter Steer"
              : "本轮执行中，请等待完成或点击停止…"
        : isContinuableSubagent
          ? "继续向此子代理发送指令…"
          : (placeholderProp ?? "输入消息，/ 命令，@ 文件…");

  const handlePickerSelectModel = (p: string, m: string, eff?: string) => {
    const seq = (modelSelectSeqRef.current += 1);
    const targetSid = session.id;
    const rollbackToCommitted = () => {
      const committed = committedModelRef.current;
      setProvider(committed.provider);
      setModelName(committed.model);
      setEffort(committed.effort);
    };
    setProvider(p);
    setModelName(m);
    setEffort(eff);
    let res: boolean | void | Promise<boolean | void>;
    try {
      res = onSelectModel?.(p, m, eff);
    } catch {
      if (
        seq === modelSelectSeqRef.current &&
        currentSessionIdRef.current === targetSid
      ) {
        rollbackToCommitted();
      }
      return;
    }
    if (res === false) {
      if (
        seq === modelSelectSeqRef.current &&
        currentSessionIdRef.current === targetSid
      ) {
        rollbackToCommitted();
      }
      return;
    }
    if (res && typeof (res as Promise<unknown>).then === "function") {
      void (res as Promise<boolean | void>)
        .then((ok) => {
          if (
            seq !== modelSelectSeqRef.current ||
            currentSessionIdRef.current !== targetSid
          ) {
            return;
          }
          if (ok === false) {
            rollbackToCommitted();
          } else {
            committedModelRef.current = {
              provider: p,
              model: m,
              effort: eff,
            };
          }
        })
        .catch(() => {
          if (
            seq === modelSelectSeqRef.current &&
            currentSessionIdRef.current === targetSid
          ) {
            rollbackToCommitted();
          }
        });
      return;
    }
    committedModelRef.current = {
      provider: p,
      model: m,
      effort: eff,
    };
  };
  handlePickerSelectModelRef.current = handlePickerSelectModel;

  return (
    <div className="composer-inner">
      {sendError && !hasGlobalError && (
        <div
          className="composer-error-bar"
          role="alert"
          data-testid="composer-send-error-bar"
        >
          <span className="composer-inline">
            <AlertCircle
              size={13}
              style={{ color: "var(--metis-status-danger)", flexShrink: 0 }}
            />
            <span>{sendError}</span>
          </span>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setSendError(null)}
          >
            关闭
          </button>
        </div>
      )}
      {noModelConfigured && (
        <div
          className={`composer-warn-bar ${needModelWarn ? "emphasized" : ""}`}
          role="status"
          data-testid="composer-no-model-banner"
        >
          <span className="composer-inline">
            <AlertCircle
              size={13}
              style={{ color: "var(--metis-status-working)", flexShrink: 0 }}
            />
            <span>请先配置至少一个模型或 API Key</span>
          </span>
          <button
            type="button"
            className="btn-primary composer-warn-btn"
            onClick={() => onOpenModelSettings?.()}
          >
            去配置模型 →
          </button>
        </div>
      )}
      {queuedMessages.length > 0 && (
        <div
          className="composer-queue-bar"
          role="region"
          aria-label="已排队消息"
          data-testid="composer-queue-bar"
        >
          <div className="composer-queue-head">
            <span>
              {queuePaused
                ? queuePausedReason === "recovery_failed"
                  ? `已排队 ${queuedMessages.length} 条（自动续跑失败后已暂停）`
                  : `已排队 ${queuedMessages.length} 条（服务重启后已暂停）`
                : `已排队 ${queuedMessages.length} 条（本轮结束后自动发送）`}
            </span>
            {queuePaused && onResumeQueued && (
              <button
                type="button"
                className="composer-queue-resume"
                data-testid="composer-queue-resume"
                onClick={onResumeQueued}
              >
                继续发送
              </button>
            )}
          </div>
          <div className="composer-queue-list">
            {queuedMessages.map((item) => (
              <div
                key={item.id}
                className="composer-queue-item"
                data-queue-kind={item.queue}
              >
                <span className="composer-queue-text" title={item.text}>
                  {item.text}
                </span>
                {onRemoveQueued && (
                  <button
                    type="button"
                    className="composer-queue-remove"
                    aria-label="移除排队消息"
                    title="移除该排队消息"
                    onClick={() => onRemoveQueued(item.id)}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
      <input
        ref={imageInputRef}
        type="file"
        multiple
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="sr-only-input"
        tabIndex={-1}
        aria-hidden="true"
        data-testid="composer-image-input"
        onChange={onFileInputChange}
      />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="*/*"
        className="sr-only-input"
        tabIndex={-1}
        aria-hidden="true"
        data-testid="composer-file-input"
        onChange={onFileInputChange}
      />
      {attachmentError && (
        <div
          className="composer-att-error"
          role="alert"
          data-testid="composer-attachment-error"
        >
          <span className="composer-inline">
            <AlertCircle
              size={13}
              style={{ color: "var(--metis-status-danger)", flexShrink: 0 }}
            />
            <span>{attachmentError}</span>
          </span>
          <button
            type="button"
            className="composer-att-remove"
            aria-label="关闭附件错误提示"
            onClick={() => setAttachmentError(null)}
          >
            <X size={12} />
          </button>
        </div>
      )}
      <div
        className={`composer-card ${isDragOver ? "is-drag-over" : ""}`}
        ref={cardRef}
        data-focus-region="composer"
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {isDragOver && (
          <div
            className="composer-drop-overlay"
            data-testid="composer-drop-overlay"
            aria-hidden="true"
          >
            <Upload size={16} />
            <span>释放以上传图片或文件</span>
          </div>
        )}
        {(attachments.length > 0 ||
          effectiveDiffCommentsCount > 0 ||
          draftAdditionalDirs.length > 0) && (
          <div className="composer-tray" data-testid="composer-tray">
            {draftAdditionalDirs.map((dirPath) => {
              const baseName = formatDirBasename(dirPath);
              return (
                <span
                  key={`dir:${dirPath}`}
                  className="composer-att-chip composer-dir-chip mono"
                  data-testid="composer-dir-chip"
                  title={`附加参考目录：${dirPath}`}
                >
                  <span className="composer-dir-chip-main">
                    <FolderPlus
                      size={11}
                      className="composer-att-icon"
                      aria-hidden="true"
                    />
                    <span className="composer-att-label">{baseName}</span>
                  </span>
                  {onRemoveAdditionalDirectory && (
                    <button
                      type="button"
                      className="composer-att-remove"
                      aria-label={`移除参考目录 ${baseName}`}
                      title={`移除 ${dirPath}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onRemoveAdditionalDirectory(dirPath);
                      }}
                    >
                      <X size={11} />
                    </button>
                  )}
                </span>
              );
            })}
            {attachments.map((att) => {
              if (att.kind === "uploaded_file") {
                const sizeText = formatByteSize(att.bytes);
                const label = att.fileName ?? att.label;
                const openablePath =
                  att.filePath?.trim() ||
                  resolveUniqueWorkspaceFilePath(label, workspaceFiles);
                const canOpen = Boolean(
                  openablePath && (onOpenFile || onJumpToAttachment),
                );
                const tooltip = sizeText ? `${label} · ${sizeText}` : label;
                return (
                  <span
                    key={att.id}
                    className="composer-att-chip composer-file-chip mono"
                    data-testid="composer-file-chip"
                    title={canOpen ? `打开 ${openablePath}` : tooltip}
                  >
                    {canOpen && openablePath ? (
                      <button
                        type="button"
                        className="composer-file-chip-main clickable"
                        data-testid="composer-file-chip-open"
                        title={`打开 ${openablePath}`}
                        onClick={() => {
                          if (onOpenFile) {
                            onOpenFile({ rawPath: openablePath });
                          } else if (onJumpToAttachment) {
                            onJumpToAttachment({
                              ...att,
                              kind: "file",
                              filePath: openablePath,
                            });
                          }
                        }}
                      >
                        <Paperclip size={11} className="composer-att-icon" />
                        <span className="composer-att-label">{label}</span>
                        {sizeText && (
                          <span className="composer-file-meta">{sizeText}</span>
                        )}
                      </button>
                    ) : (
                      <span className="composer-file-chip-main">
                        <Paperclip size={11} className="composer-att-icon" />
                        <span className="composer-att-label">{label}</span>
                        {sizeText && (
                          <span className="composer-file-meta">{sizeText}</span>
                        )}
                      </span>
                    )}
                    <button
                      type="button"
                      className="composer-att-remove"
                      aria-label={`移除 ${label}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        removeAttachment(att.id);
                      }}
                    >
                      <X size={11} />
                    </button>
                  </span>
                );
              }
              const isOpen = previewChipId === att.id;
              const isDiff =
                att.kind === "diff_snippet" || att.kind === "diff_comments";
              const isCode =
                att.kind === "file_snippet" ||
                att.kind === "diff_snippet" ||
                att.kind === "paste";
              const meta = formatAttachmentMeta(att);
              const bodyText =
                att.content ?? att.detail ?? att.filePath ?? att.label;
              return (
                <div key={att.id} className="composer-att-anchor">
                  <span
                    className={`composer-att-chip mono ${isDiff ? "diff" : ""} ${att.kind === "quote" ? "quote" : ""} ${isOpen ? "open" : ""} ${pulsingChipId === att.id ? "pulse" : ""}`}
                  >
                    <button
                      type="button"
                      className="composer-att-trigger"
                      aria-expanded={isOpen}
                      title={att.detail ?? att.label}
                      onClick={() => {
                        setOpenPop(null);
                        setPreviewChipId((cur) =>
                          cur === att.id ? null : att.id,
                        );
                      }}
                    >
                      <AttachmentKindIcon kind={att.kind} size={11} />
                      <span className="composer-att-label">{att.label}</span>
                    </button>
                    <button
                      type="button"
                      className="composer-att-remove"
                      aria-label={`移除 ${att.label}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        removeAttachment(att.id);
                      }}
                    >
                      <X size={11} />
                    </button>
                  </span>
                  {isOpen && (
                    <div
                      className="composer-att-popover"
                      role="dialog"
                      aria-label={att.label}
                      data-testid="composer-att-popover"
                    >
                      <div className="composer-att-pop-head">
                        <span className="composer-att-pop-title">
                          <AttachmentKindIcon kind={att.kind} size={12} />
                          <span className="composer-att-pop-title-text mono">
                            {att.label}
                          </span>
                          {meta && (
                            <span className="composer-att-pop-meta mono">
                              {meta}
                            </span>
                          )}
                        </span>
                        <span className="composer-att-pop-actions">
                          {onJumpToAttachment && canJumpAttachment(att) && (
                            <button
                              type="button"
                              className="composer-att-pop-jump"
                              data-testid="composer-att-jump"
                              onClick={() => {
                                onJumpToAttachment(att);
                                setPreviewChipId(null);
                              }}
                            >
                              <CornerUpRight size={11} />
                              <span>跳转</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="composer-att-pop-remove"
                            onClick={() => removeAttachment(att.id)}
                          >
                            移除
                          </button>
                        </span>
                      </div>
                      {att.kind === "diff_snippet" &&
                        (att.focusText || att.hunkHeader) && (
                          <div className="composer-att-pop-sub mono">
                            {att.focusText && (
                              <span
                                className="composer-att-pop-focus"
                                title={att.focusText}
                              >
                                焦点: {att.focusText}
                              </span>
                            )}
                            {att.hunkHeader && (
                              <span
                                className="composer-att-pop-hunk"
                                title={att.hunkHeader}
                              >
                                {att.hunkHeader}
                              </span>
                            )}
                          </div>
                        )}
                      <div className="composer-att-pop-body">
                        {att.kind === "diff_comments" &&
                        att.comments &&
                        att.comments.length > 0 ? (
                          <div className="composer-att-pop-comments">
                            {att.comments.map((c, idx) => (
                              <div
                                key={c.id || `${c.filePath}:${c.line}:${idx}`}
                                className={`composer-att-pop-comment ${onJumpToAttachment ? "clickable" : ""}`}
                              >
                                {onJumpToAttachment ? (
                                  <button
                                    type="button"
                                    className="composer-att-pop-comment-main"
                                    onClick={() => {
                                      onJumpToAttachment(att, c);
                                      setPreviewChipId(null);
                                    }}
                                    title={`跳转到 ${formatCommentRange(c)}`}
                                  >
                                    <span className="composer-att-pop-comment-loc mono">
                                      {formatCommentRange(c)}
                                    </span>
                                    <span className="composer-att-pop-comment-body">
                                      {c.body}
                                    </span>
                                  </button>
                                ) : (
                                  <div className="composer-att-pop-comment-main">
                                    <span className="composer-att-pop-comment-loc mono">
                                      {formatCommentRange(c)}
                                    </span>
                                    <span className="composer-att-pop-comment-body">
                                      {c.body}
                                    </span>
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        ) : isCode ? (
                          <pre className="composer-att-pop-code">
                            {bodyText}
                          </pre>
                        ) : (
                          <div className="composer-att-pop-text">
                            {bodyText}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            {effectiveDiffCommentsCount > 0 && (
              <div className="composer-att-anchor">
                <span
                  className={`composer-att-chip diff mono ${previewChipId === VIRTUAL_DIFF_CHIP_ID ? "open" : ""}`}
                >
                  <button
                    type="button"
                    className="composer-att-trigger"
                    aria-expanded={previewChipId === VIRTUAL_DIFF_CHIP_ID}
                    onClick={() => {
                      setOpenPop(null);
                      setPreviewChipId((cur) =>
                        cur === VIRTUAL_DIFF_CHIP_ID
                          ? null
                          : VIRTUAL_DIFF_CHIP_ID,
                      );
                    }}
                  >
                    <FileDiff size={11} className="composer-att-icon" />
                    <span className="composer-att-label">
                      Diff 批注 ({effectiveDiffCommentsCount})
                    </span>
                  </button>
                  {onClearDiffComments && (
                    <button
                      type="button"
                      className="composer-att-remove"
                      aria-label="清空 Diff 批注"
                      onClick={(e) => {
                        e.stopPropagation();
                        setPreviewChipId((cur) =>
                          cur === VIRTUAL_DIFF_CHIP_ID ? null : cur,
                        );
                        onClearDiffComments();
                      }}
                    >
                      <X size={11} />
                    </button>
                  )}
                </span>
                {previewChipId === VIRTUAL_DIFF_CHIP_ID && (
                  <div
                    className="composer-att-popover"
                    role="dialog"
                    aria-label="Diff 批注预览"
                    data-testid="composer-att-popover"
                  >
                    <div className="composer-att-pop-head">
                      <span className="composer-att-pop-title">
                        <FileDiff size={12} className="composer-att-icon" />
                        <span className="composer-att-pop-title-text">
                          Diff 批注 ({effectiveDiffCommentsCount})
                        </span>
                      </span>
                      {onClearDiffComments && (
                        <button
                          type="button"
                          className="composer-att-pop-remove"
                          onClick={() => {
                            setPreviewChipId(null);
                            onClearDiffComments();
                          }}
                        >
                          移除
                        </button>
                      )}
                    </div>
                    <div className="composer-att-pop-body">
                      {diffComments && diffComments.length > 0 ? (
                        <div className="composer-att-pop-comments">
                          {diffComments.map((c) => (
                            <div
                              key={c.id}
                              className={`composer-att-pop-comment ${onJumpToAttachment ? "clickable" : ""}`}
                            >
                              {onJumpToAttachment ? (
                                <button
                                  type="button"
                                  className="composer-att-pop-comment-main"
                                  onClick={() => {
                                    const virtualAtt =
                                      buildDiffCommentsAttachment(
                                        diffComments,
                                        effectiveDiffCommentsCount,
                                        VIRTUAL_DIFF_CHIP_ID,
                                      );
                                    onJumpToAttachment(
                                      virtualAtt,
                                      toDiffCommentPayload(c),
                                    );
                                    setPreviewChipId(null);
                                  }}
                                  title={`跳转到 ${formatCommentRange(c)}`}
                                >
                                  <span className="composer-att-pop-comment-loc mono">
                                    {formatCommentRange(c)}
                                  </span>
                                  <span className="composer-att-pop-comment-body">
                                    {c.body}
                                  </span>
                                </button>
                              ) : (
                                <div className="composer-att-pop-comment-main">
                                  <span className="composer-att-pop-comment-loc mono">
                                    {formatCommentRange(c)}
                                  </span>
                                  <span className="composer-att-pop-comment-body">
                                    {c.body}
                                  </span>
                                </div>
                              )}
                              {onRemoveDiffComment && (
                                <button
                                  type="button"
                                  className="composer-att-remove composer-att-pop-comment-del"
                                  aria-label={`移除 ${formatCommentRange(c)} 批注`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if (diffComments.length <= 1)
                                      setPreviewChipId(null);
                                    onRemoveDiffComment(c.id);
                                  }}
                                >
                                  <X size={11} />
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="composer-att-pop-text">
                          共 {effectiveDiffCommentsCount} 条 Diff
                          行内批注将在发送时附带。
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
        <div className="composer-editor-anchor">
          {suggestions.length > 0 && (
            <div
              className="popover-menu composer-suggest-menu"
              data-testid="composer-suggest-menu"
            >
              <div className="popover-label">
                {activeTrigger?.kind === "slash" ? "斜杠命令" : "引用工作区文件"}
              </div>
              {suggestions.map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  title={item.kind === "file" ? item.id : undefined}
                  data-file-path={item.kind === "file" ? item.id : undefined}
                  className={`popover-item composer-suggest-item ${idx === Math.min(suggestIdx, suggestions.length - 1) ? "active" : ""}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applySuggestion(item);
                  }}
                >
                  {item.kind === "cmd" ? (
                    <>
                      <span className="composer-suggest-head">
                        <span className="composer-suggest-cmd">
                          <span className="mono composer-suggest-name">
                            {item.label}
                          </span>
                          {item.inputHint && (
                            <span className="mono composer-suggest-hint">
                              {item.inputHint}
                            </span>
                          )}
                        </span>
                        {item.sourceLabel && (
                          <span
                            className={`composer-cmd-badge source-${item.source ?? "engine"}`}
                          >
                            {item.sourceLabel}
                          </span>
                        )}
                      </span>
                      {item.detail && (
                        <span className="composer-suggest-desc">
                          {item.detail}
                        </span>
                      )}
                    </>
                  ) : (
                    <>
                      <span className="mono composer-suggest-name">
                        {item.label}
                      </span>
                      <span className="mono composer-suggest-desc">
                        {item.detail}
                      </span>
                    </>
                  )}
                </button>
              ))}
              {activeTrigger?.kind === "slash" && onOpenSkillsSettings && (
                <div className="composer-suggest-footer">
                  <button
                    type="button"
                    className="popover-item composer-suggest-manage-skills"
                    data-testid="composer-manage-skills-btn"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setDismissedTokenKey(activeTokenKey);
                      onOpenSkillsSettings();
                    }}
                  >
                    <span>管理技能…</span>
                  </button>
                </div>
              )}
            </div>
          )}
          {inspectedNode && inspectedNode.kind !== "image" && (
            <div
              className="composer-inline-popover"
              role="dialog"
              aria-label={inspectedNode.label}
              data-testid="composer-inline-node-popover"
            >
              <div className="composer-att-pop-head">
                <span className="composer-att-pop-title">
                  <InlineNodeKindIcon
                    kind={inspectedNode.kind}
                    hasSnippet={
                      inspectedNode.kind === "file_ref" &&
                      Boolean(inspectedNode.snippet)
                    }
                    size={12}
                  />
                  <span className="composer-att-pop-title-text mono">
                    {inspectedNode.label}
                  </span>
                  {inspectedNode.kind === "pasted_text" && (
                    <span className="composer-att-pop-meta mono">
                      {inspectedNode.lineCount} 行
                    </span>
                  )}
                  {(inspectedNode.kind === "file_ref" ||
                    inspectedNode.kind === "diff_snippet") &&
                    inspectedNode.startLine !== undefined && (
                      <span className="composer-att-pop-meta mono">
                        {formatInlineNodeLineRange(
                          inspectedNode.startLine,
                          inspectedNode.endLine,
                        )}
                      </span>
                    )}
                </span>
                <span className="composer-att-pop-actions">
                  {inspectedNode.kind === "pasted_text" && (
                    <button
                      type="button"
                      className="composer-inline-pop-expand"
                      data-testid="composer-popover-expand-paste"
                      onClick={() => {
                        editorRef.current?.expandPastedNode(inspectedNode.id);
                        setInspectedNodeId(null);
                        clearAutoCollapseBar();
                      }}
                    >
                      展开为正文
                    </button>
                  )}
                  {(inspectedNode.kind === "file_ref" ||
                    inspectedNode.kind === "diff_snippet") &&
                    onOpenFile && (
                      <button
                        type="button"
                        className="composer-att-pop-jump"
                        data-testid="composer-att-jump"
                        onClick={() => {
                          onOpenFile({
                            rawPath: inspectedNode.path,
                            ...(inspectedNode.startLine !== undefined
                              ? { startLine: inspectedNode.startLine }
                              : {}),
                            ...(inspectedNode.endLine !== undefined
                              ? { endLine: inspectedNode.endLine }
                              : {}),
                          });
                          setInspectedNodeId(null);
                        }}
                      >
                        <CornerUpRight size={11} />
                        <span>跳转</span>
                      </button>
                    )}
                  <button
                    type="button"
                    className="composer-att-pop-remove"
                    onClick={() => {
                      editorRef.current?.removeInlineNode(inspectedNode.id);
                      setInspectedNodeId(null);
                    }}
                  >
                    移除
                  </button>
                </span>
              </div>
              <div className="composer-att-pop-body">
                {inspectedNode.kind === "pasted_text" ? (
                  <pre className="composer-att-pop-code">{inspectedNode.text}</pre>
                ) : inspectedNode.kind === "diff_snippet" ? (
                  <pre className="composer-att-pop-code">{inspectedNode.text}</pre>
                ) : inspectedNode.kind === "file_ref" && inspectedNode.snippet ? (
                  <pre className="composer-att-pop-code">{inspectedNode.snippet}</pre>
                ) : inspectedNode.kind === "quote" ? (
                  <div className="composer-att-pop-text">{inspectedNode.text}</div>
                ) : (
                  <div className="composer-att-pop-text mono">
                    {inspectedNode.path}
                  </div>
                )}
              </div>
            </div>
          )}
          <MarkdownComposerEditor
            ref={editorRef}
            value={doc}
            onChange={handleEditorChange}
            onSubmit={handleEditorSubmit}
            onKeyDown={handleEditorKeyDown}
            onSelectionChange={handleEditorSelectionChange}
            onCompositionChange={(composing) => {
              isComposingRef.current = composing;
              if (composing) {
                userEditedTargetRef.current = true;
              } else {
                persistComposer(docRef.current, attachmentsRef.current, {
                  isComposing: false,
                });
              }
            }}
            onPasteFiles={(files, cursorOffset) => {
              void handleIncomingFiles(files, cursorOffset);
            }}
            onAutoCollapsedPaste={handleAutoCollapsedPaste}
            onInspectNode={handleInspectInlineNode}
            onExpandPastedNode={(nodeId) => {
              if (recentAutoCollapse?.nodeId === nodeId) {
                clearAutoCollapseBar();
              }
              if (inspectedNodeId === nodeId) {
                setInspectedNodeId(null);
              }
            }}
            onRemoveNode={(nodeId) => {
              if (recentAutoCollapse?.nodeId === nodeId) {
                clearAutoCollapseBar();
              }
              if (inspectedNodeId === nodeId) {
                setInspectedNodeId(null);
              }
            }}
            onFocus={onFocusComposer}
            onContentDOMChange={handleContentDOMChange}
            createNodeId={createInlineNodeId}
            disabled={disabled}
            spellCheck={false}
            dataTestId="composer-input"
            ariaLabel="消息输入框"
            placeholder={placeholder}
          />
        </div>
        {recentAutoCollapse && (
          <div
            className="composer-paste-collapse-bar"
            role="status"
            data-testid="composer-paste-collapse-bar"
          >
            <span className="composer-paste-collapse-main">
              <span>已折叠为 {recentAutoCollapse.lineCount} 行片段</span>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                className="composer-paste-collapse-btn"
                data-testid="composer-paste-undo-expand"
                onClick={() => {
                  editorRef.current?.expandPastedNode(recentAutoCollapse.nodeId);
                  clearAutoCollapseBar();
                }}
              >
                展开为正文
              </button>
              <span className="composer-paste-collapse-hint">
                ({mod}⇧V 下次直接粘贴)
              </span>
            </span>
            <button
              type="button"
              className="composer-att-remove"
              aria-label="关闭折叠提示"
              onClick={clearAutoCollapseBar}
            >
              <X size={11} />
            </button>
          </div>
        )}
        <div className="composer-toolbar">
          <div className="composer-left">
            <div className="pop-anchor">
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                disabled={disabled}
                onClick={() => togglePop("attach")}
                aria-label="添加上下文或附件"
                title="添加文件、引用或命令"
              >
                <Plus size={14} />
              </button>
              {openPop === "attach" && (
                <div className="popover-menu" data-testid="composer-attach-menu">
                  <button
                    type="button"
                    className="popover-item"
                    data-testid="composer-upload-image-btn"
                    onClick={() => {
                      setOpenPop(null);
                      imageInputRef.current?.click();
                    }}
                  >
                    <span className="composer-inline">
                      <ImageIcon size={13} /> 上传图片
                    </span>
                  </button>
                  <button
                    type="button"
                    className="popover-item"
                    data-testid="composer-upload-file-btn"
                    disabled={!canUploadNonImageFile}
                    title={
                      canUploadNonImageFile
                        ? "上传本地文件"
                        : "子代理暂不支持直接上传非图片文件，请改用图片或工作区文件引用"
                    }
                    onClick={() => {
                      if (!canUploadNonImageFile) return;
                      setOpenPop(null);
                      fileInputRef.current?.click();
                    }}
                  >
                    <span className="composer-inline">
                      <Upload size={13} /> 上传文件
                    </span>
                  </button>
                  <div className="popover-sep" />
                  <button
                    type="button"
                    className="popover-item"
                    onClick={() => appendTrigger("@")}
                  >
                    <span className="composer-inline">
                      <Paperclip size={13} /> 引用工作区文件
                    </span>
                    <span className="kbd mono">@</span>
                  </button>
                  {showAttachDirAction && (
                    <>
                      <button
                        type="button"
                        className="popover-item"
                        data-testid="composer-attach-dir-btn"
                        onClick={() => {
                          if (onPickAdditionalDirectory) {
                            setOpenPop(null);
                            setRemoteDirInputOpen(false);
                            void onPickAdditionalDirectory();
                          } else {
                            setRemoteDirInputOpen((v) => !v);
                          }
                        }}
                      >
                        <span className="composer-inline">
                          <FolderPlus size={13} /> 附加参考目录…
                        </span>
                      </button>
                      {remoteDirInputOpen && (
                        <div
                          className="composer-remote-dir-inline"
                          data-testid="composer-remote-dir-inline"
                        >
                          <input
                            type="text"
                            className="composer-remote-dir-input mono"
                            spellCheck={false}
                            value={remoteDirDraft}
                            autoFocus
                            placeholder="输入绝对路径，按 Enter 附加…"
                            aria-label="附加参考目录绝对路径"
                            onChange={(e) => setRemoteDirDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (
                                e.nativeEvent.isComposing ||
                                e.keyCode === 229
                              ) {
                                return;
                              }
                              if (e.key === "Enter") {
                                e.preventDefault();
                                const trimmed = remoteDirDraft.trim();
                                if (trimmed) {
                                  onAddAdditionalDirectory?.(trimmed);
                                  setRemoteDirDraft("");
                                  setRemoteDirInputOpen(false);
                                  setOpenPop(null);
                                  focusEditor();
                                }
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="btn-primary composer-remote-dir-confirm"
                            disabled={!remoteDirDraft.trim()}
                            onClick={() => {
                              const trimmed = remoteDirDraft.trim();
                              if (!trimmed) return;
                              onAddAdditionalDirectory?.(trimmed);
                              setRemoteDirDraft("");
                              setRemoteDirInputOpen(false);
                              setOpenPop(null);
                              focusEditor();
                            }}
                          >
                            附加
                          </button>
                        </div>
                      )}
                    </>
                  )}
                  <button
                    type="button"
                    className="popover-item"
                    onClick={() => {
                      const branchNote = `当前分支: ${session.branch}`;
                      const node: ComposerInlineNode = {
                        id: createInlineNodeId("quote"),
                        kind: "quote",
                        label: `上下文引用 · ${session.branch}`,
                        text: branchNote,
                        source: session.branch,
                      };
                      const dup = findEquivalentInlineNodeId(
                        docRef.current,
                        node,
                      );
                      if (!dup) {
                        if (editorRef.current) {
                          editorRef.current.insertInlineNode(node);
                        } else {
                          const inserted = insertInlineNodeInDocument(
                            docRef.current,
                            node,
                          );
                          docRef.current = inserted.doc;
                          setDoc(inserted.doc);
                          persistComposer(inserted.doc, attachmentsRef.current);
                        }
                      }
                      setOpenPop(null);
                      focusEditor();
                    }}
                  >
                    <span className="composer-inline">
                      <Quote size={13} /> 引用当前分支
                    </span>
                  </button>
                  <button
                    type="button"
                    className="popover-item"
                    onClick={() => appendTrigger("/")}
                  >
                    <span>插入命令</span>
                    <span className="kbd mono">/</span>
                  </button>
                </div>
              )}
            </div>
            {!isSubagent && activeSessionGrants.length > 0 && (
              <div className="pop-anchor">
                <button
                  type="button"
                  className={`composer-chip grants-chip${openPop === "grants" ? " active" : ""}`}
                  disabled={disabled}
                  onClick={() => togglePop("grants")}
                  title={`临时授权 (${activeSessionGrants.length})`}
                  aria-label={`临时授权 (${activeSessionGrants.length})`}
                  aria-haspopup="dialog"
                  aria-expanded={openPop === "grants"}
                  data-testid="session-grants-trigger"
                >
                  <ShieldCheck
                    size={12}
                    className="grants-chip-icon"
                    aria-hidden="true"
                  />
                  <span className="grants-chip-count tnum">
                    {activeSessionGrants.length}
                  </span>
                </button>
                {openPop === "grants" && (
                  <div
                    className="popover-menu grants-popover"
                    role="dialog"
                    aria-label="临时授权"
                    data-testid="session-grants-popover"
                  >
                    <div className="session-options-head">
                      <span className="session-options-title">临时授权</span>
                      <div className="session-options-head-right">
                        {activeSessionGrants.length > 1 &&
                        onRevokeSessionGrant ? (
                          <button
                            type="button"
                            className="session-options-reset-btn"
                            disabled={
                              disabled ||
                              revokingAllGrants ||
                              revokingGrantId !== null
                            }
                            data-testid="revoke-all-grants-btn"
                            onClick={handleRevokeAllGrants}
                          >
                            <span>
                              {revokingAllGrants ? "撤销中…" : "全部撤销"}
                            </span>
                          </button>
                        ) : (
                          <span className="grants-head-count tnum">
                            {activeSessionGrants.length} 项
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="grants-popover-list">
                      {activeSessionGrants.map((grant) => (
                        <div
                          key={grant.id}
                          className="grants-item"
                          data-testid={`session-grant-row-${grant.id}`}
                        >
                          <div className="grants-item-meta">
                            <span className="grants-item-label">
                              {grant.label}
                            </span>
                            <span className="grants-item-cap mono">
                              {grant.capability}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="icon-btn icon-btn-sm grants-revoke-btn"
                            disabled={
                              disabled ||
                              revokingAllGrants ||
                              revokingGrantId === grant.id
                            }
                            aria-label={`撤销授权 ${grant.label}`}
                            title="撤销此临时授权"
                            data-testid={`revoke-grant-${grant.id}`}
                            onClick={() => {
                              if (!onRevokeSessionGrant) return;
                              setRevokingGrantId(grant.id);
                              void Promise.resolve(
                                onRevokeSessionGrant(grant.id),
                              ).finally(() => {
                                setRevokingGrantId((cur) =>
                                  cur === grant.id ? null : cur,
                                );
                              });
                            }}
                          >
                            <X size={12} aria-hidden="true" />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
            {serialized.hasStructuredContent && (
              <div className="pop-anchor">
                <button
                  type="button"
                  className="composer-preview-btn"
                  disabled={disabled}
                  onClick={() => togglePop("preview")}
                  aria-label="预览发给模型的实际顺序"
                  aria-expanded={openPop === "preview"}
                  title="预览发给模型的实际顺序"
                  data-testid="composer-payload-preview-btn"
                >
                  <Eye size={13} aria-hidden="true" />
                  <span className="composer-preview-count tnum">
                    {orderedPreviewBlocks.length}
                  </span>
                </button>
                {openPop === "preview" && (
                  <div
                    className="popover-menu composer-preview-popover"
                    role="dialog"
                    aria-label="发给模型的实际顺序预览"
                    data-testid="composer-payload-preview-popover"
                  >
                    <div className="composer-preview-head">
                      <span className="composer-preview-title">
                        发送顺序预览 · 共 {orderedPreviewBlocks.length} 块
                      </span>
                      <span className="composer-preview-sub">
                        严格按当前排布发送
                      </span>
                    </div>
                    <div className="composer-preview-list">
                      {orderedPreviewBlocks.map((blk, i) => (
                        <div
                          key={`${blk.kind}:${blk.nodeId ?? i}`}
                          className="composer-preview-row"
                          data-testid="composer-payload-preview-row"
                        >
                          <span className="composer-preview-idx mono">
                            [{i + 1}]
                          </span>
                          <span className="composer-preview-kind">
                            {blk.kindLabel}
                          </span>
                          <div className="composer-preview-body">
                            <span className="composer-preview-row-title">
                              {blk.title}
                              {blk.lineCount !== undefined && blk.kind !== "text"
                                ? ` · ${blk.lineCount} 行`
                                : ""}
                            </span>
                            {blk.preview && (
                              <span className="composer-preview-row-snippet">
                                {blk.preview}
                              </span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
          <div className="composer-right">
            {!isSubagent && (
              <>
                <SessionOptionsPopover
                  sessionId={session.id}
                  configOptions={session.configOptions}
                  disabled={disabled}
                  open={openPop === "options"}
                  onOpenChange={(next) => {
                    setOpenPop(next ? "options" : null);
                  }}
                  onUpdateOption={onSetConfigOption}
                  onReturnFocus={focusEditor}
                />
                <RunProfileCapsule
                  roles={availableRoles}
                  activeRoleId={effectiveRoleId}
                  roleDisplayName={roleDisplayName}
                  isRoleLocked={!session.isDraft}
                  rolePulse={rolePulse}
                  models={activeModels}
                  providers={configurableProviders}
                  activeProvider={provider ?? activeProvider}
                  activeModel={modelName}
                  effortByModel={effortByModel}
                  activeEffort={effort}
                  disabled={disabled}
                  open={openPop === "profile"}
                  onOpenChange={(next) => {
                    setOpenPop(next ? "profile" : null);
                    if (next) {
                      setPreviewChipId(null);
                      setInspectedNodeId(null);
                    }
                  }}
                  onSelectRole={selectDraftRole}
                  onSelectModel={handlePickerSelectModel}
                  onSaveRolePreset={onSaveRolePreset}
                  onOpenRoleSettings={onOpenRoleSettings}
                  onOpenModelSettings={onOpenModelSettings}
                  onReturnFocus={focusEditor}
                />
              </>
            )}
            {isRunning && (
              <button
                type="button"
                className="btn-danger composer-action-btn"
                onClick={onStop}
                aria-label="停止运行"
              >
                <Square size={11} />
                <span>停止</span>
              </button>
            )}
            {(!isRunning || hasContent) && (
              <button
                type="button"
                className={`${activeMode === "steer" ? "btn-secondary" : "btn-primary"} composer-action-btn`}
                disabled={
                  disabled ||
                  !hasContent ||
                  noModelConfigured ||
                  Boolean(draftBranchError) ||
                  (isRunning && !canSubmitWhileRunning)
                }
                onClick={() => submit(activeMode)}
                title={
                  noModelConfigured
                    ? "请先配置模型"
                    : draftBranchError
                      ? draftBranchError
                      : isRunning
                        ? canQueue && canSteer
                          ? `Enter 排队 · ${mod}Enter Steer`
                          : canQueue
                            ? "加入排队，本轮结束后自动发送 (Enter)"
                            : canSteer
                              ? "Steer (Enter)"
                              : "当前引擎执行中暂不支持排队或插话，请等待完成或先停止"
                        : "发送 (Enter)"
                }
              >
                {activeMode === "steer" ? (
                  <CornerDownRight size={13} />
                ) : (
                  <ArrowUp size={13} />
                )}
                <span>
                  {activeMode === "steer"
                    ? "Steer"
                    : activeMode === "queue"
                      ? "排队"
                      : "发送"}
                </span>
              </button>
            )}
          </div>
        </div>
      </div>
      <SessionTelemetryStrip
        session={session}
        activeModelsCount={configuredModelsCount}
        showModel={isSubagent}
        onCompactContext={isSubagent ? undefined : onCompactContext}
        onOpenModelSettings={
          isSubagent ? undefined : () => onOpenModelSettings?.()
        }
      />
      <ImageLightbox
        item={lightboxImage}
        onClose={() => setLightboxImage(null)}
      />
    </div>
  );
}
