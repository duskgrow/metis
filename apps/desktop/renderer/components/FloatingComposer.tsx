import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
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
  FileDiff,
  FileText,
  FolderPlus,
  Image as ImageIcon,
  Paperclip,
  Plus,
  Quote,
  Shield,
  Square,
  Upload,
  X,
} from "lucide-react";
import { parseSlashCommandLine } from "@metis/protocol/runtime";
import { isAcpProvider, isAcpSessionId } from "../bridge/electron-acp";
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
  detectComposerTriggerToken,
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
import { useKeyboard } from "../keyboard/context";
import { isMacPlatform } from "../keyboard/registry";
import {
  dispatchOpenArtifact,
  findArtifactByQuery,
} from "./artifacts-utils";
import { ImageLightbox, type LightboxImage } from "./MediaAttachments";
import {
  canAttachAdditionalDirectories,
  formatDirBasename,
} from "./mcp-dirs-utils";
import { EffortPicker, ModelPicker } from "./ModelEffortPicker";
import { SessionOptionsPopover } from "./SessionOptionsPopover";
import { SessionTelemetryStrip } from "./SessionTelemetryStrip";

export interface ComposerDraftOverride {
  text: string;
  attachments?: ComposerAttachment[];
  nonce: number;
}
export interface IncomingComposerAttachment {
  item: ComposerAttachment;
  nonce: number;
}
export type ComposerTextareaRef =
  MutableRefObject<HTMLTextAreaElement | null> | RefObject<HTMLTextAreaElement>;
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
  onSelectModel?: (provider: string, model: string, effort?: string) => void;
  onPermissionModeChange?: (mode: PermissionMode) => void;
  onSetConfigOption?: (
    configId: string,
    value: string | boolean,
  ) => Promise<{ ok: boolean; error?: string } | void> | void;
  queuedMessages?: readonly QueuedMessageItem[];
  onRemoveQueued?: (itemId: string) => void;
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

const SAFE_PERM_CYCLE: readonly PermissionMode[] = [
  "plan",
  "default",
  "auto-edit",
];

function getNextSafePermissionMode(current: PermissionMode): PermissionMode {
  if (current === "full-access") return "plan";
  const idx = SAFE_PERM_CYCLE.indexOf(current);
  if (idx < 0) return "plan";
  return SAFE_PERM_CYCLE[(idx + 1) % SAFE_PERM_CYCLE.length]!;
}

const PERM_OPTIONS: ReadonlyArray<{
  mode: PermissionMode;
  label: string;
  desc: string;
}> = [
  { mode: "plan", label: "Plan", desc: "只读规划，不修改文件" },
  {
    mode: "default",
    label: "默认审批",
    desc: "写文件与执行命令前均需人工确认",
  },
  {
    mode: "auto-edit",
    label: "自动编辑",
    desc: "自动允许工作区内文件写入，命令仍需审批",
  },
  {
    mode: "full-access",
    label: "完全访问",
    desc: "跳过全部审批直接执行，仅限受控环境",
  },
];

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
  onPermissionModeChange,
  onSetConfigOption,
  queuedMessages = [],
  onRemoveQueued,
  gitStatus,
  canAttachDirectories,
  onAddAdditionalDirectory,
  onRemoveAdditionalDirectory,
  onPickAdditionalDirectory,
}: FloatingComposerProps) {
  const kb = useKeyboard();
  const [draft, setDraft] = useState(
    draftOverride?.text ?? session.draftPrefill ?? "",
  );
  const [attachments, setAttachments] = useState<ComposerAttachment[]>(() =>
    draftOverride?.attachments ? [...draftOverride.attachments] : [],
  );
  const [openPop, setOpenPop] = useState<
    "attach" | "perm" | "options" | "model" | "effort" | null
  >(null);
  const [confirmFull, setConfirmFull] = useState(false);
  const [remoteDirInputOpen, setRemoteDirInputOpen] = useState(false);
  const [remoteDirDraft, setRemoteDirDraft] = useState("");
  const [permPulse, setPermPulse] = useState(false);
  const [previewChipId, setPreviewChipId] = useState<string | null>(null);
  const [pulsingChipId, setPulsingChipId] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(
    null,
  );
  const [permMode, setPermMode] = useState<PermissionMode>(
    session.permissionPreset ?? "default",
  );
  const permModeRef = useRef<PermissionMode>(
    session.permissionPreset ?? "default",
  );
  permModeRef.current = permMode;
  const [provider, setProvider] = useState<string | undefined>(
    session.provider ?? activeProvider,
  );
  const [modelName, setModelName] = useState<string | undefined>(session.model);
  const [effort, setEffort] = useState<ReasoningEffort | undefined>(
    session.effort,
  );
  const [modHeld, setModHeld] = useState(false);
  const [suggestIdx, setSuggestIdx] = useState(0);
  const [needModelWarn, setNeedModelWarn] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [cursorPos, setCursorPos] = useState<number | null>(null);
  const [dismissedTokenKey, setDismissedTokenKey] = useState<string | null>(
    null,
  );
  const cardRef = useRef<HTMLDivElement | null>(null);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const currentSessionIdRef = useRef<string>(session.id);
  currentSessionIdRef.current = session.id;
  const attachmentsRef = useRef<ComposerAttachment[]>(attachments);
  attachmentsRef.current = attachments;
  const pulseTimerRef = useRef<number | undefined>(undefined);
  const permPulseTimerRef = useRef<number | undefined>(undefined);
  const cycleGuardRef = useRef({ disabled, hasSuggestions: false });
  const bindTextarea = (el: HTMLTextAreaElement | null) => {
    taRef.current = el;
    if (externalTaRef)
      (externalTaRef as MutableRefObject<HTMLTextAreaElement | null>).current =
        el;
  };

  const triggerChipPulse = useCallback((id: string) => {
    setPulsingChipId(id);
    if (pulseTimerRef.current !== undefined)
      window.clearTimeout(pulseTimerRef.current);
    pulseTimerRef.current = window.setTimeout(
      () => setPulsingChipId(null),
      900,
    );
  }, []);

  const selectPermissionMode = useCallback(
    (mode: PermissionMode) => {
      permModeRef.current = mode;
      setPermMode(mode);
      onPermissionModeChange?.(mode);
    },
    [onPermissionModeChange],
  );

  const cyclePermissionMode = useCallback(() => {
    if (cycleGuardRef.current.disabled) return;
    const next = getNextSafePermissionMode(permModeRef.current);
    selectPermissionMode(next);
    setConfirmFull(false);
    setPermPulse(true);
    if (permPulseTimerRef.current !== undefined) {
      window.clearTimeout(permPulseTimerRef.current);
    }
    permPulseTimerRef.current = window.setTimeout(() => {
      setPermPulse(false);
      permPulseTimerRef.current = undefined;
    }, 240);
  }, [selectPermissionMode]);

  useEffect(
    () => () => {
      if (pulseTimerRef.current !== undefined)
        window.clearTimeout(pulseTimerRef.current);
      if (permPulseTimerRef.current !== undefined)
        window.clearTimeout(permPulseTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    const nextMode = session.permissionPreset ?? "default";
    permModeRef.current = nextMode;
    setPermMode(nextMode);
    setProvider(session.provider ?? activeProvider);
    setModelName(session.model);
    setEffort(session.effort);
    setDraft(session.draftPrefill ?? "");
    setAttachments([]);
    setNeedModelWarn(false);
    setSendError(null);
    setAttachmentError(null);
    setIsDragOver(false);
    dragDepthRef.current = 0;
    setLightboxImage(null);
    setPreviewChipId(null);
    setPulsingChipId(null);
    setPermPulse(false);
    setCursorPos(null);
    setDismissedTokenKey(null);
    setRemoteDirInputOpen(false);
    setRemoteDirDraft("");
    if (session.draftPrefill)
      window.setTimeout(() => taRef.current?.focus(), 0);
  }, [session.id, session.draftPrefill]);
  useEffect(() => {
    if (session.provider) setProvider(session.provider);
    else if (activeProvider && !provider) setProvider(activeProvider);
    if (session.model) setModelName(session.model);
    if (session.effort) setEffort(session.effort);
  }, [session.provider, session.model, session.effort, activeProvider]);
  useEffect(() => {
    if (!session.permissionPreset) return;
    permModeRef.current = session.permissionPreset;
    setPermMode(session.permissionPreset);
  }, [session.permissionPreset]);
  useEffect(() => {
    if (!draftOverride) return;
    setDraft(draftOverride.text);
    if (draftOverride.attachments) setAttachments(draftOverride.attachments);
    onDraftConsumed?.();
    window.setTimeout(() => taRef.current?.focus(), 0);
  }, [draftOverride?.nonce]);
  useEffect(() => {
    if (!incomingAttachment) return;
    const existing = findMatchingAttachment(
      attachmentsRef.current,
      incomingAttachment.item,
    );
    if (existing) {
      triggerChipPulse(existing.id);
    } else {
      setAttachments((prev) => {
        if (findMatchingAttachment(prev, incomingAttachment.item)) return prev;
        return [...prev, incomingAttachment.item];
      });
    }
    onIncomingAttachmentConsumed?.();
    window.setTimeout(() => taRef.current?.focus(), 0);
  }, [incomingAttachment?.nonce, triggerChipPulse]);
  useLayoutEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(160, Math.max(44, el.scrollHeight))}px`;
  }, [draft, session.id]);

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
        setConfirmFull(false);
        setPreviewChipId(null);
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
    if (!openPop && !previewChipId) return;
    const onEscapePopover = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      if (
        e.target instanceof Element &&
        e.target.closest('[role="dialog"][aria-modal="true"]')
      )
        return;
      e.preventDefault();
      e.stopPropagation();
      setOpenPop(null);
      setConfirmFull(false);
      setPreviewChipId(null);
      setRemoteDirInputOpen(false);
      window.setTimeout(() => taRef.current?.focus(), 0);
    };
    window.addEventListener("keydown", onEscapePopover, true);
    return () => window.removeEventListener("keydown", onEscapePopover, true);
  }, [openPop, previewChipId]);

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

  const effectiveCursor =
    cursorPos !== null && cursorPos <= draft.length ? cursorPos : draft.length;
  const textBeforeCursor = draft.slice(0, effectiveCursor);
  const detectedToken = useMemo(
    () => detectComposerTriggerToken(textBeforeCursor),
    [textBeforeCursor],
  );
  const activeToken = detectedToken?.token ?? null;
  const activeTokenStart = detectedToken?.start ?? -1;
  const activeTokenKey = detectedToken
    ? `${detectedToken.start}:${detectedToken.token}`
    : null;
  useEffect(() => {
    if (dismissedTokenKey && dismissedTokenKey !== activeTokenKey) {
      setDismissedTokenKey(null);
    }
  }, [activeTokenKey, dismissedTokenKey]);
  const suggestions = useMemo(() => {
    if (
      !detectedToken ||
      (dismissedTokenKey && dismissedTokenKey === activeTokenKey)
    )
      return [];
    if (detectedToken.kind === "slash") {
      if (isSubagent) return [];
      return filterSlashCommands(availableCommands, detectedToken.query).map(
        (cmd) => ({
          id: `/${cmd.name}`,
          label: `/${cmd.name}`,
          detail: cmd.description,
          inputHint: cmd.inputHint,
          source: cmd.source,
          sourceLabel: formatSlashCommandSourceLabel(cmd.source),
          kind: "cmd" as const,
        }),
      );
    }
    const q = detectedToken.query.toLowerCase();
    return workspaceFiles
      .filter((f) => f.toLowerCase().includes(q))
      .slice(0, 6)
      .map((f) => ({
        id: f,
        label: `@${f}`,
        detail: "引用工作区文件",
        inputHint: undefined,
        source: undefined,
        sourceLabel: undefined,
        kind: "file" as const,
      }));
  }, [
    availableCommands,
    detectedToken,
    activeTokenKey,
    dismissedTokenKey,
    isSubagent,
    workspaceFiles,
  ]);
  cycleGuardRef.current = {
    disabled: disabled || isSubagent,
    hasSuggestions: suggestions.length > 0,
  };

  useEffect(() => {
    return kb.registerCommands([
      {
        id: "composer.cycle-permission",
        title: "切换权限模式",
        category: "输入",
        description: "在 Plan / 默认审批 / 自动编辑 间安全轮转",
        keywords: ["permission", "mode", "plan", "auto-edit", "权限", "模式"],
        defaultBindings: ["shift+tab"],
        regions: ["composer"],
        inputSafe: true,
        allowRepeat: false,
        when: (ctx) => {
          if (
            ctx.hasOverlay ||
            ctx.region !== "composer" ||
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
          cyclePermissionMode();
        },
      },
    ]);
  }, [kb.registerCommands, cyclePermissionMode]);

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
  const hasSubmittableAttachment =
    effectiveDiffCommentsCount > 0 ||
    attachments.some(
      (a) =>
        a.kind === "paste" ||
        a.kind === "diff_comments" ||
        a.kind === "image" ||
        a.kind === "uploaded_file",
    );
  const hasContent = draft.trim().length > 0 || hasSubmittableAttachment;
  const permLabel =
    PERM_OPTIONS.find((p) => p.mode === permMode)?.label ?? "默认审批";
  const activeMode: "send" | "queue" | "steer" = isRunning
    ? modHeld
      ? "steer"
      : "queue"
    : "send";
  const mod = isMacPlatform() ? "⌘" : "Ctrl+";

  const removeAttachment = (id: string) => {
    setAttachments((p) => p.filter((x) => x.id !== id));
    setPreviewChipId((cur) => (cur === id ? null : cur));
    setAttachmentError(null);
  };
  const handleIncomingFiles = useCallback(
    async (files: readonly File[]) => {
      if (files.length === 0 || disabled || session.archived) return;
      const targetSessionId = session.id;
      const result = await prepareMediaAttachmentsFromFiles(files, {
        existingAttachments: attachmentsRef.current,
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
        const enriched = result.added.map((att) => {
          if (att.kind !== "uploaded_file" || att.filePath) return att;
          const nameKey = att.fileName ?? att.label;
          const candidates = localPathsByName.get(nameKey);
          const localPath = candidates?.shift();
          return localPath ? { ...att, filePath: localPath } : att;
        });
        setAttachments((prev) => [...prev, ...enriched]);
        setSendError(null);
      }
      if (result.errors.length > 0) {
        setAttachmentError(result.errors[0] ?? "附件添加失败");
      } else {
        setAttachmentError(null);
      }
      window.setTimeout(() => taRef.current?.focus(), 0);
    },
    [
      disabled,
      session.id,
      session.archived,
      session.imageLimits,
      canUploadNonImageFile,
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
    if (!activeToken || activeTokenStart < 0) return;
    const before = draft.slice(0, activeTokenStart);
    const after = draft.slice(effectiveCursor);
    if (item.kind === "file") {
      const trimmedBefore = before.trimEnd();
      const nextDraft = `${trimmedBefore}${after ? (trimmedBefore ? " " : "") + after.trimStart() : ""}`;
      setDraft(nextDraft);
      setCursorPos(trimmedBefore.length);
      setAttachments((p) =>
        p.some((a) => a.kind === "file" && (a.filePath ?? a.label) === item.id)
          ? p
          : [
              ...p,
              {
                id: `att-${Date.now()}`,
                kind: "file",
                label: item.id,
                filePath: item.id,
              },
            ],
      );
    } else {
      const inserted = `${before}${item.label} `;
      setDraft(`${inserted}${after}`);
      setCursorPos(inserted.length);
    }
    setDismissedTokenKey(null);
    setSuggestIdx(0);
    taRef.current?.focus();
  };
  const submit = (mode: "send" | "queue" | "steer") => {
    const clean = draft.trim();
    if ((!clean && !hasSubmittableAttachment) || disabled || session.archived)
      return;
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
    const merged: ComposerAttachment[] = [...attachments, ...diffAttachment];
    const parsedSlash = clean ? parseSlashCommandLine(clean) : undefined;
    if (
      parsedSlash &&
      !isSubagent &&
      resolvePlatformCommandName(parsedSlash.name) === "artifact"
    ) {
      if (merged.length > 0) {
        setSendError(SLASH_COMMAND_ATTACHMENTS_UNSUPPORTED_ERROR);
        return;
      }
      setSendError(null);
      setAttachmentError(null);
      setDraft("");
      setCursorPos(null);
      setDismissedTokenKey(null);
      setPreviewChipId(null);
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
    const prevDraft = draft;
    const prevAttachments = attachments;
    const submitSessionId = session.id;
    const result = onSend(clean, mode, {
      mode,
      attachments: merged.length ? merged : undefined,
      permissionPreset: permMode,
      model: modelName,
      effort,
    });
    setDraft("");
    setCursorPos(null);
    setDismissedTokenKey(null);
    setAttachments([]);
    setPreviewChipId(null);
    if (effectiveDiffCommentsCount > 0) onClearDiffComments?.();
    if (result && typeof (result as Promise<unknown>).then === "function") {
      void (result as Promise<SendMessageResult | void>)
        .then((res) => {
          if (currentSessionIdRef.current !== submitSessionId) return;
          if (res && res.ok === false) {
            setDraft((cur) => (cur ? cur : prevDraft));
            setAttachments((cur) => (cur.length > 0 ? cur : prevAttachments));
            if (res.error) setSendError(res.error);
          }
        })
        .catch((err) => {
          if (currentSessionIdRef.current !== submitSessionId) return;
          setDraft((cur) => (cur ? cur : prevDraft));
          setAttachments((cur) => (cur.length > 0 ? cur : prevAttachments));
          setSendError(err instanceof Error ? err.message : "发送消息失败");
        });
    }
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (suggestions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSuggestIdx((i) => (i + 1) % suggestions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSuggestIdx((i) => (i - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (activeTokenKey) setDismissedTokenKey(activeTokenKey);
        return;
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
          return;
        }
      }
    }
    if (e.key === "Escape" && (openPop || previewChipId)) {
      e.preventDefault();
      e.stopPropagation();
      setOpenPop(null);
      setConfirmFull(false);
      setPreviewChipId(null);
      return;
    }
    if (e.key !== "Enter" || e.shiftKey) return;
    e.preventDefault();
    submit(isRunning ? (e.metaKey || e.ctrlKey ? "steer" : "queue") : "send");
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedFiles: File[] = [];
    const seen = new Set<string>();
    const pushFile = (file: File | null) => {
      if (!file) return;
      const key = `${file.name}:${file.size}:${file.type}:${file.lastModified}`;
      if (seen.has(key)) return;
      seen.add(key);
      pastedFiles.push(file);
    };
    if (e.clipboardData.items) {
      for (let i = 0; i < e.clipboardData.items.length; i += 1) {
        const item = e.clipboardData.items[i];
        if (item && item.kind === "file") {
          pushFile(item.getAsFile());
        }
      }
    }
    if (e.clipboardData.files) {
      for (let i = 0; i < e.clipboardData.files.length; i += 1) {
        pushFile(e.clipboardData.files[i] ?? null);
      }
    }
    const text = e.clipboardData.getData("text/plain");
    if (pastedFiles.length > 0) {
      const hasImage = pastedFiles.some((f) => f.type.startsWith("image/"));
      if (hasImage || !text.trim()) {
        e.preventDefault();
      }
      void handleIncomingFiles(pastedFiles);
      return;
    }
    if (text.length < 260 && text.split("\n").length < 6) return;
    e.preventDefault();
    const lineCount = text.split("\n").length;
    setAttachments((p) => [
      ...p,
      {
        id: `paste-${Date.now()}`,
        kind: "paste",
        label: `粘贴片段 (${lineCount} 行)`,
        detail: text.slice(0, 120),
        content: text,
      },
    ]);
  };
  const togglePop = (pop: "attach" | "perm") => {
    setOpenPop(openPop === pop ? null : pop);
    setConfirmFull(false);
    setPreviewChipId(null);
  };
  const appendTrigger = (sym: string) => {
    setDraft((d) => {
      if (sym === "/") {
        const trimmedStart = d.trimStart();
        const next = trimmedStart.startsWith("/")
          ? trimmedStart
          : trimmedStart.length > 0
            ? `/${trimmedStart}`
            : "/";
        setCursorPos(1);
        return next;
      }
      const next = `${d}${d && !d.endsWith(" ") ? " " : ""}${sym}`;
      setCursorPos(next.length);
      return next;
    });
    setDismissedTokenKey(null);
    setOpenPop(null);
    taRef.current?.focus();
  };
  const placeholder = disabled
    ? "节点已离线，重连后可继续"
    : noModelConfigured
      ? "请先配置模型后再发送消息…"
      : isRunning
        ? `继续输入… Enter 排队 · ${mod}Enter Steer`
        : isContinuableSubagent
          ? "继续向此子代理发送指令…"
          : "输入消息，/ 命令，@ 文件…";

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
            <span>已排队 {queuedMessages.length} 条（本轮结束后自动发送）</span>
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
              if (att.kind === "image") {
                const imgSrc =
                  buildSafeImageDataUrl(att.previewUrl, att.mediaType) ??
                  buildSafeImageDataUrl(att.dataBase64, att.mediaType ?? "image/png") ??
                  "";
                const tooltip =
                  att.detail ??
                  [
                    att.fileName ?? att.label,
                    att.width && att.height ? `${att.width}×${att.height}` : "",
                    formatByteSize(att.bytes),
                  ]
                    .filter(Boolean)
                    .join(" · ");
                return (
                  <div
                    key={att.id}
                    className="composer-img-chip"
                    data-testid="composer-image-chip"
                  >
                    <button
                      type="button"
                      className="composer-img-trigger"
                      title={tooltip}
                      aria-label={`预览 ${att.fileName ?? att.label}`}
                      onClick={() => {
                        if (!imgSrc) return;
                        setLightboxImage({
                          src: imgSrc,
                          name: att.fileName ?? att.label,
                          width: att.width,
                          height: att.height,
                          bytes: att.bytes,
                          mediaType: att.mediaType,
                        });
                      }}
                    >
                      {imgSrc ? (
                        <img
                          src={imgSrc}
                          alt={att.fileName ?? att.label}
                          className="composer-img-thumb"
                        />
                      ) : (
                        <ImageIcon size={18} className="composer-att-icon" />
                      )}
                    </button>
                    <button
                      type="button"
                      className="composer-img-remove"
                      aria-label={`移除 ${att.fileName ?? att.label}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        removeAttachment(att.id);
                      }}
                    >
                      <X size={10} />
                    </button>
                  </div>
                );
              }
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
                {detectedToken?.kind === "slash" ? "斜杠命令" : "引用工作区文件"}
              </div>
              {suggestions.map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  className={`popover-item ${item.kind === "cmd" ? "composer-suggest-item" : ""} ${idx === Math.min(suggestIdx, suggestions.length - 1) ? "active" : ""}`}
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
                        <span className="perm-item-desc composer-suggest-desc">
                          {item.detail}
                        </span>
                      )}
                    </>
                  ) : (
                    <>
                      <span className="mono">{item.label}</span>
                      <span className="perm-item-desc">{item.detail}</span>
                    </>
                  )}
                </button>
              ))}
            </div>
          )}
          <textarea
            ref={bindTextarea}
            className="composer-textarea"
            data-focus-primary="true"
            spellCheck={false}
            value={draft}
            disabled={disabled}
            rows={1}
            onFocus={onFocusComposer}
            onChange={(e) => {
              setDraft(e.target.value);
              setCursorPos(e.target.selectionStart);
              setDismissedTokenKey(null);
              if (sendError) setSendError(null);
            }}
            onSelect={(e) => setCursorPos(e.currentTarget.selectionStart)}
            onKeyUp={(e) => setCursorPos(e.currentTarget.selectionStart)}
            onClick={(e) => setCursorPos(e.currentTarget.selectionStart)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            placeholder={placeholder}
          />
        </div>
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
                                  taRef.current?.focus();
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
                              taRef.current?.focus();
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
                      const nextAtt: ComposerAttachment = {
                        id: `q-${Date.now()}`,
                        kind: "quote",
                        label: `上下文引用 · ${session.branch}`,
                        detail: branchNote,
                        content: branchNote,
                      };
                      const existing = findMatchingAttachment(
                        attachmentsRef.current,
                        nextAtt,
                      );
                      if (existing) triggerChipPulse(existing.id);
                      else setAttachments((p) => [...p, nextAtt]);
                      setOpenPop(null);
                      taRef.current?.focus();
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
            {!isSubagent && (
              <div className="pop-anchor">
                <button
                  type="button"
                  className={`composer-chip perm-chip perm-${permMode}${permMode === "full-access" ? " danger" : ""}${permPulse ? " perm-pulse" : ""}`}
                  disabled={disabled}
                  onClick={() => togglePop("perm")}
                  title={`权限模式：${permLabel}（⇧Tab 切换）`}
                  data-perm-mode={permMode}
                >
                  <Shield size={12} />
                  <span>{permLabel}</span>
                </button>
                {openPop === "perm" && (
                  <div className="popover-menu perm-popover">
                    <div className="popover-label perm-popover-head">
                      <span>权限模式</span>
                      <span className="perm-kbd-hint mono">⇧Tab 切换</span>
                    </div>
                    {PERM_OPTIONS.map((opt) => (
                      <button
                        key={opt.mode}
                        type="button"
                        className={`popover-item perm-item ${permMode === opt.mode ? "active" : ""}`}
                        onClick={() => {
                          if (
                            opt.mode === "full-access" &&
                            permMode !== "full-access"
                          ) {
                            setConfirmFull(true);
                            return;
                          }
                          selectPermissionMode(opt.mode);
                          setConfirmFull(false);
                          setOpenPop(null);
                        }}
                      >
                        <span className="perm-item-head">
                          <span>{opt.label}</span>
                          {opt.mode === "full-access" && (
                            <span className="perm-risk-tag">高风险</span>
                          )}
                        </span>
                        <span className="perm-item-desc">{opt.desc}</span>
                      </button>
                    ))}
                    {confirmFull && (
                      <div
                        className="perm-confirm-box"
                        data-testid="full-access-confirm"
                      >
                        <span>
                          切入完全访问将跳过全部命令与文件写入审批，确认继续？
                        </span>
                        <div className="perm-confirm-actions">
                          <button
                            type="button"
                            className="btn-secondary"
                            onClick={() => setConfirmFull(false)}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="btn-danger"
                            onClick={() => {
                              selectPermissionMode("full-access");
                              setConfirmFull(false);
                              setOpenPop(null);
                            }}
                          >
                            确认启用
                          </button>
                        </div>
                      </div>
                    )}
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
                    setConfirmFull(false);
                  }}
                  onUpdateOption={onSetConfigOption}
                  onReturnFocus={() => taRef.current?.focus()}
                />
                <ModelPicker
                  models={activeModels}
                  providers={configurableProviders}
                  activeProvider={provider ?? activeProvider}
                  activeModel={modelName}
                  effortByModel={effortByModel}
                  activeEffort={effort}
                  disabled={disabled}
                  open={openPop === "model"}
                  onOpenChange={(next) => {
                    setOpenPop(next ? "model" : null);
                    setConfirmFull(false);
                  }}
                  onSelectModel={(p, m, eff) => {
                    setProvider(p);
                    setModelName(m);
                    setEffort(eff);
                    onSelectModel?.(p, m, eff);
                  }}
                  onOpenModelSettings={onOpenModelSettings}
                  onReturnFocus={() => taRef.current?.focus()}
                />
                <EffortPicker
                  models={activeModels}
                  activeProvider={provider ?? activeProvider}
                  activeModel={modelName}
                  effortByModel={effortByModel}
                  activeEffort={effort}
                  disabled={disabled}
                  open={openPop === "effort"}
                  onOpenChange={(next) => {
                    setOpenPop(next ? "effort" : null);
                    setConfirmFull(false);
                  }}
                  onSelectModel={(p, m, eff) => {
                    setProvider(p);
                    setModelName(m);
                    setEffort(eff);
                    onSelectModel?.(p, m, eff);
                  }}
                  onReturnFocus={() => taRef.current?.focus()}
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
                  Boolean(draftBranchError)
                }
                onClick={() => submit(activeMode)}
                title={
                  noModelConfigured
                    ? "请先配置模型"
                    : draftBranchError
                      ? draftBranchError
                      : isRunning
                        ? `Enter 排队 · ${mod}Enter Steer`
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
