import { resolveCanonicalRoleId } from "@metis/protocol/roles";
import {
  formatMetisInlineContextPart,
  parseSlashCommandLine,
  type HostSessionRewindResponse,
  type MetisPromptAttachment,
  type MetisPromptContentPart,
  type MetisPromptResourceLink,
  type ParsedSlashCommand,
} from "@metis/protocol/runtime";
import { serializePromptWithAttachments } from "./context-serialization";
import {
  clearSessionUnreadOnSelect,
  DEFAULT_SESSION_TITLE,
  formatClockTime,
} from "./dsh-normalizers";
import {
  formatDisplayBranch,
  validateWorktreeBranchName,
  workspaceGitKey,
} from "./electron-actions";
import {
  acpDriverIdFromProvider,
  isAcpProvider,
  isAcpSessionId,
  normalizeAcpConfigOptions,
  type AcpSessionPoller,
} from "./electron-acp";
import {
  safeInvoke,
  type ElectronDesktopApi,
  type ElectronIpcResult,
} from "./electron-ipc-types";
import { markStepEnded } from "./electron-stream";
import { formatUserError } from "./error-messages";
import {
  buildSafeImageDataUrl,
  decodeBase64ToUtf8,
  isAcpTextCompatibleFile,
  splitComposerAttachments,
  toMessageMediaAttachments,
} from "./media-attachments";
import { optimisticMatchesAuthoritative } from "./optimistic-matching";
import {
  isLikelyManagedWorktreePath,
  normalizeAdditionalDirectories,
  pathBaseName,
  sameWorkspacePath,
} from "./path-utils";
import {
  findRoleSpecById,
  isMatchingRolePresetSelection,
  resolveDefaultModelSelection,
  resolveDefaultRoleId,
  resolveRolePresetSyncTarget,
} from "./role-preset-utils";
import {
  clearSessionErrorsOnState,
  getAttachedScopedErrorStore,
  recordScopedErrorOnState,
  type ScopedErrorScope,
} from "./scoped-error-store";
import {
  effectiveDraftCwd,
  FALLBACK_METIS_PLATFORM_COMMANDS,
  findSlashCommandDescriptor,
  formatSessionCurrentModel,
  formatSessionStatusSummary,
  formatValidPermissionModes,
  isPlanOffArg,
  parseModelCommandArgs,
  parsePermissionModeArg,
  prepareSlashCommandSubmission,
  resolvePlatformCommandName,
  slashCommandCacheKeyForSession,
  upsertCommandReceiptMessage,
} from "./slash-commands";
import {
  emitInfoToast,
  nextSeqFor,
  normalizeDraftGitConfig,
  reconcileActiveSession,
  upsertWorktreeCacheEntry,
  type ReconcileActiveSessionResult,
} from "./snapshot-utils";
import {
  createDefaultSessionRuntimeRegistry,
  resolveSessionRuntimeCapabilities,
  type SessionRuntimeRegistry,
} from "./session-runtime";
import {
  collectSubagentDescendantIds,
  findHighestArchivedAncestor,
  isBusySessionStatus,
  isSubtreeBusy,
} from "./session-tree";
import {
  classifySlashCommandCategory,
  parseSlashCommandInvocation,
} from "./tool-call-classifier";
import type {
  ComposerAttachment,
  CreateSessionOptions,
  DesktopSnapshot,
  DraftGitConfig,
  HostSessionWorkContextMeta,
  MessageItem,
  MetisCommandCategory,
  MetisOnAskPolicy,
  MetisSessionGrant,
  PermissionMode,
  QueuedMessageItem,
  RendererBridge,
  SendMessageResult,
  SessionItem,
  WorkId,
} from "./types";

export interface WorkspaceInfo {
  readonly id: string;
  readonly title: string;
  readonly path: string;
}

export interface ElectronSessionActionDeps {
  readonly api: ElectronDesktopApi;
  readonly state: DesktopSnapshot;
  readonly emit: () => void;
  readonly recordError: (
    res: ElectronIpcResult | undefined,
    fallback: string,
    scopeOpts?: {
      readonly scope?: ScopedErrorScope;
      readonly hostId?: string;
      readonly sessionId?: string;
      readonly transient?: boolean;
      readonly id?: string;
    },
  ) => void;
  readonly nodeIdFor: (sessionId: string) => string | undefined;
  readonly resolveWorkspaceId: (
    nodeId: string,
    ref: string,
  ) => string | undefined;
  readonly resolveWorkspaceInfo?: (
    nodeId: string,
    ref: string,
  ) => WorkspaceInfo | undefined;
  readonly followActive: (nodeId: string, sessionId: string) => Promise<void>;
  readonly hydrateAndSync: (nodeId: string) => Promise<void>;
  readonly acpPoller?: AcpSessionPoller;
  readonly runtimeRegistry?: SessionRuntimeRegistry;
  readonly abortingSessions?: Map<string, number>;
  readonly optimisticRunningUntil?: Map<string, number>;
  readonly onGitRefresh?: (
    hostId: string,
    cwd: string,
    sessionId?: string,
  ) => void;
  readonly onWorktreeListRefresh?: (hostId: string, cwd: string) => void;
  readonly onRefreshCommands?: (session: SessionItem) => void;
  readonly onActiveSessionTransition?: (
    result: ReconcileActiveSessionResult,
  ) => void;
  readonly onActiveSessionChanged?: () => void;
  readonly onSessionsDeleted?: (
    hostId: string,
    sessionIds: readonly string[],
  ) => void;
  readonly onInvalidateSessionHistoryCache?: (
    hostId: string,
    sessionId: string,
  ) => Promise<void> | void;
  readonly onUserActivityPreempt?: (reason: string) => void;
  readonly onMessagesMutated?: (sessionId: string) => void;
  readonly onDraftMaterializedForWork?: (
    nodeId: string,
    sessionId: string,
    workId: WorkId,
    opts?: { readonly alreadyBound?: boolean },
  ) => Promise<void> | void;
  /** Undo grace window for soft-delete before backend commit (default 5_000 ms). */
  readonly deleteUndoWindowMs?: number;
}

export const DEFAULT_DELETE_UNDO_WINDOW_MS = 5_000;

export type ElectronSessionActions = Pick<
  RendererBridge,
  | "createSession"
  | "setDraftGitConfig"
  | "setDraftAdditionalDirectories"
  | "setDraftRole"
  | "setDraftPendingWorkId"
  | "renameSession"
  | "toggleArchiveSession"
  | "archiveSession"
  | "restoreSession"
  | "deleteSession"
  | "undoArchiveSession"
  | "togglePinSession"
  | "reorderSessionInWorkspace"
  | "forkSession"
  | "rewindSession"
  | "stopRun"
  | "stopSession"
  | "removeQueuedMessage"
  | "resumeQueuedMessages"
  | "sendPrompt"
  | "sendMessage"
  | "setPermissionMode"
> &
  Required<
    Pick<
      RendererBridge,
      "createMaterializedSession" | "undoDeleteSession" | "flushPendingDeletes"
    >
  >;

type MutableSessionArchiveFields = {
  archived: boolean;
  status: SessionItem["status"];
  archivedAtMs?: number;
  cwdExists?: boolean;
  updatedAtMs?: number;
};

function extractCreatedSessionId(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const rec = data as Record<string, unknown>;
  if (typeof rec.sessionId === "string" && rec.sessionId.trim()) {
    return rec.sessionId.trim();
  }
  if (typeof rec.id === "string" && rec.id.trim()) {
    return rec.id.trim();
  }
  if (
    typeof rec.session === "object" &&
    rec.session !== null &&
    typeof (rec.session as Record<string, unknown>).sessionId === "string"
  ) {
    const nested = (
      (rec.session as Record<string, unknown>).sessionId as string
    ).trim();
    if (nested) return nested;
  }
  return undefined;
}

function extractCreatedSessionSummary(
  data: unknown,
): {
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly additionalDirectories?: readonly string[];
  readonly mcpServerNames?: readonly string[];
  readonly roleId?: string;
  readonly roleName?: string;
  readonly onAsk?: MetisOnAskPolicy;
  readonly delegationDepth?: number;
  readonly sessionGrants?: readonly MetisSessionGrant[];
  readonly workId?: WorkId;
  readonly workContextMeta?: HostSessionWorkContextMeta;
} {
  if (typeof data !== "object" || data === null) return {};
  const rec = data as Record<string, unknown>;
  const sessionRec =
    typeof rec.session === "object" && rec.session !== null
      ? (rec.session as Record<string, unknown>)
      : rec;
  const provider =
    typeof sessionRec.provider === "string" && sessionRec.provider.trim()
      ? sessionRec.provider.trim()
      : typeof sessionRec.engineId === "string" && sessionRec.engineId.trim()
        ? sessionRec.engineId.trim()
        : undefined;
  const configOptions = Array.isArray(sessionRec.configOptions)
    ? (sessionRec.configOptions as readonly Record<string, unknown>[])
    : [];
  const configModelOpt = configOptions.find((opt) => {
    const cat = typeof opt?.category === "string" ? opt.category.toLowerCase() : "";
    const id = typeof opt?.id === "string" ? opt.id.toLowerCase() : "";
    return cat === "model" || id === "model";
  });
  const configEffortOpt = configOptions.find((opt) => {
    const cat = typeof opt?.category === "string" ? opt.category.toLowerCase() : "";
    const id = typeof opt?.id === "string" ? opt.id.toLowerCase() : "";
    return (
      cat === "thought_level" ||
      cat === "reasoning_effort" ||
      id === "thought_level" ||
      id === "reasoning_effort" ||
      id === "thinking_level"
    );
  });
  const configModel =
    typeof configModelOpt?.currentValue === "string" &&
    configModelOpt.currentValue.trim()
      ? configModelOpt.currentValue.trim()
      : undefined;
  const configEffort =
    typeof configEffortOpt?.currentValue === "string" &&
    configEffortOpt.currentValue.trim()
      ? configEffortOpt.currentValue.trim()
      : undefined;
  const model =
    typeof sessionRec.model === "string" && sessionRec.model.trim()
      ? sessionRec.model.trim()
      : configModel;
  const effort =
    typeof sessionRec.effort === "string" && sessionRec.effort.trim()
      ? sessionRec.effort.trim()
      : typeof sessionRec.reasoningEffort === "string" &&
          sessionRec.reasoningEffort.trim()
        ? sessionRec.reasoningEffort.trim()
        : configEffort;
  const additionalDirectories = Array.isArray(sessionRec.additionalDirectories)
    ? sessionRec.additionalDirectories
        .filter(
          (item): item is string =>
            typeof item === "string" && item.trim().length > 0,
        )
        .map((item) => item.trim())
    : undefined;
  const mcpServerNames = Array.isArray(sessionRec.mcpServerNames)
    ? sessionRec.mcpServerNames
        .filter(
          (item): item is string =>
            typeof item === "string" && item.trim().length > 0,
        )
        .map((item) => item.trim())
    : undefined;
  const roleId =
    typeof sessionRec.roleId === "string" && sessionRec.roleId.trim()
      ? sessionRec.roleId.trim()
      : undefined;
  const roleName =
    typeof sessionRec.roleName === "string" && sessionRec.roleName.trim()
      ? sessionRec.roleName.trim()
      : undefined;
  const onAsk =
    sessionRec.onAsk === "prompt" || sessionRec.onAsk === "deny"
      ? sessionRec.onAsk
      : undefined;
  const delegationDepth =
    typeof sessionRec.delegationDepth === "number" &&
    Number.isFinite(sessionRec.delegationDepth)
      ? sessionRec.delegationDepth
      : undefined;
  const sessionGrants = Array.isArray(sessionRec.sessionGrants)
    ? (sessionRec.sessionGrants as MetisSessionGrant[]).map((g) => ({ ...g }))
    : undefined;
  const rawWorkId =
    typeof sessionRec.workId === "string" && sessionRec.workId.trim()
      ? sessionRec.workId.trim()
      : typeof rec.workId === "string" && rec.workId.trim()
        ? rec.workId.trim()
        : undefined;
  const workId = rawWorkId ? (rawWorkId as WorkId) : undefined;
  const rawWcm =
    typeof sessionRec.workContextMeta === "object" &&
    sessionRec.workContextMeta !== null &&
    !Array.isArray(sessionRec.workContextMeta)
      ? (sessionRec.workContextMeta as Record<string, unknown>)
      : undefined;
  const workContextMeta: HostSessionWorkContextMeta | undefined =
    rawWcm &&
    typeof rawWcm.workId === "string" &&
    typeof rawWcm.injected === "boolean" &&
    typeof rawWcm.deliveryMode === "string" &&
    typeof rawWcm.injectedRevision === "number" &&
    typeof rawWcm.byteLength === "number" &&
    Array.isArray(rawWcm.sections) &&
    typeof rawWcm.artifactCount === "number" &&
    typeof rawWcm.blockerCount === "number"
      ? {
          ...(rawWcm as unknown as HostSessionWorkContextMeta),
          sections: rawWcm.sections.filter(
            (s): s is string => typeof s === "string",
          ),
        }
      : undefined;
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(additionalDirectories && additionalDirectories.length > 0
      ? { additionalDirectories }
      : {}),
    ...(mcpServerNames && mcpServerNames.length > 0 ? { mcpServerNames } : {}),
    ...(roleId ? { roleId } : {}),
    ...(roleName ? { roleName } : {}),
    ...(onAsk ? { onAsk } : {}),
    ...(delegationDepth !== undefined ? { delegationDepth } : {}),
    ...(sessionGrants !== undefined ? { sessionGrants } : {}),
    ...(workId ? { workId } : {}),
    ...(workContextMeta ? { workContextMeta } : {}),
  };
}

function isFilesystemPath(value: string): boolean {
  return (
    value.startsWith("/") ||
    value.startsWith("~") ||
    /^[A-Za-z]:[\\/]/.test(value)
  );
}

function pathBasename(value: string): string {
  return (
    value
      .replace(/[/\\]+$/, "")
      .split(/[/\\]/)
      .filter(Boolean)
      .pop() ?? value
  );
}

function buildOptimisticSessionTitle(content: string): string | undefined {
  const singleLine = content.replace(/\s+/g, " ").trim();
  if (!singleLine) return undefined;
  const chars = Array.from(singleLine);
  if (chars.length <= 28) return singleLine;
  return `${chars.slice(0, 28).join("")}…`;
}

function buildAcpPromptAttachments(
  mediaAttachments: readonly ComposerAttachment[],
):
  | {
      readonly ok: true;
      readonly attachments: readonly MetisPromptAttachment[];
    }
  | { readonly ok: false; readonly error: string } {
  if (mediaAttachments.length === 0) {
    return { ok: true, attachments: [] };
  }
  const out: MetisPromptAttachment[] = [];
  for (const att of mediaAttachments) {
    if (att.kind === "image") {
      if (!att.dataBase64) {
        return { ok: false, error: "图片数据无效，请重新选择图片" };
      }
      const name = att.fileName ?? att.label;
      out.push({
        type: "image",
        mediaType: att.mediaType || "image/png",
        data: att.dataBase64,
        ...(name ? { name } : {}),
      });
    } else if (att.kind === "uploaded_file") {
      const name = att.fileName ?? att.label ?? "file.txt";
      if (!att.dataBase64 || !isAcpTextCompatibleFile(att.mediaType, name)) {
        return {
          ok: false,
          error: "当前 ACP 引擎仅支持上传图片或文本文件",
        };
      }
      const decodedText = decodeBase64ToUtf8(att.dataBase64);
      if (decodedText === null) {
        return {
          ok: false,
          error: "当前 ACP 引擎仅支持上传图片或文本文件",
        };
      }
      const rawMime = att.mediaType?.split(";")[0]?.trim().toLowerCase() ?? "";
      const wireMime =
        rawMime.startsWith("text/") ||
        rawMime === "application/json" ||
        rawMime === "application/xml"
          ? att.mediaType!
          : "text/plain";
      out.push({
        type: "file",
        name,
        mediaType: wireMime,
        data: att.dataBase64,
      });
    }
  }
  return { ok: true, attachments: out };
}

async function buildDshMultimodalAttachments(params: {
  readonly api: ElectronDesktopApi;
  readonly nodeId: string;
  readonly sessionId: string;
  readonly isSubagent: boolean;
  readonly mediaAttachments: readonly ComposerAttachment[];
}): Promise<
  | { readonly ok: true; readonly parts: readonly Record<string, unknown>[] }
  | { readonly ok: false; readonly error: string }
> {
  if (params.mediaAttachments.length === 0) {
    return { ok: true, parts: [] };
  }
  const parts: Record<string, unknown>[] = [];
  for (const att of params.mediaAttachments) {
    if (att.kind === "image") {
      if (!att.dataBase64) {
        return { ok: false, error: "图片数据无效，请重新选择图片" };
      }
      const name = att.fileName ?? att.label;
      parts.push({
        type: "image",
        mediaType: att.mediaType || "image/png",
        data: att.dataBase64,
        ...(name ? { name } : {}),
      });
    } else if (att.kind === "uploaded_file") {
      if (params.isSubagent) {
        return {
          ok: false,
          error: "子代理暂不支持直接上传非图片文件，请改用图片或工作区文件引用",
        };
      }
      if (!att.dataBase64) {
        return { ok: false, error: "文件数据无效，请重新选择文件" };
      }
      if (!params.api.chat?.uploadFile) {
        return { ok: false, error: "当前宿主暂不支持文件上传" };
      }
      const name = att.fileName ?? att.label;
      const uploadRes = await safeInvoke(() =>
        params.api.chat?.uploadFile?.({
          nodeId: params.nodeId,
          sessionId: params.sessionId,
          agentId: params.sessionId,
          data: att.dataBase64!,
          ...(name ? { name } : {}),
        }),
      );
      if (!uploadRes?.ok || !uploadRes.data?.receiptId) {
        return {
          ok: false,
          error: uploadRes?.error?.trim()
            ? formatUserError(uploadRes.error)
            : "上传文件失败",
        };
      }
      parts.push({
        type: "file",
        receiptId: uploadRes.data.receiptId,
      });
    }
  }
  return { ok: true, parts };
}

function buildFallbackTextFromContentParts(
  parts: readonly MetisPromptContentPart[],
): string {
  const chunks: string[] = [];
  for (const part of parts) {
    if (part.type === "image" || part.type === "file") continue;
    const formatted = formatMetisInlineContextPart(part);
    if (formatted.length > 0) chunks.push(formatted);
  }
  return chunks.join("\n").trim();
}

function buildOptimisticContentParts(
  parts: readonly MetisPromptContentPart[],
): MetisPromptContentPart[] {
  return parts.map((part) => {
    if (part.type !== "image") return { ...part };
    const safePreviewUrl =
      buildSafeImageDataUrl(part.previewUrl, part.mimeType) ??
      buildSafeImageDataUrl(part.dataBase64, part.mimeType);
    return {
      ...part,
      ...(safePreviewUrl ? { previewUrl: safePreviewUrl } : {}),
    };
  });
}

function appendMediaAttachmentsToContentParts(
  baseParts: readonly MetisPromptContentPart[],
  extraMedia: readonly ComposerAttachment[],
): MetisPromptContentPart[] {
  if (extraMedia.length === 0) return baseParts.map((p) => ({ ...p }));
  const out = baseParts.map((p) => ({ ...p }));
  for (const att of extraMedia) {
    if (att.kind === "image") {
      const mimeType = att.mediaType || "image/png";
      const safePreviewUrl =
        buildSafeImageDataUrl(att.previewUrl, mimeType) ??
        buildSafeImageDataUrl(att.dataBase64, mimeType);
      out.push({
        type: "image",
        name: att.fileName ?? att.label ?? "image.png",
        mimeType,
        ...(att.dataBase64 ? { dataBase64: att.dataBase64 } : {}),
        ...(att.bytes !== undefined ? { sizeBytes: att.bytes } : {}),
        ...(att.width !== undefined ? { width: att.width } : {}),
        ...(att.height !== undefined ? { height: att.height } : {}),
        ...(safePreviewUrl ? { previewUrl: safePreviewUrl } : {}),
      });
    } else if (att.kind === "uploaded_file") {
      out.push({
        type: "file",
        name: att.fileName ?? att.label ?? "file",
        mimeType: att.mediaType || "application/octet-stream",
        ...(att.dataBase64 ? { dataBase64: att.dataBase64 } : {}),
        ...(att.bytes !== undefined ? { sizeBytes: att.bytes } : {}),
      });
    }
  }
  return out;
}

export function prepareAcpContentParts(
  contentParts: readonly MetisPromptContentPart[],
  extraResourceLinks?: readonly MetisPromptResourceLink[],
):
  | {
      readonly ok: true;
      readonly wireContentParts: readonly MetisPromptContentPart[];
      readonly legacyAttachments: readonly MetisPromptAttachment[];
      readonly resourceLinks: readonly MetisPromptResourceLink[];
      readonly fallbackText: string;
    }
  | { readonly ok: false; readonly error: string } {
  const wireContentParts: MetisPromptContentPart[] = [];
  const legacyAttachments: MetisPromptAttachment[] = [];
  const resourceLinks: MetisPromptResourceLink[] = extraResourceLinks
    ? [...extraResourceLinks]
    : [];

  for (const part of contentParts) {
    if (part.type === "image") {
      if (!part.dataBase64 && !part.receiptId) {
        return { ok: false, error: "图片数据无效，请重新选择图片" };
      }
      const mimeType = part.mimeType || "image/png";
      wireContentParts.push({
        type: "image",
        name: part.name || "image.png",
        mimeType,
        ...(part.dataBase64 ? { dataBase64: part.dataBase64 } : {}),
        ...(part.receiptId ? { receiptId: part.receiptId } : {}),
        ...(part.sizeBytes !== undefined ? { sizeBytes: part.sizeBytes } : {}),
        ...(part.width !== undefined ? { width: part.width } : {}),
        ...(part.height !== undefined ? { height: part.height } : {}),
      });
      if (part.dataBase64) {
        legacyAttachments.push({
          type: "image",
          mediaType: mimeType,
          data: part.dataBase64,
          ...(part.name ? { name: part.name } : {}),
        });
      }
    } else if (part.type === "file") {
      const name = part.name || "file.txt";
      if (!part.dataBase64 || !isAcpTextCompatibleFile(part.mimeType, name)) {
        return {
          ok: false,
          error: "当前 ACP 引擎仅支持上传图片或文本文件",
        };
      }
      const decodedText = decodeBase64ToUtf8(part.dataBase64);
      if (decodedText === null) {
        return {
          ok: false,
          error: "当前 ACP 引擎仅支持上传图片或文本文件",
        };
      }
      const rawMime = part.mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
      const wireMime =
        rawMime.startsWith("text/") ||
        rawMime === "application/json" ||
        rawMime === "application/xml"
          ? part.mimeType
          : "text/plain";
      wireContentParts.push({
        type: "file",
        name,
        mimeType: wireMime,
        dataBase64: part.dataBase64,
        ...(part.sizeBytes !== undefined ? { sizeBytes: part.sizeBytes } : {}),
      });
      legacyAttachments.push({
        type: "file",
        name,
        mediaType: wireMime,
        data: part.dataBase64,
      });
    } else if (part.type === "resource_link") {
      wireContentParts.push({ ...part });
      resourceLinks.push({
        uri: part.uri,
        ...(part.name ? { name: part.name } : {}),
        ...(part.mimeType ? { mediaType: part.mimeType } : {}),
      });
    } else {
      wireContentParts.push({ ...part });
    }
  }

  return {
    ok: true,
    wireContentParts,
    legacyAttachments,
    resourceLinks,
    fallbackText: buildFallbackTextFromContentParts(wireContentParts),
  };
}

export async function prepareDshContentParts(params: {
  readonly api: ElectronDesktopApi;
  readonly nodeId: string;
  readonly sessionId: string;
  readonly isSubagent: boolean;
  readonly contentParts: readonly MetisPromptContentPart[];
}): Promise<
  | {
      readonly ok: true;
      readonly wireContentParts: readonly MetisPromptContentPart[];
      readonly legacyParts: readonly Record<string, unknown>[];
      readonly fallbackText: string;
      readonly receiptByPartIndex: ReadonlyMap<number, string>;
    }
  | { readonly ok: false; readonly error: string }
> {
  const wireContentParts: MetisPromptContentPart[] = [];
  const legacyParts: Record<string, unknown>[] = [];
  const receiptByPartIndex = new Map<number, string>();

  for (let i = 0; i < params.contentParts.length; i += 1) {
    const part = params.contentParts[i]!;
    if (part.type === "image") {
      const mimeType = part.mimeType || "image/png";
      if (part.receiptId) {
        wireContentParts.push({
          type: "image",
          name: part.name || "image.png",
          mimeType,
          receiptId: part.receiptId,
          ...(part.sizeBytes !== undefined ? { sizeBytes: part.sizeBytes } : {}),
          ...(part.width !== undefined ? { width: part.width } : {}),
          ...(part.height !== undefined ? { height: part.height } : {}),
        });
        legacyParts.push({
          type: "image",
          receiptId: part.receiptId,
          mediaType: mimeType,
          ...(part.name ? { name: part.name } : {}),
        });
        receiptByPartIndex.set(i, part.receiptId);
        continue;
      }
      if (!part.dataBase64) {
        return { ok: false, error: "图片数据无效，请重新选择图片" };
      }
      if (!params.isSubagent && params.api.chat?.uploadFile) {
        const uploadRes = await safeInvoke(() =>
          params.api.chat?.uploadFile?.({
            nodeId: params.nodeId,
            sessionId: params.sessionId,
            agentId: params.sessionId,
            data: part.dataBase64!,
            ...(part.name ? { name: part.name } : {}),
          }),
        );
        if (!uploadRes?.ok || !uploadRes.data?.receiptId) {
          return {
            ok: false,
            error: uploadRes?.error?.trim()
              ? formatUserError(uploadRes.error)
              : "上传图片失败",
          };
        }
        const receiptId = uploadRes.data.receiptId;
        wireContentParts.push({
          type: "image",
          name: part.name || "image.png",
          mimeType,
          receiptId,
          ...(part.sizeBytes !== undefined ? { sizeBytes: part.sizeBytes } : {}),
          ...(part.width !== undefined ? { width: part.width } : {}),
          ...(part.height !== undefined ? { height: part.height } : {}),
        });
        legacyParts.push({
          type: "image",
          receiptId,
          mediaType: mimeType,
          ...(part.name ? { name: part.name } : {}),
        });
        receiptByPartIndex.set(i, receiptId);
      } else {
        wireContentParts.push({
          type: "image",
          name: part.name || "image.png",
          mimeType,
          dataBase64: part.dataBase64,
          ...(part.sizeBytes !== undefined ? { sizeBytes: part.sizeBytes } : {}),
          ...(part.width !== undefined ? { width: part.width } : {}),
          ...(part.height !== undefined ? { height: part.height } : {}),
        });
        legacyParts.push({
          type: "image",
          mediaType: mimeType,
          data: part.dataBase64,
          ...(part.name ? { name: part.name } : {}),
        });
      }
    } else if (part.type === "file") {
      if (params.isSubagent) {
        return {
          ok: false,
          error: "子代理暂不支持直接上传非图片文件，请改用图片或工作区文件引用",
        };
      }
      if (part.receiptId) {
        wireContentParts.push({
          type: "file",
          name: part.name || "file",
          mimeType: part.mimeType || "application/octet-stream",
          receiptId: part.receiptId,
          ...(part.sizeBytes !== undefined ? { sizeBytes: part.sizeBytes } : {}),
        });
        legacyParts.push({
          type: "file",
          receiptId: part.receiptId,
        });
        receiptByPartIndex.set(i, part.receiptId);
        continue;
      }
      if (!part.dataBase64) {
        return { ok: false, error: "文件数据无效，请重新选择文件" };
      }
      if (!params.api.chat?.uploadFile) {
        return { ok: false, error: "当前宿主暂不支持文件上传" };
      }
      const uploadRes = await safeInvoke(() =>
        params.api.chat?.uploadFile?.({
          nodeId: params.nodeId,
          sessionId: params.sessionId,
          agentId: params.sessionId,
          data: part.dataBase64!,
          ...(part.name ? { name: part.name } : {}),
        }),
      );
      if (!uploadRes?.ok || !uploadRes.data?.receiptId) {
        return {
          ok: false,
          error: uploadRes?.error?.trim()
            ? formatUserError(uploadRes.error)
            : "上传文件失败",
        };
      }
      const receiptId = uploadRes.data.receiptId;
      wireContentParts.push({
        type: "file",
        name: part.name || "file",
        mimeType: part.mimeType || "application/octet-stream",
        receiptId,
        ...(part.sizeBytes !== undefined ? { sizeBytes: part.sizeBytes } : {}),
      });
      legacyParts.push({
        type: "file",
        receiptId,
      });
      receiptByPartIndex.set(i, receiptId);
    } else {
      wireContentParts.push({ ...part });
    }
  }

  return {
    ok: true,
    wireContentParts,
    legacyParts,
    fallbackText: buildFallbackTextFromContentParts(wireContentParts),
    receiptByPartIndex,
  };
}

function sameCaseInsensitive(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function needsPostCreateModelSelect(
  createdMeta: { readonly model?: string; readonly effort?: string },
  desiredModel?: string,
  desiredEffort?: string,
): boolean {
  const modelAlreadyMatched =
    !desiredModel || sameCaseInsensitive(createdMeta.model, desiredModel);
  const effortAlreadyMatched =
    !desiredEffort || sameCaseInsensitive(createdMeta.effort, desiredEffort);
  return !(modelAlreadyMatched && effortAlreadyMatched);
}

export function createElectronSessionActions(
  deps: ElectronSessionActionDeps,
): ElectronSessionActions {
  const {
    api,
    state,
    emit,
    recordError,
    nodeIdFor,
    resolveWorkspaceId,
    resolveWorkspaceInfo,
    followActive,
    hydrateAndSync,
    acpPoller,
    abortingSessions,
    optimisticRunningUntil,
    onGitRefresh,
    onWorktreeListRefresh,
    onRefreshCommands,
    onActiveSessionTransition,
    onActiveSessionChanged,
    onMessagesMutated,
    onDraftMaterializedForWork,
  } = deps;
  const materializingDrafts = new WeakSet<SessionItem>();
  const runtimeRegistry =
    deps.runtimeRegistry ??
    createDefaultSessionRuntimeRegistry({ api, acpPoller });
  const deleteUndoWindowMs =
    typeof deps.deleteUndoWindowMs === "number" &&
    Number.isFinite(deps.deleteUndoWindowMs) &&
    deps.deleteUndoWindowMs >= 0
      ? Math.floor(deps.deleteUndoWindowMs)
      : DEFAULT_DELETE_UNDO_WINDOW_MS;

  interface PendingDeleteRecord {
    readonly undoId: string;
    readonly sessionId: string;
    readonly nodeId: string;
    readonly title: string;
    readonly descendantIds: readonly string[];
    readonly affectedIds: readonly string[];
    readonly force?: boolean;
    readonly expiresAtMs: number;
    readonly wasActive: boolean;
    readonly previousActiveSessionId: string | null;
    readonly removedSessions: readonly { readonly index: number; readonly session: SessionItem }[];
    readonly removedSubagentChildrenByParent: ReadonlyMap<
      string,
      readonly NonNullable<SessionItem["subagentChildren"]>[number][]
    >;
    readonly adapter: ReturnType<typeof runtimeRegistry.adapterForSession>;
    timer?: ReturnType<typeof setTimeout>;
  }

  let deleteUndoSeq = 0;
  const pendingDeletes = new Map<string, PendingDeleteRecord>();
  const committingDeleteIds = new Set<string>();

  const syncPendingDeleteState = (): void => {
    const ids = new Set<string>(committingDeleteIds);
    let latest: PendingDeleteRecord | undefined;
    for (const rec of pendingDeletes.values()) {
      for (const sid of rec.affectedIds) ids.add(sid);
      latest = rec;
    }
    state.pendingDeleteSessionIds = ids.size > 0 ? Array.from(ids) : [];
    state.lastPendingDelete = latest
      ? {
          undoId: latest.undoId,
          sessionId: latest.sessionId,
          hostId: latest.nodeId,
          title: latest.title,
          affectedSessionIds: [...latest.affectedIds],
          ...(latest.force ? { force: true } : {}),
          expiresAtMs: latest.expiresAtMs,
          wasActive: latest.wasActive,
          previousActiveSessionId: latest.previousActiveSessionId,
        }
      : null;
  };

  const finalizeDeletedSessionArtifacts = (
    nodeId: string,
    affectedSet: ReadonlySet<string>,
  ): void => {
    for (const id of affectedSet) {
      delete state.messagesBySession[id];
      if (state.historyStatusBySession) {
        delete state.historyStatusBySession[id];
      }
      delete state.pendingApprovalsBySession[id];
      delete state.pendingQuestionsBySession[id];
      if (state.queuedMessagesBySession) {
        delete state.queuedMessagesBySession[id];
      }
      if (state.commandsBySessionKey) {
        delete state.commandsBySessionKey[id];
      }
      clearSessionErrorsOnState(state, id, { includeAction: true });
    }
    deps.onSessionsDeleted?.(nodeId, Array.from(affectedSet));
    if (
      state.lastUndoArchive &&
      affectedSet.has(state.lastUndoArchive.sessionId)
    ) {
      state.lastUndoArchive = null;
    }
  };

  const restoreRemovedSessions = (record: PendingDeleteRecord): void => {
    const existingIds = new Set(state.sessions.map((s) => s.id));
    const nextSessions = [...state.sessions];
    const sortedRestores = [...record.removedSessions].sort(
      (a, b) => a.index - b.index,
    );
    for (const { index, session } of sortedRestores) {
      if (existingIds.has(session.id)) continue;
      const clampedIdx = Math.max(0, Math.min(index, nextSessions.length));
      nextSessions.splice(clampedIdx, 0, session);
      existingIds.add(session.id);
    }
    for (let i = 0; i < nextSessions.length; i += 1) {
      const sess = nextSessions[i]!;
      const restoredChildren = record.removedSubagentChildrenByParent.get(sess.id);
      if (!restoredChildren || restoredChildren.length === 0) continue;
      const prevChildren = sess.subagentChildren ?? [];
      const childIds = new Set(prevChildren.map((c) => c.id));
      const merged = [
        ...prevChildren,
        ...restoredChildren.filter((c) => !childIds.has(c.id)),
      ];
      nextSessions[i] = { ...sess, subagentChildren: merged };
    }
    state.sessions = nextSessions;
    if (record.wasActive) {
      state.activeSessionId = record.sessionId;
    }
  };

  const commitPendingDeleteRecord = async (
    record: PendingDeleteRecord,
  ): Promise<{ readonly ok: boolean; readonly code?: string; readonly error?: string }> => {
    if (record.timer !== undefined) {
      clearTimeout(record.timer);
      record.timer = undefined;
    }
    pendingDeletes.delete(record.undoId);
    for (const sid of record.affectedIds) {
      committingDeleteIds.add(sid);
    }
    syncPendingDeleteState();
    emit();

    const res = await record.adapter.deleteTree?.(
      record.nodeId,
      record.sessionId,
      record.descendantIds,
      record.force ? { force: true } : undefined,
    );
    const dataRec =
      res?.data && typeof res.data === "object" && !Array.isArray(res.data)
        ? (res.data as Record<string, unknown>)
        : undefined;
    const code =
      res?.code ??
      (typeof dataRec?.code === "string" ? dataRec.code : undefined);
    const isAlreadyGone = code === "SESSION_NOT_FOUND" || code === "NOT_FOUND";
    const succeeded = Boolean(res?.ok && dataRec?.ok !== false) || isAlreadyGone;

    for (const sid of record.affectedIds) {
      committingDeleteIds.delete(sid);
    }

    if (!succeeded) {
      const rawErr =
        res?.error ??
        (typeof dataRec?.error === "string" ? dataRec.error : undefined);
      restoreRemovedSessions(record);
      syncPendingDeleteState();
      if (code !== "SESSION_BUSY") {
        recordError(res, "删除对话失败");
      }
      emit();
      return {
        ok: false,
        ...(code ? { code } : {}),
        error: rawErr ? formatUserError(rawErr) : "删除对话失败",
      };
    }

    const preStopped = new Set<string>(record.affectedIds);
    const affectedSet = new Set<string>([
      ...record.affectedIds,
      ...extractAffectedSessionIds(dataRec),
    ]);
    const extraStop = Array.from(affectedSet).filter((id) => !preStopped.has(id));
    if (extraStop.length > 0) {
      record.adapter.stopTracking?.(extraStop);
    }
    finalizeDeletedSessionArtifacts(record.nodeId, affectedSet);
    syncPendingDeleteState();
    emit();
    return { ok: true };
  };

  const setSessionActionError = (
    sessionId: string,
    hostId: string | undefined,
    message: string,
    rawError?: unknown,
    code?: string,
  ): void => {
    recordScopedErrorOnState(state, {
      scope: "action",
      hostId,
      sessionId,
      message,
      ...(code ? { code } : {}),
      ...(rawError !== undefined ? { rawError } : {}),
      transient: false,
    });
  };

  const clearSessionAndActionErrors = (sessionId: string): void => {
    const store = getAttachedScopedErrorStore(state);
    if (store) {
      clearSessionErrorsOnState(state, sessionId, { includeAction: true });
    } else {
      state.lastError = null;
      if (state.sessionErrorsBySession?.[sessionId]) {
        delete state.sessionErrorsBySession[sessionId];
      }
    }
  };

  const appendOptimisticCommandReceipt = (
    targetSessionId: string,
    opts: {
      readonly commandName?: string;
      readonly commandArgs?: string;
      readonly commandCategory?: MetisCommandCategory;
      readonly commandLine?: string;
      readonly detail: string;
      readonly status: "success" | "error";
      readonly hostLabel: string;
      readonly cwd?: string;
    },
  ): void => {
    const now = Date.now();
    const list = state.messagesBySession[targetSessionId] ?? [];
    const parsedInv = opts.commandLine
      ? parseSlashCommandInvocation(opts.commandLine, opts.commandCategory)
      : undefined;
    const commandName =
      opts.commandName?.trim().replace(/^\/+/, "") ||
      parsedInv?.commandName ||
      undefined;
    const commandArgs =
      opts.commandArgs?.trim() || parsedInv?.commandArgs || undefined;
    const commandCategory =
      opts.commandCategory ??
      (commandName
        ? classifySlashCommandCategory(commandName)
        : parsedInv?.commandCategory ?? "query");
    const title = commandName ? `/${commandName}` : "命令执行";
    const msg: MessageItem = {
      id: `cmd-opt-${now}-${list.length}`,
      seq: nextSeqFor(list),
      role: "assistant",
      content: opts.detail,
      timestamp: formatClockTime(now),
      createdAt: now,
      receipt: {
        kind: "command",
        decision: opts.status,
        status: opts.status,
        title,
        detail: opts.detail,
        hostLabel: opts.hostLabel,
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        ...(commandName ? { commandName } : {}),
        ...(commandArgs ? { commandArgs } : {}),
        commandCategory,
        ...(opts.commandLine ? { commandLine: opts.commandLine } : {}),
      },
    };
    upsertCommandReceiptMessage(list, msg);
    state.messagesBySession[targetSessionId] = list;
    onMessagesMutated?.(targetSessionId);
  };

  const executeSlashCommandOnSession = async (params: {
    readonly nodeId: string;
    readonly sessionId: string;
    readonly session: SessionItem | undefined;
    readonly parsed: ParsedSlashCommand;
    readonly rawContent: string;
    readonly effectiveLine: string;
    readonly attachments?: ComposerAttachment[];
    readonly mode: "send" | "queue" | "steer";
  }): Promise<SendMessageResult> => {
    const {
      nodeId,
      sessionId,
      session,
      parsed,
      rawContent,
      effectiveLine,
      attachments,
      mode,
    } = params;
    if (!api.commands?.execute) {
      const error = "当前宿主暂不支持统一斜杠命令执行";
      setSessionActionError(sessionId, nodeId, error);
      emit();
      return { ok: false, error };
    }
    const res = await safeInvoke(() =>
      api.commands?.execute({ nodeId, sessionId, line: effectiveLine }),
    );
    if (!res?.ok || !res.data) {
      const error = res?.error?.trim()
        ? formatUserError(res.error)
        : "执行斜杠命令失败";
      setSessionActionError(sessionId, nodeId, error, res?.error, res?.code);
      emit();
      return { ok: false, error };
    }
    const result = res.data;
    if (result.statePatch && session) {
      let patched = false;
      const prevProvider = session.provider;
      const prevModel = session.model;
      if (result.statePatch.permissionMode) {
        session.permissionPreset = result.statePatch.permissionMode;
        patched = true;
      }
      if (result.statePatch.provider && !isAcpProvider(session.provider)) {
        session.provider = result.statePatch.provider;
        patched = true;
      }
      if (result.statePatch.model) {
        const rawModel = result.statePatch.model.trim();
        if (result.statePatch.provider || isAcpProvider(session.provider)) {
          session.model = rawModel;
        } else {
          const parsedArgs =
            result.outcome === "executed" &&
            resolvePlatformCommandName(result.commandName ?? parsed.name) ===
              "model"
              ? parseModelCommandArgs(parsed.args)
              : null;
          if (parsedArgs?.provider) {
            session.provider = parsedArgs.provider;
            session.model = rawModel;
          } else {
            const slashIdx = rawModel.indexOf("/");
            if (slashIdx > 0 && slashIdx < rawModel.length - 1) {
              session.provider = rawModel.slice(0, slashIdx);
              session.model = rawModel.slice(slashIdx + 1);
            } else {
              session.model = rawModel;
            }
          }
        }
        patched = true;
      }
      const modelChanged =
        session.provider !== prevProvider || session.model !== prevModel;
      if (result.statePatch.reasoningEffort) {
        session.effort = result.statePatch.reasoningEffort;
        patched = true;
      } else if (
        result.statePatch.model &&
        modelChanged &&
        session.effort !== undefined
      ) {
        session.effort = undefined;
        patched = true;
      }
      if (patched) emit();
    }
    if (result.outcome === "executed") {
      clearSessionAndActionErrors(sessionId);
      const commandName = result.commandName ?? parsed.name;
      const detail = result.message?.trim() || `已执行 /${commandName}`;
      appendOptimisticCommandReceipt(sessionId, {
        commandName,
        ...(parsed.args ? { commandArgs: parsed.args } : {}),
        commandCategory: classifySlashCommandCategory(commandName),
        commandLine: parsed.line,
        detail,
        status: "success",
        hostLabel: session?.hostName ?? "",
        cwd: session?.cwd,
      });
      emit();
      return { ok: true };
    }
    if (result.outcome === "dispatched") {
      clearSessionAndActionErrors(sessionId);
      const list = state.messagesBySession[sessionId] ?? [];
      const optCandidate: MessageItem = {
        id: `u-${Date.now()}`,
        seq: nextSeqFor(list),
        role: "user",
        content: rawContent,
        ...(attachments ? { attachments } : {}),
        timestamp: formatClockTime(Date.now()),
        createdAt: Date.now(),
        mode,
      };
      const tail = list[list.length - 1];
      const alreadyAppended = Boolean(
        tail &&
          tail.role === "user" &&
          optimisticMatchesAuthoritative(optCandidate, tail),
      );
      if (!alreadyAppended) {
        list.push(optCandidate);
        state.messagesBySession[sessionId] = list;
        onMessagesMutated?.(sessionId);
      }
      if (session && !session.archived) {
        if (!session.title || session.title === DEFAULT_SESSION_TITLE) {
          const titleSeed =
            resolvePlatformCommandName(parsed.name) === "plan" && parsed.args
              ? parsed.args
              : rawContent;
          const optimisticTitle = buildOptimisticSessionTitle(titleSeed);
          if (optimisticTitle) session.title = optimisticTitle;
        }
        session.status = "running";
        abortingSessions?.delete(sessionId);
        optimisticRunningUntil?.set(sessionId, Date.now() + 8_000);
      }
      emit();
      if (isAcpSessionId(sessionId)) {
        acpPoller?.startPolling(nodeId, sessionId);
      } else {
        void followActive(nodeId, sessionId);
      }
      return { ok: true };
    }
    const error =
      result.message?.trim() ||
      (result.outcome === "unmatched"
        ? `未找到命令 /${parsed.rawName}`
        : "执行斜杠命令失败");
    setSessionActionError(sessionId, nodeId, error);
    emit();
    return { ok: false, error };
  };

  const extractAffectedSessionIds = (data: unknown): string[] => {
    if (typeof data !== "object" || data === null) return [];
    const rec = data as Record<string, unknown>;
    if (!Array.isArray(rec.affectedSessionIds)) return [];
    return rec.affectedSessionIds.filter(
      (id): id is string => typeof id === "string" && id.trim().length > 0,
    );
  };

  const actions: ElectronSessionActions = {
    async createSession(
      nodeId,
      workspaceId = "",
      initialDraftGit,
      opts?: CreateSessionOptions,
    ) {
      const host = state.hosts.find((h) => h.id === nodeId) ?? state.hosts[0];
      if (!host) return null;
      if (state.activeSessionId) {
        clearSessionErrorsOnState(state, state.activeSessionId, {
          includeAction: true,
        });
      }
      const trimmed = (workspaceId ?? "").trim();
      const wsInfo = resolveWorkspaceInfo?.(host.id, trimmed);
      const resolvedWsId =
        wsInfo?.id ??
        (trimmed ? resolveWorkspaceId(host.id, trimmed) : undefined);
      const peerSession = state.sessions.find(
        (s) =>
          s.hostId === host.id &&
          !s.archived &&
          !s.isWorktree &&
          ((resolvedWsId && s.workspaceId === resolvedWsId) ||
            (trimmed && (s.project === trimmed || s.cwd === trimmed))),
      );
      const wsEntry = host.workspaceEntries?.find(
        (e) =>
          (resolvedWsId && e.id === resolvedWsId) ||
          (trimmed &&
            (e.id === trimmed || e.project === trimmed || e.cwd === trimmed)),
      );
      const cwd =
        wsInfo?.path ||
        wsEntry?.cwd ||
        (trimmed && isFilesystemPath(trimmed) ? trimmed : "") ||
        peerSession?.cwd ||
        "";
      const project =
        wsInfo?.title ||
        wsEntry?.project ||
        (trimmed
          ? isFilesystemPath(trimmed)
            ? pathBasename(trimmed)
            : trimmed
          : "") ||
        peerSession?.project ||
        host.projects[0] ||
        host.name;
      const cachedGit = cwd
        ? state.gitStatusByCwd[workspaceGitKey(host.id, cwd)]
        : undefined;
      const branch =
        (cachedGit ? formatDisplayBranch(cachedGit) : undefined) ||
        wsEntry?.branch ||
        peerSession?.branch ||
        "";
      const activeMcp = (state.mcpServersByNode[host.id] ?? []).filter(
        (m) => m.status === "connected",
      ).length;
      const prevDraft = state.draftSession;
      const hostRoles = state.rolesByNode?.[host.id] ?? [];
      const initialRoleId = opts?.roleId?.trim()
        ? resolveCanonicalRoleId(opts.roleId.trim())
        : prevDraft?.hostId === host.id && prevDraft.roleId?.trim()
          ? resolveCanonicalRoleId(prevDraft.roleId.trim())
          : hostRoles.length > 0
            ? resolveDefaultRoleId(hostRoles)
            : undefined;
      const matchedRole = findRoleSpecById(hostRoles, initialRoleId);
      const resolvedRoleId = matchedRole?.id ?? initialRoleId;
      const fallbackDefaults = resolveDefaultModelSelection(state, host.id);
      const rolePreset = resolveRolePresetSyncTarget({
        role: matchedRole,
        models: state.modelCatalogByNode[host.id] ?? [],
        activeProvider: fallbackDefaults.provider,
        activeModel: fallbackDefaults.model,
        effortByModel: state.effortByModel,
      });
      const defaults = rolePreset ?? fallbackDefaults;
      const draftId = `draft:${host.id}:${resolvedWsId || wsEntry?.id || project || "default"}`;
      const mainRepoRoot =
        cachedGit?.mainRepoRoot ??
        wsEntry?.mainRepoRoot ??
        (!cachedGit?.isWorktree ? cachedGit?.repoRoot : undefined);
      const draftGit = normalizeDraftGitConfig(initialDraftGit);
      const pendingWorkId: WorkId | undefined =
        opts?.pendingWorkId && opts.pendingWorkId.trim().length > 0
          ? opts.pendingWorkId
          : undefined;
      const initialOnAsk =
        opts?.onAsk ??
        (prevDraft?.hostId === host.id ? prevDraft.onAsk : undefined);

      const draft: SessionItem = {
        id: draftId,
        isDraft: true,
        draftModelOverridden: false,
        ...(pendingWorkId ? { pendingWorkId } : {}),
        ...(resolvedRoleId ? { roleId: resolvedRoleId } : {}),
        ...(matchedRole?.name ? { roleName: matchedRole.name } : {}),
        ...(initialOnAsk ? { onAsk: initialOnAsk } : {}),
        title: "新会话",
        hostId: host.id,
        hostName: host.name,
        isRemote: !host.isLocal,
        project,
        ...(resolvedWsId || wsEntry?.id
          ? { workspaceId: resolvedWsId ?? wsEntry?.id }
          : {}),
        cwd,
        branch,
        ...(cachedGit?.isWorktree !== undefined
          ? { isWorktree: cachedGit.isWorktree }
          : wsEntry?.isWorktree !== undefined
            ? { isWorktree: wsEntry.isWorktree }
            : {}),
        ...(cachedGit?.repoRoot ? { repoRoot: cachedGit.repoRoot } : {}),
        ...(mainRepoRoot ? { mainRepoRoot } : {}),
        draftGit,
        status: "idle",
        unread: false,
        pinned: false,
        archived: false,
        updatedLabel: "草稿",
        ...(defaults.provider ? { provider: defaults.provider } : {}),
        ...(defaults.model ? { model: defaults.model } : {}),
        ...(defaults.effort ? { effort: defaults.effort } : {}),
        permissionPreset:
          prevDraft?.hostId === host.id
            ? (prevDraft.permissionPreset ?? "default")
            : "default",
        telemetry: {
          hostName: host.name,
          branch,
          mcpConnected: activeMcp,
          backgroundJobs: 0,
          tokPerSec: 0,
          cacheHitPct: 0,
          contextPct: 0,
          contextTokens: "",
        },
      };

      if (prevDraft && prevDraft.id !== draftId) {
        delete state.messagesBySession[prevDraft.id];
      }
      if (
        prevDraft?.draftAdditionalDirectories &&
        prevDraft.draftAdditionalDirectories.length > 0
      ) {
        const prevCwd = effectiveDraftCwd(prevDraft) || prevDraft.cwd;
        const nextCwd = effectiveDraftCwd(draft) || draft.cwd;
        if (
          prevDraft.hostId !== host.id ||
          !sameWorkspacePath(prevCwd, nextCwd)
        ) {
          emitInfoToast("已切换工作区，附加参考目录已清空");
        }
      }
      state.draftSession = draft;
      state.activeSessionId = null;
      onActiveSessionChanged?.();
      state.activeWorkspace = {
        hostId: draft.hostId,
        project: draft.project,
        cwd: draft.cwd,
        ...(draftGit.mode === "existing-worktree" && draftGit.worktreePath
          ? { worktreePath: draftGit.worktreePath }
          : {}),
      };
      state.messagesBySession[draftId] = [];
      emit();
      onRefreshCommands?.(draft);
      if (cwd) onGitRefresh?.(host.id, cwd);
      if (
        draftGit.mode === "existing-worktree" &&
        draftGit.worktreePath &&
        !sameWorkspacePath(draftGit.worktreePath, cwd)
      ) {
        onGitRefresh?.(host.id, draftGit.worktreePath);
      }
      return structuredClone(draft);
    },
    async createMaterializedSession(nodeId, workspaceId = "", modelSelection) {
      const host = state.hosts.find((h) => h.id === nodeId) ?? state.hosts[0];
      if (!host) return null;
      const trimmed = (workspaceId ?? "").trim();
      const wsInfo = resolveWorkspaceInfo?.(host.id, trimmed);
      const resolvedWsId =
        wsInfo?.id ??
        (trimmed ? resolveWorkspaceId(host.id, trimmed) : undefined);
      const peerSession = state.sessions.find(
        (s) =>
          s.hostId === host.id &&
          !s.archived &&
          !s.isWorktree &&
          ((resolvedWsId && s.workspaceId === resolvedWsId) ||
            (trimmed && (s.project === trimmed || s.cwd === trimmed))),
      );
      const wsEntry = host.workspaceEntries?.find(
        (e) =>
          (resolvedWsId && e.id === resolvedWsId) ||
          (trimmed &&
            (e.id === trimmed || e.project === trimmed || e.cwd === trimmed)),
      );
      const cwd =
        wsInfo?.path ||
        wsEntry?.cwd ||
        (trimmed && isFilesystemPath(trimmed) ? trimmed : "") ||
        peerSession?.cwd ||
        "";
      const project =
        wsInfo?.title ||
        wsEntry?.project ||
        (trimmed
          ? isFilesystemPath(trimmed)
            ? pathBasename(trimmed)
            : trimmed
          : "") ||
        peerSession?.project ||
        host.projects[0] ||
        host.name;
      const cachedGit = cwd
        ? state.gitStatusByCwd[workspaceGitKey(host.id, cwd)]
        : undefined;
      const branch =
        (cachedGit ? formatDisplayBranch(cachedGit) : undefined) ||
        wsEntry?.branch ||
        peerSession?.branch ||
        "";
      const activeMcp = (state.mcpServersByNode[host.id] ?? []).filter(
        (m) => m.status === "connected",
      ).length;
      const baseDefaults = resolveDefaultModelSelection(state, host.id);
      const selectedProvider = modelSelection?.provider?.trim() || undefined;
      const selectedModel = modelSelection?.model?.trim() || undefined;
      const selectedEffort = modelSelection?.effort?.trim() || undefined;
      const selectedRoleId = modelSelection?.roleId?.trim() || undefined;
      const selectedOnAsk = modelSelection?.onAsk;
      const hostRoles = state.rolesByNode?.[host.id] ?? [];
      const effectiveRoleIdForPreset = selectedRoleId
        ? resolveCanonicalRoleId(selectedRoleId)
        : resolveDefaultRoleId(hostRoles);
      const matchedRole = findRoleSpecById(hostRoles, effectiveRoleIdForPreset);
      const rolePreset =
        !selectedProvider && !selectedModel
          ? resolveRolePresetSyncTarget({
              role: matchedRole,
              models: state.modelCatalogByNode[host.id] ?? [],
              activeProvider: baseDefaults.provider ?? state.activeProvider,
              activeModel: baseDefaults.model,
              effortByModel: state.effortByModel,
            })
          : null;
      const defaults = rolePreset ?? baseDefaults;
      const targetProvider =
        selectedProvider ??
        defaults.provider ??
        (isAcpProvider(state.activeProvider) ? state.activeProvider : undefined);
      const sameAsDefaultProvider =
        !selectedProvider || selectedProvider === defaults.provider;
      const targetModel =
        selectedModel ?? (sameAsDefaultProvider ? defaults.model : undefined);
      const sameAsDefaultModel =
        sameAsDefaultProvider &&
        (!selectedModel || selectedModel === defaults.model);
      const targetEffort =
        selectedEffort ?? (sameAsDefaultModel ? defaults.effort : undefined);
      const effectiveAcpModel =
        targetModel && targetModel !== "default" ? targetModel : undefined;

      const isAcpTarget = isAcpProvider(targetProvider);
      const hasFullDshModel =
        !isAcpTarget && Boolean(targetProvider && targetModel);

      let createdRes: ElectronIpcResult | undefined;
      if (isAcpTarget) {
        const acpCwd =
          cwd.trim() || host.workspaceEntries?.[0]?.cwd?.trim() || "/";
        createdRes = await safeInvoke(() =>
          api.sessions?.create({
            nodeId: host.id,
            provider: targetProvider!,
            cwd: acpCwd,
            ...(effectiveAcpModel ? { model: effectiveAcpModel } : {}),
            ...(targetEffort ? { reasoningEffort: targetEffort } : {}),
            ...(selectedRoleId ? { roleId: selectedRoleId } : {}),
            ...(selectedOnAsk ? { onAsk: selectedOnAsk } : {}),
          }),
        );
      } else {
        const createReq = {
          nodeId: host.id,
          ...(resolvedWsId
            ? { workspaceId: resolvedWsId }
            : cwd && isFilesystemPath(cwd)
              ? { cwd }
              : {}),
          ...(hasFullDshModel
            ? {
                provider: targetProvider!,
                model: targetModel!,
                ...(targetEffort ? { reasoningEffort: targetEffort } : {}),
              }
            : {}),
          ...(selectedRoleId ? { roleId: selectedRoleId } : {}),
          ...(selectedOnAsk ? { onAsk: selectedOnAsk } : {}),
        };
        createdRes = await safeInvoke(() => api.sessions?.create(createReq));
      }

      const realSessionId = createdRes?.ok
        ? extractCreatedSessionId(createdRes.data)
        : undefined;
      if (!createdRes?.ok || !realSessionId || realSessionId.startsWith("draft:")) {
        recordError(createdRes, "创建 Metis 对话失败", {
          scope: "action",
          hostId: host.id,
        });
        return null;
      }

      const createdMeta = extractCreatedSessionSummary(createdRes.data);
      let appliedModel = isAcpTarget
        ? (createdMeta.model ?? effectiveAcpModel)
        : (createdMeta.model ?? (hasFullDshModel ? targetModel : undefined));
      let appliedEffort = createdMeta.effort ?? targetEffort;
      let appliedProvider = createdMeta.provider ?? targetProvider;

      if (isAcpTarget) {
        if (
          (effectiveAcpModel || targetEffort) &&
          needsPostCreateModelSelect(createdMeta, effectiveAcpModel, targetEffort)
        ) {
          const selRes = await safeInvoke(() =>
            api.models?.select({
              nodeId: host.id,
              sessionId: realSessionId,
              provider: targetProvider!,
              ...(effectiveAcpModel ? { model: effectiveAcpModel } : {}),
              ...(targetEffort ? { reasoningEffort: targetEffort } : {}),
            }),
          );
          if (!selRes?.ok) {
            setSessionActionError(
              realSessionId,
              host.id,
              selRes?.error
                ? formatUserError(selRes.error)
                : "应用目标模型失败，已使用引擎当前模型",
            );
            appliedProvider = createdMeta.provider ?? targetProvider;
            appliedModel = createdMeta.model;
            appliedEffort = createdMeta.effort;
          } else {
            const selMeta = extractCreatedSessionSummary(selRes.data);
            appliedModel = selMeta.model ?? effectiveAcpModel ?? createdMeta.model;
            appliedEffort = selMeta.effort ?? targetEffort ?? createdMeta.effort;
          }
        }
      } else if (
        hasFullDshModel &&
        needsPostCreateModelSelect(createdMeta, targetModel, targetEffort)
      ) {
        const selRes = await safeInvoke(() =>
          api.models?.select({
            nodeId: host.id,
            sessionId: realSessionId,
            provider: targetProvider!,
            model: targetModel!,
            ...(targetEffort ? { reasoningEffort: targetEffort } : {}),
          }),
        );
        if (!selRes?.ok) {
          setSessionActionError(
            realSessionId,
            host.id,
            selRes?.error
              ? formatUserError(selRes.error)
              : "应用目标模型失败，已使用引擎当前模型",
          );
          appliedProvider = createdMeta.provider;
          appliedModel = createdMeta.model;
          appliedEffort = createdMeta.effort;
        } else {
          const selMeta = extractCreatedSessionSummary(selRes.data);
          appliedProvider = selMeta.provider ?? targetProvider;
          appliedModel = selMeta.model ?? targetModel;
          appliedEffort = selMeta.effort ?? targetEffort ?? createdMeta.effort;
        }
      }

      const realSession: SessionItem = {
        id: realSessionId,
        title: "Metis",
        hostId: host.id,
        hostName: host.name,
        isRemote: !host.isLocal,
        project,
        ...(resolvedWsId || wsEntry?.id
          ? { workspaceId: resolvedWsId ?? wsEntry?.id }
          : {}),
        cwd,
        branch,
        ...(cachedGit?.isWorktree !== undefined
          ? { isWorktree: cachedGit.isWorktree }
          : wsEntry?.isWorktree !== undefined
            ? { isWorktree: wsEntry.isWorktree }
            : {}),
        ...(cachedGit?.repoRoot ? { repoRoot: cachedGit.repoRoot } : {}),
        ...(createdMeta.additionalDirectories
          ? { additionalDirectories: createdMeta.additionalDirectories }
          : {}),
        ...(createdMeta.mcpServerNames
          ? { mcpServerNames: createdMeta.mcpServerNames }
          : {}),
        ...(createdMeta.roleId ?? selectedRoleId
          ? { roleId: createdMeta.roleId ?? selectedRoleId }
          : {}),
        ...(createdMeta.roleName
          ? { roleName: createdMeta.roleName }
          : selectedRoleId
            ? (() => {
                const hit = (state.rolesByNode?.[host.id] ?? []).find(
                  (r) => r.id === selectedRoleId,
                );
                return hit ? { roleName: hit.name } : {};
              })()
            : {}),
        ...(createdMeta.onAsk ?? selectedOnAsk
          ? { onAsk: createdMeta.onAsk ?? selectedOnAsk }
          : {}),
        ...(createdMeta.delegationDepth !== undefined
          ? { delegationDepth: createdMeta.delegationDepth }
          : {}),
        ...(createdMeta.sessionGrants !== undefined
          ? { sessionGrants: createdMeta.sessionGrants }
          : {}),
        status: "idle",
        unread: false,
        pinned: false,
        archived: false,
        cwdExists: true,
        updatedLabel: "刚刚",
        updatedAtMs: Date.now(),
        ...(isAcpTarget
          ? {
              provider: appliedProvider ?? targetProvider!,
              ...(appliedModel ? { model: appliedModel } : {}),
              ...(appliedEffort ? { effort: appliedEffort } : {}),
              engineLabel: acpDriverIdFromProvider(targetProvider!),
            }
          : appliedProvider && appliedModel
            ? {
                provider: appliedProvider,
                model: appliedModel,
                ...(appliedEffort ? { effort: appliedEffort } : {}),
              }
            : {}),
        permissionPreset: "default",
        telemetry: {
          hostName: host.name,
          branch,
          mcpConnected: activeMcp,
          backgroundJobs: 0,
          tokPerSec: 0,
          cacheHitPct: 0,
          contextPct: 0,
          contextTokens: "",
        },
      };
      const existingIdx = state.sessions.findIndex(
        (s) => s.id === realSessionId,
      );
      if (existingIdx >= 0) {
        state.sessions[existingIdx] = {
          ...state.sessions[existingIdx]!,
          ...realSession,
        };
      } else {
        state.sessions.unshift(realSession);
      }
      if (!state.messagesBySession[realSessionId]) {
        state.messagesBySession[realSessionId] = [];
      }
      emit();
      onRefreshCommands?.(realSession);
      return realSessionId;
    },
    setDraftGitConfig(config) {
      if (!state.draftSession) return;
      const prevCwd =
        effectiveDraftCwd(state.draftSession) || state.draftSession.cwd;
      const next = normalizeDraftGitConfig(config);
      (state.draftSession as { draftGit?: DraftGitConfig }).draftGit = next;
      const nextCwd =
        effectiveDraftCwd(state.draftSession) || state.draftSession.cwd;
      if (
        state.draftSession.draftAdditionalDirectories &&
        state.draftSession.draftAdditionalDirectories.length > 0 &&
        prevCwd &&
        nextCwd &&
        !sameWorkspacePath(prevCwd, nextCwd)
      ) {
        state.draftSession.draftAdditionalDirectories = undefined;
        emitInfoToast("已切换工作区目录，附加参考目录已清空");
      }
      state.activeWorkspace = {
        hostId: state.draftSession.hostId,
        project: state.draftSession.project,
        cwd: state.draftSession.cwd,
        ...(next.mode === "existing-worktree" && next.worktreePath
          ? { worktreePath: next.worktreePath }
          : {}),
      };
      emit();
      onRefreshCommands?.(state.draftSession);
      if (
        next.mode === "existing-worktree" &&
        next.worktreePath &&
        !sameWorkspacePath(next.worktreePath, state.draftSession.cwd)
      ) {
        onGitRefresh?.(state.draftSession.hostId, next.worktreePath);
      }
    },
    setDraftAdditionalDirectories(sessionId, dirs) {
      const draft = state.draftSession;
      if (!draft || draft.id !== sessionId) return;
      const primaryCwd = effectiveDraftCwd(draft) || draft.cwd;
      const normalized = normalizeAdditionalDirectories(dirs, primaryCwd);
      draft.draftAdditionalDirectories =
        normalized.length > 0 ? normalized : undefined;
      emit();
    },
    setDraftRole(sessionId, roleId) {
      const draft = state.draftSession;
      if (!draft || draft.id !== sessionId) return;
      const trimmed = roleId.trim();
      if (!trimmed) return;
      const canonical = resolveCanonicalRoleId(trimmed);
      const hostRoles = state.rolesByNode?.[draft.hostId] ?? [];
      const matched = findRoleSpecById(hostRoles, canonical);
      draft.roleId = matched?.id ?? canonical;
      draft.roleName = matched?.name ?? trimmed;
      draft.draftModelOverridden = false;
      const fallbackDefaults = resolveDefaultModelSelection(state, draft.hostId);
      const rolePreset = resolveRolePresetSyncTarget({
        role: matched,
        models: state.modelCatalogByNode[draft.hostId] ?? [],
        activeProvider: fallbackDefaults.provider,
        activeModel: fallbackDefaults.model,
        effortByModel: state.effortByModel,
      });
      const nextTarget = rolePreset ?? fallbackDefaults;
      let modelChanged = false;
      if (
        (nextTarget.provider || nextTarget.model) &&
        (draft.provider !== nextTarget.provider ||
          draft.model !== nextTarget.model ||
          draft.effort !== nextTarget.effort)
      ) {
        draft.provider = nextTarget.provider;
        draft.model = nextTarget.model;
        draft.effort = nextTarget.effort;
        modelChanged = true;
        if (
          draft.draftAdditionalDirectories &&
          draft.draftAdditionalDirectories.length > 0
        ) {
          const nextCaps = resolveSessionRuntimeCapabilities(
            draft,
            state.externalEnginesByNode?.[draft.hostId],
            state.runtimeEnginesByNode?.[draft.hostId],
          );
          if (nextCaps.supportsAdditionalDirectories !== true) {
            draft.draftAdditionalDirectories = undefined;
            emitInfoToast("当前引擎不支持附加参考目录，已自动清空");
          }
        }
      }
      emit();
      if (modelChanged) {
        onRefreshCommands?.(draft);
      }
    },
    setDraftPendingWorkId(sessionId, workId) {
      const draft = state.draftSession;
      if (!draft || draft.id !== sessionId) return;
      if (workId && workId.trim()) {
        state.draftSession = { ...draft, pendingWorkId: workId.trim() as WorkId };
      } else {
        const { pendingWorkId: _drop, ...rest } = draft;
        state.draftSession = rest;
      }
      emit();
    },
    async renameSession(sessionId, title) {
      const nodeId = nodeIdFor(sessionId);
      if (!nodeId || !title.trim()) return;
      const res = await safeInvoke(() =>
        api.sessions?.rename({ nodeId, sessionId, title: title.trim() }),
      );
      if (!res?.ok) {
        recordError(res, "重命名会话失败");
        return;
      }
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) {
        target.title = title.trim();
        emit();
      }
    },
    async toggleArchiveSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) return;
      if (target.archived) await actions.restoreSession(sessionId);
      else await actions.archiveSession(sessionId, { force: true });
    },
    async archiveSession(sessionId, opts) {
      const nodeId = nodeIdFor(sessionId);
      if (!nodeId) return { ok: false };
      const target = state.sessions.find((s) => s.id === sessionId);
      const effectiveNodeId = target?.hostId ?? nodeId;
      const adapter = runtimeRegistry.adapterForSession(sessionId, target);
      const descendantIds = collectSubagentDescendantIds(
        state.sessions,
        sessionId,
      );
      const rootBusy = isBusySessionStatus(target?.status);
      const subtreeBusy = isSubtreeBusy(state.sessions, sessionId);
      const hasBusyDescendant = !rootBusy && subtreeBusy;
      if (!opts?.force && (hasBusyDescendant || (adapter.id !== "dsh" && rootBusy))) {
        return { ok: false, requiresConfirm: true };
      }

      const { result: archiveRes, archivedDescendantIds } =
        await adapter.archiveTree(effectiveNodeId, sessionId, descendantIds, opts);
      const dataRec =
        archiveRes?.data &&
        typeof archiveRes.data === "object" &&
        !Array.isArray(archiveRes.data)
          ? (archiveRes.data as Record<string, unknown>)
          : undefined;
      if (!archiveRes?.ok || dataRec?.ok === false) {
        const errCode =
          archiveRes?.code ??
          (typeof dataRec?.code === "string" ? dataRec.code : undefined);
        if (
          !opts?.force &&
          (errCode === "SESSION_BUSY" ||
            errCode === "workspace/session-active" ||
            archiveRes?.error?.includes("session-active"))
        ) {
          return { ok: false, requiresConfirm: true };
        }
        recordError(
          archiveRes,
          adapter.id === "dsh" ? "归档会话失败" : "归档外部引擎会话失败",
        );
        return { ok: false };
      }

      const resSession =
        dataRec &&
        typeof dataRec.session === "object" &&
        dataRec.session !== null
          ? (dataRec.session as Record<string, unknown>)
          : undefined;
      const archivedAtMs =
        typeof resSession?.archivedAtMs === "number" &&
        Number.isFinite(resSession.archivedAtMs)
          ? resSession.archivedAtMs
          : Date.now();
      const preStoppedIds = new Set<string>([sessionId, ...descendantIds]);
      const affectedSet = new Set<string>([
        sessionId,
        ...archivedDescendantIds,
        ...extractAffectedSessionIds(dataRec),
      ]);
      const extraToStop = Array.from(affectedSet).filter(
        (id) => !preStoppedIds.has(id),
      );
      if (extraToStop.length > 0) {
        adapter.stopTracking?.(extraToStop);
      }

      const prevActiveId = state.activeSessionId;
      const prevSessions = [...state.sessions];
      for (const s of state.sessions) {
        if (!affectedSet.has(s.id)) continue;
        const mutable = s as MutableSessionArchiveFields;
        mutable.archived = true;
        mutable.status = "archived";
        mutable.archivedAtMs = archivedAtMs;
        if (s.telemetry) {
          (s.telemetry as { backgroundJobs: number }).backgroundJobs = 0;
        }
      }
      for (const id of affectedSet) {
        delete state.pendingApprovalsBySession[id];
        delete state.pendingQuestionsBySession[id];
        if (state.queuedMessagesBySession) {
          delete state.queuedMessagesBySession[id];
        }
      }
      const undoId = `undo-${Date.now()}`;
      if (target) {
        state.lastUndoArchive = {
          undoId,
          sessionId,
          title: target.title,
          wasActive: Boolean(prevActiveId && affectedSet.has(prevActiveId)),
          previousActiveSessionId: prevActiveId,
        };
      }
      const transition = reconcileActiveSession(state, {
        affectedSessionIds: affectedSet,
        prevSessions,
      });
      if (transition.changed && transition.nextActiveSession) {
        clearSessionUnreadOnSelect(state.sessions, transition.nextActiveSession);
      }
      emit();
      if (transition.changed) {
        if (onActiveSessionTransition) {
          onActiveSessionTransition(transition);
        } else {
          if (
            transition.previousActiveId &&
            !affectedSet.has(transition.previousActiveId)
          ) {
            const prevAdapter = runtimeRegistry.adapterForSession(
              transition.previousActiveId,
              transition.previousActiveSession ?? undefined,
            );
            if (prevAdapter.stopTracking) {
              prevAdapter.stopTracking([transition.previousActiveId]);
            } else {
              void safeInvoke(() =>
                api.sessions?.unfollow?.({
                  nodeId:
                    transition.previousActiveSession?.hostId ?? effectiveNodeId,
                  sessionId: transition.previousActiveId!,
                }),
              );
            }
          } else if (
            transition.previousActiveId &&
            adapter.id === "dsh"
          ) {
            void safeInvoke(() =>
              api.sessions?.unfollow?.({
                nodeId:
                  transition.previousActiveSession?.hostId ?? effectiveNodeId,
                sessionId: transition.previousActiveId!,
              }),
            );
          }
          const next = transition.nextActiveSession;
          if (next) {
            void followActive(next.hostId, next.id);
            if (next.hostId && next.cwd) {
              onGitRefresh?.(next.hostId, next.cwd, next.id);
            }
          }
        }
      }
      return { ok: true, undoId };
    },
    async restoreSession(sessionId) {
      const initialTarget = state.sessions.find((s) => s.id === sessionId);
      const rootTarget =
        findHighestArchivedAncestor(state.sessions, sessionId) ?? initialTarget;
      const rootId = rootTarget?.id ?? sessionId;
      const nodeId = rootTarget?.hostId ?? nodeIdFor(rootId) ?? nodeIdFor(sessionId);
      if (!nodeId) {
        return {
          ok: false,
          code: "SESSION_NOT_FOUND",
          error: "未找到对应会话或主机节点",
        };
      }
      const adapter = runtimeRegistry.adapterForSession(rootId, rootTarget);
      const descendantIds = collectSubagentDescendantIds(state.sessions, rootId);
      const { result: res, restoredDescendantIds } = await adapter.restoreTree(
        nodeId,
        rootId,
        descendantIds,
      );
      const dataRec =
        res?.data && typeof res.data === "object" && !Array.isArray(res.data)
          ? (res.data as Record<string, unknown>)
          : undefined;
      if (!res?.ok || dataRec?.ok === false) {
        const code =
          res?.code ??
          (typeof dataRec?.code === "string" ? dataRec.code : undefined);
        const rawErr =
          res?.error ??
          (typeof dataRec?.error === "string" ? dataRec.error : undefined);
        if (code === "CWD_MISSING") {
          if (rootTarget) {
            (rootTarget as MutableSessionArchiveFields).cwdExists = false;
            emit();
          }
          const errMsg = rawErr || "原目录或 Worktree 已不存在，无法恢复";
          return { ok: false, code: "CWD_MISSING", error: errMsg };
        }
        const fallbackMsg =
          adapter.id === "dsh" ? "恢复会话失败" : "恢复外部引擎会话失败";
        recordError(res, fallbackMsg);
        return {
          ok: false,
          ...(code ? { code } : {}),
          error: rawErr ? formatUserError(rawErr) : fallbackMsg,
        };
      }

      const affectedSet = new Set<string>([
        rootId,
        ...restoredDescendantIds,
        ...extractAffectedSessionIds(dataRec),
      ]);
      const matchingUndo =
        state.lastUndoArchive &&
        (state.lastUndoArchive.sessionId === rootId ||
          state.lastUndoArchive.sessionId === sessionId)
          ? state.lastUndoArchive
          : null;
      const shouldActivate =
        Boolean(matchingUndo?.wasActive) ||
        (state.activeSessionId === null && !state.draftSession);
      const nowMs = Date.now();
      for (const s of state.sessions) {
        if (!affectedSet.has(s.id)) continue;
        const mutable = s as MutableSessionArchiveFields;
        mutable.archived = false;
        mutable.status = "idle";
        mutable.archivedAtMs = undefined;
        if (adapter.id !== "dsh") {
          mutable.cwdExists = true;
          mutable.updatedAtMs = nowMs;
        }
      }
      if (matchingUndo) {
        state.lastUndoArchive = null;
      }
      const activateTarget =
        (matchingUndo?.previousActiveSessionId &&
        affectedSet.has(matchingUndo.previousActiveSessionId)
          ? state.sessions.find(
              (s) => s.id === matchingUndo.previousActiveSessionId,
            )
          : undefined) ??
        initialTarget ??
        rootTarget;
      if (activateTarget && shouldActivate) {
        if (state.draftSession) {
          delete state.messagesBySession[state.draftSession.id];
          state.draftSession = null;
        }
        state.activeSessionId = activateTarget.id;
        clearSessionUnreadOnSelect(state.sessions, activateTarget);
        emit();
        await followActive(activateTarget.hostId, activateTarget.id);
        if (activateTarget.hostId && activateTarget.cwd) {
          onGitRefresh?.(
            activateTarget.hostId,
            activateTarget.cwd,
            activateTarget.id,
          );
        }
        return { ok: true };
      }
      emit();
      return { ok: true };
    },
    async deleteSession(sessionId, opts) {
      const target = state.sessions.find((s) => s.id === sessionId);
      const adapter = runtimeRegistry.adapterForSession(sessionId, target);
      if (!adapter.capabilities.canDelete || !adapter.deleteTree) {
        return {
          ok: false,
          code: "UNSUPPORTED",
          error: "当前会话引擎暂不支持删除对话",
        };
      }
      const nodeId = target?.hostId ?? nodeIdFor(sessionId);
      if (!nodeId) {
        return {
          ok: false,
          code: "SESSION_NOT_FOUND",
          error: "未找到对应会话或主机节点",
        };
      }
      const descendantIds = collectSubagentDescendantIds(
        state.sessions,
        sessionId,
      );
      if (!opts?.force && isSubtreeBusy(state.sessions, sessionId)) {
        return {
          ok: false,
          code: "SESSION_BUSY",
          requiresConfirm: true,
          error: "会话正在运行，请先停止或确认删除",
        };
      }

      if (opts?.immediate === true) {
        const res = await adapter.deleteTree(
          nodeId,
          sessionId,
          descendantIds,
          opts,
        );
        const dataRec =
          res?.data && typeof res.data === "object" && !Array.isArray(res.data)
            ? (res.data as Record<string, unknown>)
            : undefined;
        if (!res?.ok || dataRec?.ok === false) {
          const code =
            res?.code ??
            (typeof dataRec?.code === "string" ? dataRec.code : undefined);
          const rawErr =
            res?.error ??
            (typeof dataRec?.error === "string" ? dataRec.error : undefined);
          if (code !== "SESSION_BUSY") {
            recordError(res, "删除对话失败");
          }
          return {
            ok: false,
            ...(code ? { code } : {}),
            error: rawErr ? formatUserError(rawErr) : "删除对话失败",
          };
        }
        const preStoppedDeleteIds = new Set<string>([sessionId, ...descendantIds]);
        const affectedSet = new Set<string>([
          sessionId,
          ...descendantIds,
          ...extractAffectedSessionIds(dataRec),
        ]);
        const extraDeleteStop = Array.from(affectedSet).filter(
          (id) => !preStoppedDeleteIds.has(id),
        );
        if (extraDeleteStop.length > 0) {
          adapter.stopTracking?.(extraDeleteStop);
        }
        const prevSessions = [...state.sessions];
        state.sessions = state.sessions
          .filter((s) => !affectedSet.has(s.id))
          .map((s) => {
            if (!s.subagentChildren?.some((c) => affectedSet.has(c.id))) {
              return s;
            }
            return {
              ...s,
              subagentChildren: s.subagentChildren.filter(
                (c) => !affectedSet.has(c.id),
              ),
            };
          });
        finalizeDeletedSessionArtifacts(nodeId, affectedSet);
        const transition = reconcileActiveSession(state, {
          affectedSessionIds: affectedSet,
          prevSessions,
        });
        if (transition.changed && transition.nextActiveSession) {
          clearSessionUnreadOnSelect(state.sessions, transition.nextActiveSession);
        }
        emit();
        if (transition.changed) {
          if (onActiveSessionTransition) {
            onActiveSessionTransition(transition);
          } else {
            const next = transition.nextActiveSession;
            if (next) {
              void followActive(next.hostId, next.id);
              if (next.hostId && next.cwd) {
                onGitRefresh?.(next.hostId, next.cwd, next.id);
              }
            }
          }
        }
        return { ok: true };
      }

      // 5-second undoable soft-delete: hide immediately from state & switch smoothly;
      // commit backend deletion when the undo timer expires or on window unload.
      const affectedIds = [sessionId, ...descendantIds];
      const affectedSet = new Set<string>(affectedIds);
      const prevSessions = [...state.sessions];
      const forceStopRunning = Boolean(
        opts?.force && isSubtreeBusy(state.sessions, sessionId),
      );
      const removedSessions: Array<{ readonly index: number; readonly session: SessionItem }> = [];
      const removedSubagentChildrenByParent = new Map<
        string,
        readonly NonNullable<SessionItem["subagentChildren"]>[number][]
      >();

      prevSessions.forEach((sess, index) => {
        if (affectedSet.has(sess.id)) {
          const isBusy =
            sess.status === "running" ||
            sess.status === "approval" ||
            sess.status === "question";
          if (forceStopRunning && isBusy) {
            const sessAdapter = runtimeRegistry.adapterForSession(sess.id, sess);
            void sessAdapter.stopSession(sess.hostId || nodeId, sess.id, sess);
            delete state.pendingApprovalsBySession[sess.id];
            delete state.pendingQuestionsBySession[sess.id];
            removedSessions.push({
              index,
              session: { ...sess, status: "idle" },
            });
          } else {
            removedSessions.push({ index, session: sess });
          }
        } else if (sess.subagentChildren?.some((c) => affectedSet.has(c.id))) {
          removedSubagentChildrenByParent.set(
            sess.id,
            sess.subagentChildren.filter((c) => affectedSet.has(c.id)),
          );
        }
      });

      const previousActiveSessionId = state.activeSessionId;
      const wasActive = Boolean(
        previousActiveSessionId && affectedSet.has(previousActiveSessionId),
      );

      state.sessions = prevSessions
        .filter((s) => !affectedSet.has(s.id))
        .map((s) => {
          if (!s.subagentChildren?.some((c) => affectedSet.has(c.id))) {
            return s;
          }
          return {
            ...s,
            subagentChildren: s.subagentChildren.filter(
              (c) => !affectedSet.has(c.id),
            ),
          };
        });

      const transition = reconcileActiveSession(state, {
        affectedSessionIds: affectedSet,
        prevSessions,
      });
      if (transition.changed && transition.nextActiveSession) {
        clearSessionUnreadOnSelect(state.sessions, transition.nextActiveSession);
      }

      deleteUndoSeq += 1;
      const undoId = `del-${Date.now()}-${deleteUndoSeq}`;
      const record: PendingDeleteRecord = {
        undoId,
        sessionId,
        nodeId,
        title: target?.title || "未命名对话",
        descendantIds,
        affectedIds,
        ...(opts?.force ? { force: true } : {}),
        expiresAtMs: Date.now() + deleteUndoWindowMs,
        wasActive,
        previousActiveSessionId,
        removedSessions,
        removedSubagentChildrenByParent,
        adapter,
      };
      pendingDeletes.set(undoId, record);
      record.timer = setTimeout(() => {
        void commitPendingDeleteRecord(record);
      }, deleteUndoWindowMs);
      record.timer.unref?.();

      syncPendingDeleteState();
      emit();

      if (transition.changed) {
        if (onActiveSessionTransition) {
          onActiveSessionTransition(transition);
        } else {
          const next = transition.nextActiveSession;
          if (next) {
            void followActive(next.hostId, next.id);
            if (next.hostId && next.cwd) {
              onGitRefresh?.(next.hostId, next.cwd, next.id);
            }
          }
        }
      }

      return { ok: true, undoId };
    },
    async undoDeleteSession(undoId) {
      const targetUndoId = undoId ?? state.lastPendingDelete?.undoId;
      if (!targetUndoId) return false;
      const record = pendingDeletes.get(targetUndoId);
      if (!record) return false;
      if (record.timer !== undefined) {
        clearTimeout(record.timer);
        record.timer = undefined;
      }
      pendingDeletes.delete(targetUndoId);
      restoreRemovedSessions(record);
      syncPendingDeleteState();
      emit();
      if (record.wasActive) {
        onActiveSessionChanged?.();
        const restored = state.sessions.find((s) => s.id === record.sessionId);
        if (restored) {
          void followActive(restored.hostId, restored.id);
          if (restored.hostId && restored.cwd) {
            onGitRefresh?.(restored.hostId, restored.cwd, restored.id);
          }
        }
      }
      return true;
    },
    async flushPendingDeletes() {
      const active = Array.from(pendingDeletes.values());
      if (active.length === 0) return;
      for (const record of active) {
        if (record.timer !== undefined) {
          clearTimeout(record.timer);
          record.timer = undefined;
        }
      }
      await Promise.all(active.map((record) => commitPendingDeleteRecord(record)));
    },
    async undoArchiveSession() {
      const sid = state.lastUndoArchive?.sessionId;
      if (!sid) return;
      await actions.restoreSession(sid);
    },
    async togglePinSession(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) return;
      const nextPinned = !target.pinned;
      const res = await safeInvoke(() =>
        api.sessions?.pin({
          nodeId: target.hostId,
          sessionId,
          pinned: nextPinned,
        }),
      );
      if (!res?.ok) {
        recordError(res, "置顶操作失败");
        return;
      }
      target.pinned = nextPinned;
      emit();
    },
    async reorderSessionInWorkspace(workspaceId, fromSessionId, toSessionId) {
      const nodeId = nodeIdFor(fromSessionId);
      if (!nodeId || fromSessionId === toSessionId) return;
      const realWsId =
        resolveWorkspaceId(nodeId, workspaceId) ??
        state.sessions.find((s) => s.id === fromSessionId)?.workspaceId ??
        workspaceId;
      const res = await safeInvoke(() =>
        api.sessions?.reorder({
          nodeId,
          workspaceId: realWsId,
          sessionId: fromSessionId,
          beforeSessionId: toSessionId,
        }),
      );
      if (!res?.ok) {
        recordError(res, "调整会话排序失败");
        return;
      }
      await hydrateAndSync(nodeId);
    },
    async forkSession(sessionId, opts) {
      const nodeId = nodeIdFor(sessionId);
      if (!nodeId) return null;
      const forkPayload = {
        nodeId,
        sessionId,
        ...(opts?.atSeq !== undefined ? { atSeq: opts.atSeq } : {}),
        ...(opts?.cursorId ? { cursorId: opts.cursorId } : {}),
        ...(opts?.title ? { title: opts.title } : {}),
      };
      const res: ElectronIpcResult<unknown> | undefined = api.runtime?.sessionFork
        ? await safeInvoke(() => api.runtime?.sessionFork?.(forkPayload))
        : await safeInvoke(() => api.sessions?.fork(forkPayload));
      if (!res?.ok) {
        recordError(res, "分叉会话失败", {
          scope: "action",
          hostId: nodeId,
          sessionId,
        });
        return null;
      }
      const rawData =
        res.data && typeof res.data === "object" && !Array.isArray(res.data)
          ? (res.data as Record<string, unknown>)
          : undefined;
      if (rawData && rawData.ok === false) {
        const msg =
          typeof rawData.message === "string" && rawData.message.trim()
            ? rawData.message.trim()
            : "当前引擎暂不支持分叉会话";
        setSessionActionError(sessionId, nodeId, msg, rawData.message);
        emit();
        return null;
      }
      await hydrateAndSync(nodeId);
      const newId = extractCreatedSessionId(res.data);
      const created = newId
        ? (state.sessions.find((s) => s.id === newId) ?? null)
        : null;
      if (created) {
        if (!created.forkedFromSessionId) {
          created.forkedFromSessionId =
            typeof rawData?.forkedFromSessionId === "string" &&
            rawData.forkedFromSessionId.trim()
              ? rawData.forkedFromSessionId.trim()
              : sessionId;
        }
        if (
          created.forkedAtSeq === undefined &&
          typeof rawData?.forkedAtSeq === "number" &&
          Number.isFinite(rawData.forkedAtSeq)
        ) {
          created.forkedAtSeq = rawData.forkedAtSeq;
        } else if (
          created.forkedAtSeq === undefined &&
          opts?.atSeq !== undefined
        ) {
          created.forkedAtSeq = opts.atSeq;
        }
        if (!created.forkedAtCursorId) {
          const cursor =
            (typeof rawData?.forkedAtCursorId === "string" &&
              rawData.forkedAtCursorId.trim()) ||
            opts?.cursorId;
          if (cursor) created.forkedAtCursorId = cursor;
        }
        if (state.draftSession) {
          delete state.messagesBySession[state.draftSession.id];
          state.draftSession = null;
        }
        state.activeSessionId = created.id;
        emit();
        await followActive(nodeId, created.id);
      }
      return created ? structuredClone(created) : null;
    },
    async rewindSession(sessionId, opts): Promise<HostSessionRewindResponse> {
      const nodeId = nodeIdFor(sessionId);
      if (!nodeId) {
        const message = "无法确定目标宿主节点";
        setSessionActionError(sessionId, undefined, message);
        emit();
        return { ok: false, supported: false, sessionId, message };
      }
      if (!api.runtime?.sessionRewind) {
        const message = "当前宿主暂不支持会话回退";
        setSessionActionError(sessionId, nodeId, message);
        emit();
        return { ok: false, supported: false, sessionId, message };
      }
      const res = await safeInvoke(() =>
        api.runtime?.sessionRewind?.({
          nodeId,
          sessionId,
          ...(opts?.cursorId ? { cursorId: opts.cursorId } : {}),
          ...(opts?.messageId ? { messageId: opts.messageId } : {}),
        }),
      );
      if (!res?.ok || !res.data) {
        const isBusy =
          res?.code === "SESSION_BUSY" ||
          (res?.error ? /\b409\b|SESSION_BUSY/i.test(res.error) : false);
        const message = isBusy
          ? "会话正在运行中，请先停止后再回退"
          : res?.error?.trim()
            ? formatUserError(res.error)
            : "回退会话失败";
        const supported =
          res?.code !== "UNSUPPORTED_OPERATION" &&
          res?.code !== "UNSUPPORTED_METHOD";
        setSessionActionError(sessionId, nodeId, message, res?.error, res?.code);
        emit();
        return { ok: false, supported, sessionId, message };
      }
      const data = res.data;
      if (!data.ok) {
        const message = data.message?.trim() || "回退会话失败";
        setSessionActionError(sessionId, nodeId, message, data.message);
        emit();
        return data;
      }

      clearSessionAndActionErrors(sessionId);
      const shouldResumePolling =
        acpPoller?.isPolling?.(sessionId) === true ||
        state.activeSessionId === sessionId;
      await deps.onInvalidateSessionHistoryCache?.(nodeId, sessionId);
      acpPoller?.resetSession?.(sessionId);
      state.messagesBySession[sessionId] = [];
      delete state.pendingApprovalsBySession[sessionId];
      delete state.pendingQuestionsBySession[sessionId];
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) {
        target.plan = null;
        target.activeCompaction = null;
        if (data.cursorId) {
          target.latestCursorId = data.cursorId;
        } else if (data.session?.latestCursorId) {
          target.latestCursorId = data.session.latestCursorId;
        } else {
          delete target.latestCursorId;
        }
        const normalizedOpts = normalizeAcpConfigOptions(
          data.configOptions ?? data.session?.configOptions,
        );
        if (normalizedOpts !== undefined) {
          target.configOptions = normalizedOpts;
        }
        if (
          data.session?.lastSeq !== undefined &&
          Number.isFinite(data.session.lastSeq)
        ) {
          (target as { lastSeq?: number }).lastSeq = data.session.lastSeq;
        }
      }
      onMessagesMutated?.(sessionId);
      emit();

      if (isAcpSessionId(sessionId) || isAcpProvider(target?.provider)) {
        await acpPoller?.pollOnce(nodeId, sessionId);
        if (
          shouldResumePolling &&
          state.activeSessionId === sessionId &&
          !target?.archived
        ) {
          acpPoller?.startPolling(nodeId, sessionId);
        }
      } else {
        await followActive(nodeId, sessionId);
      }
      if (data.rewindsFiles && target?.cwd) {
        onGitRefresh?.(nodeId, target.cwd, sessionId);
      }
      return data;
    },
    async stopRun(sessionId) {
      await actions.stopSession(sessionId);
    },
    async stopSession(sessionId) {
      if (state.draftSession?.id === sessionId) return;
      const nodeId = nodeIdFor(sessionId);
      if (!nodeId) return;

      abortingSessions?.set(sessionId, Date.now() + 15_000);
      optimisticRunningUntil?.delete(sessionId);

      const queuedMap =
        state.queuedMessagesBySession ??
        ((
          state as {
            queuedMessagesBySession?: Record<
              string,
              readonly QueuedMessageItem[]
            >;
          }
        ).queuedMessagesBySession = {});
      const existingQueue = queuedMap[sessionId] ?? [];
      const backendQueueItemIds = existingQueue
        .map((item) => item.id)
        .filter((id) => Boolean(id) && !id.startsWith("opt-"));

      delete state.pendingApprovalsBySession[sessionId];
      delete state.pendingQuestionsBySession[sessionId];
      markStepEnded(state, sessionId);
      onMessagesMutated?.(sessionId);
      queuedMap[sessionId] = [];
      const target = state.sessions.find((s) => s.id === sessionId);
      const prevStatus = target?.status;
      if (
        target &&
        (target.status === "running" ||
          target.status === "approval" ||
          target.status === "question")
      ) {
        target.status = "idle";
      }
      if (target) target.queuedCount = 0;
      emit();

      const adapter = runtimeRegistry.adapterForSession(sessionId, target);
      if (
        adapter.capabilities.canQueue &&
        backendQueueItemIds.length > 0 &&
        api.sessions?.updateQueue
      ) {
        await Promise.allSettled(
          backendQueueItemIds.map((itemId) =>
            safeInvoke(() =>
              api.sessions?.updateQueue?.({
                nodeId,
                sessionId,
                itemId,
                action: { kind: "remove" },
              }),
            ),
          ),
        );
      }

      const res = await adapter.stopSession(nodeId, sessionId, target);
      if (!res?.ok) {
        if (res?.code === "SUBAGENT_NOT_CANCELLABLE") {
          abortingSessions?.delete(sessionId);
          if (target && prevStatus) {
            target.status = prevStatus;
            emit();
          }
          if (
            adapter.id === "acp" &&
            (prevStatus === "running" || prevStatus === "approval")
          ) {
            acpPoller?.startPolling(nodeId, sessionId);
          }
        }
        recordError(
          res,
          adapter.id === "dsh" ? "停止运行失败" : "停止外部引擎会话失败",
        );
        return;
      }
    },
    async removeQueuedMessage(sessionId, itemId) {
      const queuedMap =
        state.queuedMessagesBySession ??
        ((
          state as {
            queuedMessagesBySession?: Record<
              string,
              readonly QueuedMessageItem[]
            >;
          }
        ).queuedMessagesBySession = {});
      const prev = queuedMap[sessionId] ?? [];
      const next = prev.filter((item) => item.id !== itemId);
      queuedMap[sessionId] = next;
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) target.queuedCount = next.length;
      emit();

      if (itemId.startsWith("opt-")) return;
      const nodeId = nodeIdFor(sessionId);
      if (!nodeId || !api.sessions?.updateQueue) return;

      const res = await safeInvoke(() =>
        api.sessions?.updateQueue?.({
          nodeId,
          sessionId,
          itemId,
          action: { kind: "remove" },
        }),
      );
      if (!res?.ok) {
        const code = res?.code ?? "";
        const err = res?.error ?? "";
        if (
          code.includes("queue-item-not-found") ||
          err.includes("queue-item-not-found") ||
          err.includes("no longer pending")
        ) {
          return;
        }
        queuedMap[sessionId] = prev;
        if (target) target.queuedCount = prev.length;
        recordError(res, "移除排队消息失败");
      }
    },
    async resumeQueuedMessages(sessionId) {
      const queuedMap = state.queuedMessagesBySession ?? {};
      const queued = queuedMap[sessionId] ?? [];
      const target = state.sessions.find((s) => s.id === sessionId);
      const prevPaused = target?.queuePaused;
      const prevReason = target?.queuePausedReason;
      if (target) {
        target.queuePaused = false;
        target.queuePausedReason = undefined;
      }
      emit();

      const nodeId = nodeIdFor(sessionId);
      if (!nodeId || !api.sessions?.updateQueue) return;
      const headItemId = queued[0]?.id ?? "";
      const res = await safeInvoke(() =>
        api.sessions?.updateQueue?.({
          nodeId,
          sessionId,
          itemId: headItemId,
          action: { kind: "resume_queue" },
        }),
      );
      if (!res?.ok) {
        if (target) {
          target.queuePaused = prevPaused;
          target.queuePausedReason = prevReason;
        }
        recordError(res, "继续发送排队消息失败");
      }
    },
    async sendPrompt(sessionId, text, mode) {
      await actions.sendMessage(sessionId, text, { mode });
    },
    async setPermissionMode(sessionId, mode) {
      if (state.draftSession?.id === sessionId) {
        state.draftSession.permissionPreset = mode;
        emit();
        return { ok: true };
      }
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) return { ok: false, error: "未找到目标会话" };
      if (target.archived) {
        return {
          ok: false,
          error: "该会话已归档，请先恢复后再修改权限模式",
        };
      }
      const nodeId = nodeIdFor(sessionId) ?? target.hostId;
      if (!nodeId) return { ok: false, error: "无法确定目标宿主节点" };
      const prev = target.permissionPreset;
      target.permissionPreset = mode;
      emit();
      const res = await safeInvoke(() =>
        api.sessions?.setPermission?.({ nodeId, sessionId, mode }),
      );
      if (!res?.ok) {
        if (prev === undefined) delete target.permissionPreset;
        else target.permissionPreset = prev;
        emit();
        if (res === undefined) {
          return { ok: false, error: "当前宿主不支持切换权限模式" };
        }
        recordError(res, "切换权限模式失败");
        return { ok: false, error: res.error ?? "切换权限模式失败" };
      }
      return { ok: true };
    },
    async sendMessage(sessionId, content, opts) {
      deps.onUserActivityPreempt?.("sendMessage");
      const draft =
        state.draftSession?.id === sessionId ? state.draftSession : null;
      if (draft && materializingDrafts.has(draft)) return;

      const session = draft ?? state.sessions.find((s) => s.id === sessionId);
      const preNodeId = draft?.hostId ?? nodeIdFor(sessionId);
      clearSessionErrorsOnState(state, sessionId, { includeAction: true });
      if (!draft && session?.archived) {
        const error = "该会话已归档，请先恢复后再发送消息";
        setSessionActionError(sessionId, preNodeId, error);
        emit();
        return { ok: false, error };
      }

      const nodeId = preNodeId;
      if (!nodeId) {
        recordError(undefined, "无法确定目标宿主节点", {
          scope: "action",
          sessionId,
        });
        return { ok: false, error: state.lastError ?? "无法确定目标宿主节点" };
      }
      const isSubagentSession = session?.origin === "subagent";
      if (!draft && isSubagentSession && session?.subagentMode === "one-shot") {
        const error = "该子代理为一次性任务，仅支持只读查看";
        setSessionActionError(sessionId, nodeId, error);
        emit();
        return { ok: false, error };
      }
      const attachments =
        opts?.attachments && opts.attachments.length > 0
          ? structuredClone(opts.attachments)
          : undefined;
      const incomingContentParts =
        opts?.contentParts && opts.contentParts.length > 0
          ? structuredClone(opts.contentParts)
          : undefined;
      const incomingResourceLinks =
        opts?.resourceLinks && opts.resourceLinks.length > 0
          ? structuredClone(opts.resourceLinks)
          : undefined;
      const mode = opts?.mode ?? "send";
      const parsedSlash = incomingContentParts
        ? undefined
        : parseSlashCommandLine(content);
      if (!draft && isSubagentSession && parsedSlash) {
        const error = "子代理会话暂不支持斜杠命令";
        setSessionActionError(sessionId, nodeId, error);
        emit();
        return { ok: false, error };
      }

      const checkModelConfigured = (): boolean => {
        const catalog = state.modelCatalogByNode[nodeId];
        const configuredCount = (catalog ?? []).filter(
          (m) => m.configured,
        ).length;
        if (
          !isSubagentSession &&
          configuredCount === 0 &&
          (catalog !== undefined || !(session?.provider && session?.model))
        ) {
          setSessionActionError(
            sessionId,
            nodeId,
            formatUserError("has no provider/model"),
            "has no provider/model",
            "PROVIDER_API_KEY",
          );
          emit();
          return false;
        }
        return true;
      };

      if (!parsedSlash && !checkModelConfigured()) {
        return { ok: false, error: state.lastError ?? "请先配置模型" };
      }

      const serializedText = serializePromptWithAttachments(
        content,
        attachments,
      );
      const { contextAttachments, mediaAttachments: mediaComposerAttachments } =
        splitComposerAttachments(attachments);
      const hasOrderedContentParts = Boolean(
        incomingContentParts && incomingContentParts.length > 0,
      );
      const optimisticContentParts = hasOrderedContentParts
        ? buildOptimisticContentParts(
            appendMediaAttachmentsToContentParts(
              incomingContentParts!,
              mediaComposerAttachments,
            ),
          )
        : undefined;
      const wireSourceContentParts = hasOrderedContentParts
        ? (() => {
            const base = appendMediaAttachmentsToContentParts(
              incomingContentParts!,
              mediaComposerAttachments,
            );
            if (contextAttachments.length > 0) {
              const ctxXml = serializePromptWithAttachments("", contextAttachments);
              if (ctxXml) {
                return [{ type: "text" as const, text: ctxXml }, ...base];
              }
            }
            return base;
          })()
        : undefined;
      const optimisticMediaAttachments = hasOrderedContentParts
        ? []
        : toMessageMediaAttachments(mediaComposerAttachments);

      if (draft) {
        materializingDrafts.add(draft);
        try {
          let preparedSlashLine: string | undefined;
          if (parsedSlash) {
            const targetProvider =
              draft.provider ??
              (isAcpProvider(state.activeProvider)
                ? state.activeProvider
                : undefined);
            const draftCwd = effectiveDraftCwd(draft);
            const cacheKey = slashCommandCacheKeyForSession(
              draft,
              state.activeProvider,
            );
            let availableCommands = state.commandsBySessionKey?.[cacheKey];
            if (!availableCommands) {
              if (api.commands?.list) {
                const listRes = await safeInvoke(() =>
                  api.commands?.list({
                    nodeId,
                    ...(targetProvider ? { provider: targetProvider } : {}),
                    ...(draftCwd ? { cwd: draftCwd } : {}),
                  }),
                );
                if (state.draftSession !== draft) return;
                if (listRes?.ok && Array.isArray(listRes.data?.commands)) {
                  availableCommands = [...listRes.data.commands];
                  if (!state.commandsBySessionKey) state.commandsBySessionKey = {};
                  state.commandsBySessionKey[cacheKey] = availableCommands;
                }
              }
              if (!availableCommands) {
                availableCommands = FALLBACK_METIS_PLATFORM_COMMANDS;
              }
            }
            const matchedCmd = findSlashCommandDescriptor(
              availableCommands,
              parsedSlash.name,
            );
            if (!matchedCmd) {
              const error = `未找到命令 /${parsedSlash.rawName}，可输入 / 查看当前可用命令`;
              setSessionActionError(draft.id, nodeId, error);
              emit();
              return { ok: false, error };
            }
            const prepared = prepareSlashCommandSubmission(
              parsedSlash,
              matchedCmd,
              attachments,
            );
            if (!prepared.ok) {
              setSessionActionError(draft.id, nodeId, prepared.error);
              emit();
              return { ok: false, error: prepared.error };
            }
            const platformCmd = resolvePlatformCommandName(matchedCmd.name);
            if (
              platformCmd === "plan" &&
              (!parsedSlash.args || isPlanOffArg(parsedSlash.args))
            ) {
              const nextMode: PermissionMode = parsedSlash.args
                ? "default"
                : "plan";
              const detail = parsedSlash.args
                ? "已退出计划模式，恢复默认权限模式（default）"
                : "已切入计划模式（plan）";
              draft.permissionPreset = nextMode;
              clearSessionAndActionErrors(draft.id);
              appendOptimisticCommandReceipt(draft.id, {
                commandName: "plan",
                commandLine: parsedSlash.line,
                detail,
                status: "success",
                hostLabel: draft.hostName,
                cwd: draftCwd || draft.cwd,
              });
              emit();
              return { ok: true };
            }
            if (platformCmd === "permission") {
              if (!parsedSlash.args) {
                const current = draft.permissionPreset ?? "default";
                const detail = `当前权限模式：${current}（可选：${formatValidPermissionModes()}）`;
                clearSessionAndActionErrors(draft.id);
                appendOptimisticCommandReceipt(draft.id, {
                  commandName: "permission",
                  commandLine: parsedSlash.line,
                  detail,
                  status: "success",
                  hostLabel: draft.hostName,
                  cwd: draftCwd || draft.cwd,
                });
                emit();
                return { ok: true };
              }
              const nextMode = parsePermissionModeArg(parsedSlash.args);
              if (!nextMode) {
                const error = `无效的权限模式「${parsedSlash.args}」，可选值：${formatValidPermissionModes()}`;
                setSessionActionError(draft.id, nodeId, error);
                emit();
                return { ok: false, error };
              }
              draft.permissionPreset = nextMode;
              clearSessionAndActionErrors(draft.id);
              appendOptimisticCommandReceipt(draft.id, {
                commandName: "permission",
                commandLine: parsedSlash.line,
                detail: `权限模式已切换为 ${nextMode}`,
                status: "success",
                hostLabel: draft.hostName,
                cwd: draftCwd || draft.cwd,
              });
              emit();
              return { ok: true };
            }
            if (platformCmd === "compact") {
              const error = "当前尚无会话内容可压缩";
              setSessionActionError(draft.id, nodeId, error);
              emit();
              return { ok: false, error };
            }
            if (platformCmd === "artifact") {
              clearSessionAndActionErrors(draft.id);
              emitInfoToast("当前会话暂无产物文档");
              emit();
              return { ok: true };
            }
            if (platformCmd === "status") {
              const detail = formatSessionStatusSummary(
                draft,
                state.activeProvider,
              );
              clearSessionAndActionErrors(draft.id);
              appendOptimisticCommandReceipt(draft.id, {
                commandName: "status",
                commandLine: parsedSlash.line,
                detail,
                status: "success",
                hostLabel: draft.hostName,
                cwd: draftCwd || draft.cwd,
              });
              emit();
              return { ok: true };
            }
            if (platformCmd === "model") {
              if (!parsedSlash.args) {
                const detail = formatSessionCurrentModel(
                  draft,
                  state.activeProvider,
                );
                clearSessionAndActionErrors(draft.id);
                appendOptimisticCommandReceipt(draft.id, {
                  commandName: "model",
                  commandLine: parsedSlash.line,
                  detail,
                  status: "success",
                  hostLabel: draft.hostName,
                  cwd: draftCwd || draft.cwd,
                });
                emit();
                return { ok: true };
              }
              const draftProvider = draft.provider ?? state.activeProvider;
              const draftIsAcp = isAcpProvider(draftProvider);
              const parsedModel = parseModelCommandArgs(parsedSlash.args, {
                isAcp: draftIsAcp,
                ...(draftIsAcp && draftProvider ? { engineId: draftProvider } : {}),
              });
              if (!parsedModel) {
                const error = "用法：/model [provider/]model [effort]";
                setSessionActionError(draft.id, nodeId, error);
                emit();
                return { ok: false, error };
              }
              const prevDraftProvider = draft.provider;
              const prevDraftModel = draft.model;
              if (parsedModel.provider) draft.provider = parsedModel.provider;
              if (parsedModel.model) draft.model = parsedModel.model;
              if (parsedModel.effort) draft.effort = parsedModel.effort;
              else if (
                parsedModel.model &&
                (draft.provider !== prevDraftProvider ||
                  draft.model !== prevDraftModel)
              ) {
                draft.effort = undefined;
              }
              const hostRoles = state.rolesByNode?.[nodeId] ?? [];
              const draftRole = findRoleSpecById(
                hostRoles,
                draft.roleId ?? resolveDefaultRoleId(hostRoles),
              );
              const fallbackDefaults = resolveDefaultModelSelection(state, nodeId);
              draft.draftModelOverridden = !isMatchingRolePresetSelection({
                role: draftRole,
                models: state.modelCatalogByNode[nodeId] ?? [],
                activeProvider: fallbackDefaults.provider,
                activeModel: fallbackDefaults.model,
                effortByModel: state.effortByModel,
                selection: {
                  provider: draft.provider ?? "",
                  model: draft.model ?? "",
                  effort: draft.effort,
                },
              });
              const effectiveProvider = draft.provider ?? state.activeProvider;
              const modelLabel = draft.model
                ? effectiveProvider && !isAcpProvider(effectiveProvider)
                  ? `${effectiveProvider}/${draft.model}`
                  : draft.model
                : "当前模型";
              const effortText = parsedModel.effort
                ? `（推理强度：${parsedModel.effort}）`
                : "";
              clearSessionAndActionErrors(draft.id);
              appendOptimisticCommandReceipt(draft.id, {
                commandName: "model",
                commandLine: parsedSlash.line,
                detail: `已切换草稿模型为 ${modelLabel}${effortText}`,
                status: "success",
                hostLabel: draft.hostName,
                cwd: draftCwd || draft.cwd,
              });
              emit();
              if (parsedModel.provider) {
                onRefreshCommands?.(draft);
              }
              return { ok: true };
            }
            if (!checkModelConfigured()) {
              return { ok: false, error: state.lastError ?? "请先配置模型" };
            }
            preparedSlashLine = prepared.line;
          }

          let nextDraftProvider = draft.provider;
          let nextDraftModel = draft.model;
          if (opts?.provider && !nextDraftProvider) {
            nextDraftProvider = opts.provider;
          }
          if (opts?.model && !nextDraftModel) {
            const acpQual = /^acp:([^/\s]+)\/(.+)$/i.exec(opts.model.trim());
            if (acpQual) {
              const parsedProvider = `acp:${acpQual[1]!.toLowerCase()}`;
              const parsedModel = acpQual[2]!.trim();
              if (!nextDraftProvider) nextDraftProvider = parsedProvider;
              nextDraftModel = parsedModel;
            } else {
              nextDraftModel = opts.model;
            }
          }

          const draftTargetProvider =
            nextDraftProvider ??
            (isAcpProvider(state.activeProvider)
              ? state.activeProvider
              : undefined);
          const draftAcpPrepared =
            !preparedSlashLine && isAcpProvider(draftTargetProvider)
              ? wireSourceContentParts
                ? prepareAcpContentParts(
                    wireSourceContentParts,
                    incomingResourceLinks,
                  )
                : buildAcpPromptAttachments(mediaComposerAttachments)
              : null;
          if (draftAcpPrepared && !draftAcpPrepared.ok) {
            setSessionActionError(draft.id, nodeId, draftAcpPrepared.error);
            emit();
            return { ok: false, error: draftAcpPrepared.error };
          }

          if (nextDraftProvider && !draft.provider) {
            draft.provider = nextDraftProvider;
          }
          if (nextDraftModel && !draft.model) {
            draft.model = nextDraftModel;
          }
          if (opts?.effort && !draft.effort) draft.effort = opts.effort;
          if (opts?.permissionPreset)
            draft.permissionPreset = opts.permissionPreset as PermissionMode;
          if (opts?.roleId) draft.roleId = opts.roleId;
          if (opts?.onAsk) draft.onAsk = opts.onAsk;
          const draftPermissionMode = draft.permissionPreset;
          const optimisticMsg: MessageItem | null = preparedSlashLine
            ? null
            : {
                id: `u-${Date.now()}`,
                seq: nextSeqFor(state.messagesBySession[draft.id] ?? []),
                role: "user",
                content,
                ...(contextAttachments.length > 0
                  ? { attachments: contextAttachments }
                  : {}),
                ...(optimisticMediaAttachments.length > 0
                  ? { mediaAttachments: optimisticMediaAttachments }
                  : {}),
                ...(optimisticContentParts && optimisticContentParts.length > 0
                  ? { contentParts: optimisticContentParts }
                  : {}),
                timestamp: formatClockTime(Date.now()),
                createdAt: Date.now(),
                mode,
              };
          if (optimisticMsg) {
            const draftMsgs = state.messagesBySession[draft.id] ?? [];
            draftMsgs.push(optimisticMsg);
            state.messagesBySession[draft.id] = draftMsgs;
            onMessagesMutated?.(draft.id);
            draft.status = "running";
          }
          draft.draftPrefill = undefined;
          clearSessionAndActionErrors(draft.id);
          emit();

          const rollbackDraft = (): void => {
            if (state.draftSession === draft && optimisticMsg) {
              const list = state.messagesBySession[draft.id];
              if (list) {
                const idx = list.findIndex((m) => m.id === optimisticMsg.id);
                if (idx >= 0) list.splice(idx, 1);
              }
            }
            draft.status = "idle";
            draft.draftPrefill = content;
          };
          let worktreeResult:
            | {
                readonly worktreePath: string;
                readonly branch: string;
                readonly repoRoot: string;
                readonly isManagedWorktree: boolean;
                readonly createdNew: boolean;
              }
            | undefined;

          if (draft.draftGit?.mode === "existing-worktree") {
            const targetCwd = draft.draftGit.worktreePath?.trim() ?? "";
            if (!targetCwd) {
              rollbackDraft();
              const error = "请选择有效的 Worktree";
              setSessionActionError(draft.id, nodeId, error);
              emit();
              return { ok: false, error };
            }
            const draftGitStatus = draft.cwd.trim()
              ? state.gitStatusByCwd[workspaceGitKey(nodeId, draft.cwd.trim())]
              : undefined;
            const targetGitStatus =
              state.gitStatusByCwd[workspaceGitKey(nodeId, targetCwd)];
            const mainRepoRoot =
              draft.mainRepoRoot?.trim() ||
              draftGitStatus?.mainRepoRoot?.trim() ||
              draft.repoRoot?.trim() ||
              targetGitStatus?.mainRepoRoot?.trim() ||
              draft.cwd.trim();
            const cachedBucket = mainRepoRoot
              ? state.worktreesByRepo[workspaceGitKey(nodeId, mainRepoRoot)]
              : undefined;
            const cachedWtEntry = cachedBucket?.worktrees.find((w) =>
              sameWorkspacePath(w.path, targetCwd),
            );
            const wtBranch =
              draft.draftGit.worktreeBranch?.trim() ||
              targetGitStatus?.branch?.trim() ||
              cachedWtEntry?.branch?.trim() ||
              "";
            const isManagedWorktree =
              draft.draftGit.isManagedWorktree ??
              cachedWtEntry?.isManaged ??
              isLikelyManagedWorktreePath(targetCwd, cachedBucket?.managedRoot);
            worktreeResult = {
              worktreePath: targetCwd,
              branch: wtBranch,
              repoRoot: mainRepoRoot,
              isManagedWorktree,
              createdNew: false,
            };
          } else if (draft.draftGit?.mode === "worktree" && draft.cwd.trim()) {
            const customBranchName = draft.draftGit?.branchName?.trim();
            if (customBranchName) {
              const branchErr = validateWorktreeBranchName(customBranchName);
              if (branchErr) {
                rollbackDraft();
                recordError(undefined, branchErr);
                return { ok: false, error: state.lastError ?? branchErr };
              }
            }
            if (!api.workspaces?.gitWorktreeCreate) {
              rollbackDraft();
              recordError(
                undefined,
                "当前宿主暂不支持创建 Git Worktree，已取消发送",
              );
              return {
                ok: false,
                error:
                  state.lastError ??
                  "当前宿主暂不支持创建 Git Worktree，已取消发送",
              };
            }
            const baseRef = draft.draftGit?.baseBranch?.trim();
            const wtRes = await safeInvoke(() =>
              api.workspaces?.gitWorktreeCreate?.({
                nodeId,
                cwd: draft.cwd.trim(),
                ...(baseRef ? { baseRef } : {}),
                ...(customBranchName ? { branchName: customBranchName } : {}),
              }),
            );
            const wtPath = wtRes?.ok ? wtRes.data?.worktreePath?.trim() : "";
            if (!wtRes?.ok || !wtRes.data?.ok || !wtPath) {
              rollbackDraft();
              recordError(
                wtRes,
                "创建 Git Worktree 失败，已取消发送以避免在主仓库中执行",
              );
              return {
                ok: false,
                error:
                  state.lastError ??
                  "创建 Git Worktree 失败，已取消发送以避免在主仓库中执行",
              };
            }
            const wtBranch = wtRes.data.branch?.trim() || draft.branch;
            const wtRepoRoot =
              wtRes.data.git?.mainRepoRoot?.trim() ||
              wtRes.data.repoRoot?.trim() ||
              draft.mainRepoRoot?.trim() ||
              draft.repoRoot?.trim() ||
              draft.cwd.trim();
            if (wtRes.data.git) {
              state.gitStatusByCwd[workspaceGitKey(nodeId, wtPath)] = {
                ...wtRes.data.git,
                isWorktree: true,
                mainRepoRoot:
                  wtRes.data.git.mainRepoRoot?.trim() || wtRepoRoot,
              };
            }
            upsertWorktreeCacheEntry(state, nodeId, {
              repoRoot: wtRepoRoot,
              entry: {
                path: wtPath,
                branch: wtBranch,
                ...(wtRes.data.git?.headSha
                  ? { headSha: wtRes.data.git.headSha }
                  : {}),
                detached: wtRes.data.git?.detached ?? false,
                isMain: false,
                isManaged: true,
                pathExists: true,
                dirtyCount: wtRes.data.git?.dirtyCount ?? 0,
                prunable: false,
              },
            });
            onWorktreeListRefresh?.(nodeId, wtRepoRoot);
            worktreeResult = {
              worktreePath: wtPath,
              branch: wtBranch,
              repoRoot: wtRepoRoot,
              isManagedWorktree: true,
              createdNew: true,
            };
          }

          const targetProvider =
            draft.provider ??
            (isAcpProvider(state.activeProvider)
              ? state.activeProvider
              : undefined);
          const resolvedDraftCaps = resolveSessionRuntimeCapabilities(
            { ...draft, ...(targetProvider ? { provider: targetProvider } : {}) },
            state.externalEnginesByNode?.[nodeId],
            state.runtimeEnginesByNode?.[nodeId],
          );
          if (isAcpProvider(targetProvider)) {
            const driverId = acpDriverIdFromProvider(targetProvider!);
            const draftHost = state.hosts.find((h) => h.id === nodeId);
            const cwd =
              worktreeResult?.worktreePath ??
              (draft.cwd?.trim() ||
                draftHost?.workspaceEntries?.[0]?.cwd?.trim() ||
                "/");
            const effectiveAdditionalDirs =
              resolvedDraftCaps.supportsAdditionalDirectories === true
                ? normalizeAdditionalDirectories(
                    draft.draftAdditionalDirectories,
                    cwd,
                  )
                : [];
            const effectiveDraftModel =
              draft.model && draft.model !== "default"
                ? draft.model
                : undefined;
            const created = await safeInvoke(() =>
              api.sessions?.create({
                nodeId,
                provider: targetProvider!,
                cwd,
                ...(draft.pendingWorkId ? { workId: draft.pendingWorkId } : {}),
                ...(effectiveDraftModel ? { model: effectiveDraftModel } : {}),
                ...(draft.effort ? { reasoningEffort: draft.effort } : {}),
                ...(draft.roleId ? { roleId: draft.roleId } : {}),
                ...(draft.onAsk ? { onAsk: draft.onAsk } : {}),
                ...(effectiveAdditionalDirs.length > 0
                  ? { additionalDirectories: effectiveAdditionalDirs }
                  : {}),
                ...(worktreeResult
                  ? {
                      isWorktree: true,
                      mainRepoRoot: worktreeResult.repoRoot,
                      branch: worktreeResult.branch,
                    }
                  : {}),
              }),
            );
            const newAcpId = created?.ok
              ? extractCreatedSessionId(created.data)
              : undefined;
            if (!created?.ok || !newAcpId) {
              rollbackDraft();
              recordError(created, "启动外部引擎会话失败");
              return { ok: false, error: state.lastError ?? "启动外部引擎会话失败" };
            }

            if (draftPermissionMode) {
              const permissionRes = await safeInvoke(() =>
                api.sessions?.setPermission?.({
                  nodeId,
                  sessionId: newAcpId,
                  mode: draftPermissionMode,
                }),
              );
              if (permissionRes && !permissionRes.ok) {
                rollbackDraft();
                recordError(permissionRes, "设置权限模式失败");
                return { ok: false, error: state.lastError ?? "设置权限模式失败" };
              }
            }

            const createdMeta = extractCreatedSessionSummary(created.data);
            let resolvedAcpModel = createdMeta.model ?? effectiveDraftModel ?? draft.model;
            let resolvedAcpEffort = createdMeta.effort ?? draft.effort;
            if (
              (effectiveDraftModel || draft.effort) &&
              needsPostCreateModelSelect(
                createdMeta,
                effectiveDraftModel,
                draft.effort,
              )
            ) {
              const selRes = await safeInvoke(() =>
                api.models?.select({
                  nodeId,
                  sessionId: newAcpId,
                  provider: targetProvider!,
                  ...(effectiveDraftModel ? { model: effectiveDraftModel } : {}),
                  ...(draft.effort ? { reasoningEffort: draft.effort } : {}),
                }),
              );
              if (!selRes?.ok) {
                setSessionActionError(
                  newAcpId,
                  nodeId,
                  selRes?.error
                    ? formatUserError(selRes.error)
                    : "应用目标模型失败，已使用引擎当前模型",
                );
                resolvedAcpModel = createdMeta.model;
                resolvedAcpEffort = createdMeta.effort;
              } else {
                const selMeta = extractCreatedSessionSummary(selRes.data);
                resolvedAcpModel =
                  selMeta.model ?? effectiveDraftModel ?? createdMeta.model;
                resolvedAcpEffort =
                  selMeta.effort ?? draft.effort ?? createdMeta.effort;
              }
            }
            const finalAdditionalDirs =
              createdMeta.additionalDirectories ??
              (effectiveAdditionalDirs.length > 0
                ? effectiveAdditionalDirs
                : undefined);
            const {
              isDraft: _dropDraft,
              draftModelOverridden: _dropModelOverridden,
              pendingWorkId: draftPendingWorkId,
              draftPrefill: _dropPrefill,
              draftGit: _dropDraftGit,
              draftAdditionalDirectories: _dropDraftAdditionalDirs,
              workspaceId: prevWorkspaceId,
              ...rest
            } = draft;
            const titleSeed =
              parsedSlash &&
              resolvePlatformCommandName(parsedSlash.name) === "plan" &&
              parsedSlash.args
                ? parsedSlash.args
                : content;
            const optimisticTitle = preparedSlashLine
              ? undefined
              : buildOptimisticSessionTitle(titleSeed);
            const initialTitle =
              (!rest.title || rest.title === DEFAULT_SESSION_TITLE) &&
              optimisticTitle
                ? optimisticTitle
                : rest.title;
            const effectiveBranch = worktreeResult
              ? worktreeResult.branch
              : rest.branch;
            const wtHost = state.hosts.find((h) => h.id === nodeId);
            const wtMainWs = worktreeResult
              ? (wtHost?.workspaceEntries?.find(
                  (e) =>
                    !e.isWorktree &&
                    sameWorkspacePath(e.cwd, worktreeResult.repoRoot),
                ) ??
                wtHost?.workspaceEntries?.find((e) =>
                  sameWorkspacePath(e.cwd, worktreeResult.repoRoot),
                ))
              : undefined;
            const effectiveProject = worktreeResult
              ? wtMainWs?.project ||
                rest.project ||
                pathBaseName(worktreeResult.repoRoot)
              : rest.project;
            const realSession: SessionItem = {
              ...rest,
              project: effectiveProject,
              ...(worktreeResult
                ? {
                    cwd: worktreeResult.worktreePath,
                    branch: effectiveBranch,
                    isWorktree: true,
                    isManagedWorktree: worktreeResult.isManagedWorktree,
                    ...(effectiveBranch
                      ? { baselineBranch: effectiveBranch }
                      : {}),
                    repoRoot: worktreeResult.repoRoot,
                    mainRepoRoot: worktreeResult.repoRoot,
                    telemetry: { ...rest.telemetry, branch: effectiveBranch },
                  }
                : {
                    ...(prevWorkspaceId
                      ? { workspaceId: prevWorkspaceId }
                      : {}),
                    ...(!rest.isWorktree && effectiveBranch
                      ? { baselineBranch: effectiveBranch }
                      : {}),
                  }),
              id: newAcpId,
              title: initialTitle,
              provider: createdMeta.provider ?? targetProvider,
              ...(resolvedAcpModel ? { model: resolvedAcpModel } : { model: undefined }),
              ...(resolvedAcpEffort ? { effort: resolvedAcpEffort } : { effort: undefined }),
              engineLabel: driverId,
              cwdExists: true,
              ...(finalAdditionalDirs
                ? { additionalDirectories: finalAdditionalDirs }
                : {}),
              ...(createdMeta.mcpServerNames
                ? { mcpServerNames: createdMeta.mcpServerNames }
                : {}),
              ...(createdMeta.roleId ? { roleId: createdMeta.roleId } : {}),
              ...(createdMeta.roleName ? { roleName: createdMeta.roleName } : {}),
              ...(createdMeta.onAsk ? { onAsk: createdMeta.onAsk } : {}),
              ...(createdMeta.delegationDepth !== undefined
                ? { delegationDepth: createdMeta.delegationDepth }
                : {}),
              ...(createdMeta.sessionGrants !== undefined
                ? { sessionGrants: createdMeta.sessionGrants }
                : {}),
              ...(createdMeta.workId ? { workId: createdMeta.workId } : {}),
              ...(createdMeta.workContextMeta
                ? { workContextMeta: createdMeta.workContextMeta }
                : {}),
              updatedLabel: "刚刚",
              updatedAtMs: Date.now(),
              status: preparedSlashLine ? "idle" : "running",
            };
            const existingIdx = state.sessions.findIndex(
              (s) => s.id === newAcpId,
            );
            if (existingIdx >= 0)
              state.sessions[existingIdx] = {
                ...state.sessions[existingIdx]!,
                ...realSession,
              };
            else state.sessions.unshift(realSession);
            const wasActiveDraft = state.draftSession === draft;
            const draftMsgsForAcp = wasActiveDraft
              ? (state.messagesBySession[draft.id] ??
                (optimisticMsg ? [optimisticMsg] : []))
              : optimisticMsg
                ? [optimisticMsg]
                : [];
            state.messagesBySession[newAcpId] = draftMsgsForAcp;
            if (wasActiveDraft) {
              delete state.messagesBySession[draft.id];
              state.draftSession = null;
              state.activeSessionId = newAcpId;
              state.activeWorkspace = {
                hostId: realSession.hostId,
                project: realSession.project,
                cwd: realSession.cwd,
                ...(realSession.isWorktree
                  ? { worktreePath: realSession.cwd }
                  : {}),
              };
            }
            emit();
            if (draftPendingWorkId) {
              const alreadyBound = createdMeta.workId === draftPendingWorkId;
              void onDraftMaterializedForWork?.(
                nodeId,
                newAcpId,
                draftPendingWorkId,
                { alreadyBound },
              );
            }
            onRefreshCommands?.(realSession);
            if (worktreeResult && !worktreeResult.createdNew) {
              onGitRefresh?.(nodeId, worktreeResult.worktreePath, newAcpId);
            }

            if (preparedSlashLine && parsedSlash) {
              const liveSession =
                state.sessions.find((s) => s.id === newAcpId) ?? realSession;
              return await executeSlashCommandOnSession({
                nodeId,
                sessionId: newAcpId,
                session: liveSession,
                parsed: parsedSlash,
                rawContent: content,
                effectiveLine: preparedSlashLine,
                attachments,
                mode,
              });
            }

            const acpAttachments =
              draftAcpPrepared && draftAcpPrepared.ok
                ? "legacyAttachments" in draftAcpPrepared
                  ? draftAcpPrepared.legacyAttachments
                  : draftAcpPrepared.attachments
                : [];
            const acpWireContentParts =
              draftAcpPrepared &&
              draftAcpPrepared.ok &&
              "wireContentParts" in draftAcpPrepared
                ? draftAcpPrepared.wireContentParts
                : undefined;
            const acpResourceLinks =
              draftAcpPrepared &&
              draftAcpPrepared.ok &&
              "resourceLinks" in draftAcpPrepared &&
              draftAcpPrepared.resourceLinks.length > 0
                ? draftAcpPrepared.resourceLinks
                : incomingResourceLinks;
            const acpWireText =
              draftAcpPrepared &&
              draftAcpPrepared.ok &&
              "fallbackText" in draftAcpPrepared
                ? draftAcpPrepared.fallbackText
                : serializedText;
            const promptRes = await safeInvoke(() =>
              api.chat?.send({
                nodeId,
                sessionId: newAcpId,
                text: acpWireText,
                ...(acpAttachments.length > 0
                  ? { attachments: acpAttachments }
                  : {}),
                ...(acpResourceLinks && acpResourceLinks.length > 0
                  ? { resourceLinks: acpResourceLinks }
                  : {}),
                ...(acpWireContentParts && acpWireContentParts.length > 0
                  ? { contentParts: acpWireContentParts }
                  : {}),
                mode: "send",
                async: true,
              }),
            );
            if (!promptRes?.ok) {
              const curMsgs = state.messagesBySession[newAcpId];
              if (curMsgs && optimisticMsg) {
                state.messagesBySession[newAcpId] = curMsgs.filter(
                  (m) => m.id !== optimisticMsg.id,
                );
              }
              const targetAcp = state.sessions.find((s) => s.id === newAcpId);
              if (targetAcp) {
                targetAcp.status = "idle";
                targetAcp.draftPrefill = content;
              }
              const error = promptRes?.error?.trim()
                ? formatUserError(promptRes.error)
                : "发送消息到外部引擎失败";
              setSessionActionError(
                newAcpId,
                nodeId,
                error,
                promptRes?.error,
                promptRes?.code,
              );
              onMessagesMutated?.(newAcpId);
              emit();
              return { ok: false, error };
            }
            acpPoller?.startPolling(nodeId, newAcpId);
            return { ok: true };
          }

          const resolvedWsId = worktreeResult
            ? undefined
            : (draft.workspaceId ??
              resolveWorkspaceId(nodeId, draft.project || draft.cwd));
          const dshPrimaryCwd = worktreeResult?.worktreePath ?? draft.cwd;
          const dshAdditionalDirs =
            resolvedDraftCaps.supportsAdditionalDirectories === true
              ? normalizeAdditionalDirectories(
                  draft.draftAdditionalDirectories,
                  dshPrimaryCwd,
                )
              : [];
          const createReq = {
            ...(worktreeResult
              ? { nodeId, cwd: worktreeResult.worktreePath }
              : resolvedWsId
                ? { nodeId, workspaceId: resolvedWsId }
                : draft.cwd && isFilesystemPath(draft.cwd)
                  ? { nodeId, cwd: draft.cwd }
                  : { nodeId }),
            ...(draft.pendingWorkId ? { workId: draft.pendingWorkId } : {}),
            ...(draft.roleId ? { roleId: draft.roleId } : {}),
            ...(draft.provider && draft.model
              ? {
                  provider: draft.provider,
                  model: draft.model,
                  ...(draft.effort ? { reasoningEffort: draft.effort } : {}),
                }
              : {}),
            ...(draft.onAsk ? { onAsk: draft.onAsk } : {}),
            ...(dshAdditionalDirs.length > 0
              ? { additionalDirectories: dshAdditionalDirs }
              : {}),
          };
          const createdRes = await safeInvoke(() =>
            api.sessions?.create(createReq),
          );
          const realSessionId = createdRes?.ok
            ? extractCreatedSessionId(createdRes.data)
            : undefined;
          if (!createdRes?.ok || !realSessionId) {
            rollbackDraft();
            recordError(createdRes, "创建会话失败");
            return { ok: false, error: state.lastError ?? "创建会话失败" };
          }

          const createdDshMeta = extractCreatedSessionSummary(createdRes.data);
          let resolvedDshProvider = createdDshMeta.provider ?? draft.provider;
          let resolvedDshModel = createdDshMeta.model ?? draft.model;
          let resolvedDshEffort = createdDshMeta.effort ?? draft.effort;
          if (
            draft.provider &&
            draft.model &&
            needsPostCreateModelSelect(createdDshMeta, draft.model, draft.effort)
          ) {
            const selRes = await safeInvoke(() =>
              api.models?.select({
                nodeId,
                sessionId: realSessionId,
                provider: draft.provider!,
                model: draft.model!,
                ...(draft.effort ? { reasoningEffort: draft.effort } : {}),
              }),
            );
            if (!selRes?.ok) {
              setSessionActionError(
                realSessionId,
                nodeId,
                selRes?.error
                  ? formatUserError(selRes.error)
                  : "应用目标模型失败，已使用引擎当前模型",
              );
              resolvedDshProvider = createdDshMeta.provider;
              resolvedDshModel = createdDshMeta.model;
              resolvedDshEffort = createdDshMeta.effort;
            } else {
              const selMeta = extractCreatedSessionSummary(selRes.data);
              resolvedDshProvider = selMeta.provider ?? draft.provider;
              resolvedDshModel = selMeta.model ?? draft.model;
              resolvedDshEffort =
                selMeta.effort ?? draft.effort ?? createdDshMeta.effort;
            }
          }

          if (draftPermissionMode) {
            const permissionRes = await safeInvoke(() =>
              api.sessions?.setPermission?.({
                nodeId,
                sessionId: realSessionId,
                mode: draftPermissionMode,
              }),
            );
            if (permissionRes && !permissionRes.ok) {
              rollbackDraft();
              recordError(permissionRes, "设置权限模式失败");
              return { ok: false, error: state.lastError ?? "设置权限模式失败" };
            }
          }

          let sendRes: ElectronIpcResult | undefined;
          if (!preparedSlashLine) {
            if (wireSourceContentParts) {
              const dshOrderedRes = await prepareDshContentParts({
                api,
                nodeId,
                sessionId: realSessionId,
                isSubagent: false,
                contentParts: wireSourceContentParts,
              });
              if (!dshOrderedRes.ok) {
                sendRes = { ok: false, error: dshOrderedRes.error };
              } else {
                sendRes = await safeInvoke(() => {
                  const req = {
                    nodeId,
                    sessionId: realSessionId,
                    text: dshOrderedRes.fallbackText,
                    contentParts: dshOrderedRes.wireContentParts,
                    ...(dshOrderedRes.legacyParts.length > 0
                      ? { attachments: dshOrderedRes.legacyParts }
                      : {}),
                    ...(incomingResourceLinks && incomingResourceLinks.length > 0
                      ? { resourceLinks: incomingResourceLinks }
                      : {}),
                  };
                  return mode === "steer"
                    ? api.chat?.steer(req)
                    : mode === "queue"
                      ? api.chat?.queue(req)
                      : api.chat?.send(req);
                });
              }
            } else {
              const dshPartsRes = await buildDshMultimodalAttachments({
                api,
                nodeId,
                sessionId: realSessionId,
                isSubagent: false,
                mediaAttachments: mediaComposerAttachments,
              });
              if (!dshPartsRes.ok) {
                sendRes = { ok: false, error: dshPartsRes.error };
              } else {
                sendRes = await safeInvoke(() => {
                  const req = {
                    nodeId,
                    sessionId: realSessionId,
                    text: serializedText,
                    attachments:
                      dshPartsRes.parts.length > 0
                        ? dshPartsRes.parts
                        : undefined,
                    ...(incomingResourceLinks && incomingResourceLinks.length > 0
                      ? { resourceLinks: incomingResourceLinks }
                      : {}),
                  };
                  return mode === "steer"
                    ? api.chat?.steer(req)
                    : mode === "queue"
                      ? api.chat?.queue(req)
                      : api.chat?.send(req);
                });
              }
            }
          }

          const finalDshAdditionalDirs =
            createdDshMeta.additionalDirectories ??
            (dshAdditionalDirs.length > 0 ? dshAdditionalDirs : undefined);
          const {
            isDraft: _dropDraft,
            draftModelOverridden: _dropModelOverridden,
            pendingWorkId: draftPendingWorkId,
            draftPrefill: _dropPrefill,
            draftGit: _dropDraftGit,
            draftAdditionalDirectories: _dropDraftAdditionalDirs,
            workspaceId: prevWorkspaceId,
            ...rest
          } = draft;
          const optimisticTitle =
            !preparedSlashLine && sendRes?.ok
              ? buildOptimisticSessionTitle(content)
              : undefined;
          const initialTitle =
            (!rest.title || rest.title === DEFAULT_SESSION_TITLE) &&
            optimisticTitle
              ? optimisticTitle
              : rest.title;
          const effectiveBranch = worktreeResult
            ? worktreeResult.branch
            : rest.branch;
          const wtHost = state.hosts.find((h) => h.id === nodeId);
          const wtMainWs = worktreeResult
            ? (wtHost?.workspaceEntries?.find(
                (e) =>
                  !e.isWorktree &&
                  sameWorkspacePath(e.cwd, worktreeResult.repoRoot),
              ) ??
              wtHost?.workspaceEntries?.find((e) =>
                sameWorkspacePath(e.cwd, worktreeResult.repoRoot),
              ))
            : undefined;
          const effectiveProject = worktreeResult
            ? wtMainWs?.project ||
              rest.project ||
              pathBaseName(worktreeResult.repoRoot)
            : rest.project;
          const realSession: SessionItem = {
            ...rest,
            ...(resolvedDshProvider ? { provider: resolvedDshProvider } : { provider: undefined }),
            ...(resolvedDshModel ? { model: resolvedDshModel } : { model: undefined }),
            ...(resolvedDshEffort ? { effort: resolvedDshEffort } : { effort: undefined }),
            ...(finalDshAdditionalDirs
              ? { additionalDirectories: finalDshAdditionalDirs }
              : {}),
            ...(createdDshMeta.mcpServerNames
              ? { mcpServerNames: createdDshMeta.mcpServerNames }
              : {}),
            ...(createdDshMeta.roleId ? { roleId: createdDshMeta.roleId } : {}),
            ...(createdDshMeta.roleName
              ? { roleName: createdDshMeta.roleName }
              : {}),
            ...(createdDshMeta.onAsk ? { onAsk: createdDshMeta.onAsk } : {}),
            ...(createdDshMeta.delegationDepth !== undefined
              ? { delegationDepth: createdDshMeta.delegationDepth }
              : {}),
            ...(createdDshMeta.sessionGrants !== undefined
              ? { sessionGrants: createdDshMeta.sessionGrants }
              : {}),
            ...(createdDshMeta.workId ? { workId: createdDshMeta.workId } : {}),
            ...(createdDshMeta.workContextMeta
              ? { workContextMeta: createdDshMeta.workContextMeta }
              : {}),
            project: effectiveProject,
            ...(worktreeResult
              ? {
                  cwd: worktreeResult.worktreePath,
                  branch: effectiveBranch,
                  isWorktree: true,
                  isManagedWorktree: worktreeResult.isManagedWorktree,
                  ...(effectiveBranch
                    ? { baselineBranch: effectiveBranch }
                    : {}),
                  repoRoot: worktreeResult.repoRoot,
                  mainRepoRoot: worktreeResult.repoRoot,
                  telemetry: { ...rest.telemetry, branch: effectiveBranch },
                }
              : {
                  ...(prevWorkspaceId ? { workspaceId: prevWorkspaceId } : {}),
                  ...(!rest.isWorktree && effectiveBranch
                    ? { baselineBranch: effectiveBranch }
                    : {}),
                }),
            id: realSessionId,
            title: initialTitle,
            cwdExists: true,
            updatedLabel: "刚刚",
            updatedAtMs: Date.now(),
            status: !preparedSlashLine && sendRes?.ok ? "running" : "idle",
            ...(!preparedSlashLine && !sendRes?.ok
              ? { draftPrefill: content }
              : {}),
          };
          const existingIdx = state.sessions.findIndex(
            (s) => s.id === realSessionId,
          );
          if (existingIdx >= 0)
            state.sessions[existingIdx] = {
              ...state.sessions[existingIdx]!,
              ...realSession,
            };
          else state.sessions.unshift(realSession);

          const wasActiveDraft = state.draftSession === draft;
          const prevMsgs = wasActiveDraft
            ? (state.messagesBySession[draft.id] ?? [])
            : optimisticMsg
              ? [optimisticMsg]
              : [];
          if (preparedSlashLine) {
            state.messagesBySession[realSessionId] = prevMsgs;
          } else if (sendRes?.ok) {
            abortingSessions?.delete(realSessionId);
            optimisticRunningUntil?.set(realSessionId, Date.now() + 8_000);
            state.messagesBySession[realSessionId] = prevMsgs;
          } else {
            state.messagesBySession[realSessionId] = optimisticMsg
              ? prevMsgs.filter((m) => m.id !== optimisticMsg.id)
              : prevMsgs;
            onMessagesMutated?.(realSessionId);
            setSessionActionError(
              realSessionId,
              nodeId,
              sendRes?.error?.trim()
                ? formatUserError(sendRes.error)
                : "发送消息失败",
              sendRes?.error,
              sendRes?.code,
            );
          }
          if (wasActiveDraft) {
            delete state.messagesBySession[draft.id];
            state.draftSession = null;
            state.activeSessionId = realSessionId;
            state.activeWorkspace = {
              hostId: realSession.hostId,
              project: realSession.project,
              cwd: realSession.cwd,
              ...(realSession.isWorktree
                ? { worktreePath: realSession.cwd }
                : {}),
            };
          }
          emit();
          if (draftPendingWorkId) {
            const alreadyBound = createdDshMeta.workId === draftPendingWorkId;
            void onDraftMaterializedForWork?.(
              nodeId,
              realSessionId,
              draftPendingWorkId,
              { alreadyBound },
            );
          }
          onRefreshCommands?.(realSession);
          if (worktreeResult && !worktreeResult.createdNew) {
            onGitRefresh?.(nodeId, worktreeResult.worktreePath, realSessionId);
          }
          if (preparedSlashLine && parsedSlash) {
            const liveSession =
              state.sessions.find((s) => s.id === realSessionId) ?? realSession;
            const cmdRes = await executeSlashCommandOnSession({
              nodeId,
              sessionId: realSessionId,
              session: liveSession,
              parsed: parsedSlash,
              rawContent: content,
              effectiveLine: preparedSlashLine,
              attachments,
              mode,
            });
            // `dispatched` already calls `followActive`; ensure `executed` commands
            // on a newly materialized active DSH draft also subscribe to the stream.
            if (wasActiveDraft && liveSession.status !== "running") {
              void followActive(nodeId, realSessionId);
            }
            void hydrateAndSync(nodeId);
            return cmdRes;
          }
          if (wasActiveDraft) void followActive(nodeId, realSessionId);
          void hydrateAndSync(nodeId);
          if (!preparedSlashLine && !sendRes?.ok) {
            return {
              ok: false,
              error: state.lastError ?? "发送消息失败",
            };
          }
          return { ok: true };
        } finally {
          materializingDrafts.delete(draft);
        }
      }

      if (parsedSlash) {
        let knownCommands = state.commandsBySessionKey?.[sessionId];
        if (
          attachments &&
          attachments.length > 0 &&
          !resolvePlatformCommandName(parsedSlash.name) &&
          !knownCommands &&
          api.commands?.list
        ) {
          const listRes = await safeInvoke(() =>
            api.commands?.list({
              nodeId,
              sessionId,
              ...(session?.provider ? { provider: session.provider } : {}),
              ...(session?.cwd?.trim() ? { cwd: session.cwd.trim() } : {}),
            }),
          );
          if (listRes?.ok && Array.isArray(listRes.data?.commands)) {
            knownCommands = [...listRes.data.commands];
            if (!state.commandsBySessionKey) state.commandsBySessionKey = {};
            state.commandsBySessionKey[sessionId] = knownCommands;
          }
        }
        const descriptor = findSlashCommandDescriptor(
          knownCommands ?? FALLBACK_METIS_PLATFORM_COMMANDS,
          parsedSlash.name,
        );
        const prepared = prepareSlashCommandSubmission(
          parsedSlash,
          descriptor,
          attachments,
        );
        if (!prepared.ok) {
          setSessionActionError(sessionId, nodeId, prepared.error);
          emit();
          return { ok: false, error: prepared.error };
        }
        return await executeSlashCommandOnSession({
          nodeId,
          sessionId,
          session,
          parsed: parsedSlash,
          rawContent: content,
          effectiveLine: prepared.line,
          attachments,
          mode,
        });
      }

      abortingSessions?.delete(sessionId);

      // Route strictly by the materialized session's own runtime adapter — never
      // fall back to global `state.activeProvider` for an existing non-draft
      // session (prevents cold DSH sessions from being hijacked into a new empty
      // ACP session when the user switches the default provider in settings).
      const sessionAdapter = runtimeRegistry.adapterForSession(
        sessionId,
        session,
      );
      const targetProvider = session?.provider;
      if (sessionAdapter.id === "acp") {
        const sessionCaps = resolveSessionRuntimeCapabilities(
          session,
          state.externalEnginesByNode?.[nodeId],
          state.runtimeEnginesByNode?.[nodeId],
        );
        if (mode === "steer" && !sessionCaps.canSteer) {
          const error = "当前引擎不支持运行中插话（Steer），请排队等待本轮结束";
          setSessionActionError(sessionId, nodeId, error);
          emit();
          return { ok: false, error };
        }
        const acpPrepared = wireSourceContentParts
          ? prepareAcpContentParts(wireSourceContentParts, incomingResourceLinks)
          : buildAcpPromptAttachments(mediaComposerAttachments);
        if (!acpPrepared.ok) {
          setSessionActionError(sessionId, nodeId, acpPrepared.error);
          emit();
          return { ok: false, error: acpPrepared.error };
        }

        const wasBusyBeforeSend = Boolean(
          session &&
            (session.status === "running" ||
              session.status === "approval" ||
              session.status === "question"),
        );
        const effectiveAcpMode: "send" | "queue" | "steer" =
          mode === "steer"
            ? "steer"
            : wasBusyBeforeSend || mode === "queue"
              ? "queue"
              : "send";
        const shouldQueueAcp =
          isAcpSessionId(sessionId) &&
          (wasBusyBeforeSend || effectiveAcpMode === "queue");
        const acpDisplayText = content.trim() || serializedText.trim();
        const userMsgId = `u-${Date.now()}`;
        let appendedOptimisticUserMsg = false;

        const appendOptimisticAcpUserMsg = (targetSid: string): void => {
          const list = state.messagesBySession[targetSid] ?? [];
          list.push({
            id: userMsgId,
            seq: nextSeqFor(list),
            role: "user",
            content,
            ...(contextAttachments.length > 0
              ? { attachments: contextAttachments }
              : {}),
            ...(optimisticMediaAttachments.length > 0
              ? { mediaAttachments: optimisticMediaAttachments }
              : {}),
            ...(optimisticContentParts && optimisticContentParts.length > 0
              ? { contentParts: optimisticContentParts }
              : {}),
            timestamp: formatClockTime(Date.now()),
            createdAt: Date.now(),
            mode: effectiveAcpMode,
          });
          state.messagesBySession[targetSid] = list;
          appendedOptimisticUserMsg = true;
          onMessagesMutated?.(targetSid);
          if (session && !session.archived) session.status = "running";
          emit();
        };

        if (!shouldQueueAcp) {
          // Optimistically append user message & enter running state immediately so the
          // UI transitions into the conversation view with zero perceived freeze while
          // the external ACP subprocess cold-starts in the background.
          appendOptimisticAcpUserMsg(sessionId);
        }

        const rollbackAcpOptimistic = (targetSid: string): void => {
          if (appendedOptimisticUserMsg) {
            const curMsgs = state.messagesBySession[targetSid];
            if (curMsgs) {
              state.messagesBySession[targetSid] = curMsgs.filter(
                (m) => m.id !== userMsgId,
              );
            }
            if (session && session.status === "running") {
              const hasOtherActiveActivity =
                wasBusyBeforeSend ||
                Boolean(state.pendingApprovalsBySession[targetSid]) ||
                Boolean(state.pendingQuestionsBySession[targetSid]) ||
                (state.queuedMessagesBySession?.[targetSid]?.length ?? 0) > 0;
              if (!hasOtherActiveActivity) {
                session.status = "idle";
              }
            }
          }
        };

        let activeAcpId = sessionId;
        if (!isAcpSessionId(activeAcpId)) {
          const cwd = session?.cwd?.trim() || "/";
          const created = await safeInvoke(() =>
            api.sessions?.create({
              nodeId,
              provider: targetProvider!,
              cwd,
            }),
          );
          const newAcpId = created?.ok
            ? extractCreatedSessionId(created.data)
            : undefined;
          if (!created?.ok || !newAcpId) {
            rollbackAcpOptimistic(sessionId);
            recordError(created, "启动外部引擎会话失败");
            return {
              ok: false,
              error: state.lastError ?? "启动外部引擎会话失败",
            };
          }
          const effectiveModel =
            session?.model && session.model !== "default"
              ? session.model
              : undefined;
          if (effectiveModel || session?.effort) {
            await safeInvoke(() =>
              api.models?.select({
                nodeId,
                sessionId: newAcpId,
                provider: targetProvider!,
                ...(effectiveModel ? { model: effectiveModel } : {}),
                ...(session?.effort ? { reasoningEffort: session.effort } : {}),
              }),
            );
          }
          if (session?.permissionPreset) {
            const permissionRes = await safeInvoke(() =>
              api.sessions?.setPermission?.({
                nodeId,
                sessionId: newAcpId,
                mode: session.permissionPreset!,
              }),
            );
            if (permissionRes && !permissionRes.ok) {
              rollbackAcpOptimistic(sessionId);
              recordError(permissionRes, "设置权限模式失败");
              return {
                ok: false,
                error: state.lastError ?? "设置权限模式失败",
              };
            }
          }

          activeAcpId = newAcpId;
          if (session) {
            const oldId = session.id;
            session.id = newAcpId;
            session.provider = targetProvider;
            if (state.activeSessionId === oldId)
              state.activeSessionId = newAcpId;
            const prevMsgs = state.messagesBySession[oldId];
            if (prevMsgs) {
              state.messagesBySession[newAcpId] = prevMsgs;
              delete state.messagesBySession[oldId];
            }
            emit();
          }
        }

        const acpLegacyAttachments =
          "legacyAttachments" in acpPrepared
            ? acpPrepared.legacyAttachments
            : acpPrepared.attachments;
        const acpWireContentParts =
          "wireContentParts" in acpPrepared
            ? acpPrepared.wireContentParts
            : undefined;
        const acpResourceLinks =
          "resourceLinks" in acpPrepared && acpPrepared.resourceLinks.length > 0
            ? acpPrepared.resourceLinks
            : incomingResourceLinks;
        const acpWireText =
          "fallbackText" in acpPrepared
            ? acpPrepared.fallbackText
            : serializedText;
        const promptRes = await safeInvoke(() =>
          api.chat?.send({
            nodeId,
            sessionId: activeAcpId,
            text: acpWireText,
            ...(acpLegacyAttachments.length > 0
              ? { attachments: acpLegacyAttachments }
              : {}),
            ...(acpResourceLinks && acpResourceLinks.length > 0
              ? { resourceLinks: acpResourceLinks }
              : {}),
            ...(acpWireContentParts && acpWireContentParts.length > 0
              ? { contentParts: acpWireContentParts }
              : {}),
            mode: effectiveAcpMode,
            async: true,
          }),
        );
        if (!promptRes?.ok) {
          rollbackAcpOptimistic(activeAcpId);
          if (appendedOptimisticUserMsg) {
            onMessagesMutated?.(activeAcpId);
          }
          const error = promptRes?.error?.trim()
            ? formatUserError(promptRes.error)
            : "发送消息到外部引擎失败";
          setSessionActionError(
            activeAcpId,
            nodeId,
            error,
            promptRes?.error,
            promptRes?.code,
          );
          emit();
          return { ok: false, error };
        }
        const promptData = promptRes.data as
          | { readonly queued?: boolean; readonly queueItemId?: string }
          | undefined;
        const serverQueued = promptData?.queued === true;
        const serverExplicitNotQueued = promptData?.queued === false;
        if (
          serverQueued ||
          (!serverExplicitNotQueued &&
            shouldQueueAcp &&
            session?.status !== "idle")
        ) {
          if (appendedOptimisticUserMsg) {
            const curMsgs = state.messagesBySession[activeAcpId];
            if (curMsgs) {
              state.messagesBySession[activeAcpId] = curMsgs.filter(
                (m) => m.id !== userMsgId,
              );
              onMessagesMutated?.(activeAcpId);
            }
          }
          const queuedMap =
            state.queuedMessagesBySession ??
            ((
              state as {
                queuedMessagesBySession?: Record<
                  string,
                  readonly QueuedMessageItem[]
                >;
              }
            ).queuedMessagesBySession = {});
          const curQueue = queuedMap[activeAcpId] ?? [];
          const realQueueId = promptData?.queueItemId?.trim();
          const alreadyPresent = realQueueId
            ? curQueue.some((item) => item.id === realQueueId)
            : false;
          if (!alreadyPresent) {
            const nextItem: QueuedMessageItem = {
              id:
                realQueueId ||
                `opt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              queue: "next-turn",
              text: acpDisplayText || "[附件]",
              createdAt: Date.now(),
            };
            const nextQueue = [...curQueue, nextItem];
            queuedMap[activeAcpId] = nextQueue;
            if (session) session.queuedCount = nextQueue.length;
          }
          emit();
        } else if (!appendedOptimisticUserMsg) {
          appendOptimisticAcpUserMsg(activeAcpId);
        }
        abortingSessions?.delete(activeAcpId);
        optimisticRunningUntil?.set(activeAcpId, Date.now() + 8_000);
        acpPoller?.startPolling(nodeId, activeAcpId);
        return { ok: true };
      }

      const isBusy = Boolean(
        session &&
        (session.status === "running" ||
          session.status === "approval" ||
          session.status === "question"),
      );
      const shouldQueue = isBusy || mode === "queue";
      const displayText = content.trim() || serializedText.trim();
      const prevRealQueuedCount = shouldQueue
        ? (state.queuedMessagesBySession?.[sessionId] ?? []).filter(
            (q) => !q.id.startsWith("opt-") && q.text.trim() === displayText,
          ).length
        : 0;

      const isSubagent = session?.origin === "subagent";
      let dshWireText = serializedText;
      let dshWireAttachments: readonly Record<string, unknown>[] | undefined;
      let dshWireContentParts: readonly MetisPromptContentPart[] | undefined;

      if (wireSourceContentParts) {
        const dshOrderedRes = await prepareDshContentParts({
          api,
          nodeId,
          sessionId,
          isSubagent,
          contentParts: wireSourceContentParts,
        });
        if (!dshOrderedRes.ok) {
          setSessionActionError(sessionId, nodeId, dshOrderedRes.error);
          emit();
          return { ok: false, error: dshOrderedRes.error };
        }
        dshWireText = dshOrderedRes.fallbackText;
        dshWireContentParts = dshOrderedRes.wireContentParts;
        dshWireAttachments =
          dshOrderedRes.legacyParts.length > 0
            ? dshOrderedRes.legacyParts
            : undefined;
      } else {
        const dshPartsRes = await buildDshMultimodalAttachments({
          api,
          nodeId,
          sessionId,
          isSubagent,
          mediaAttachments: mediaComposerAttachments,
        });
        if (!dshPartsRes.ok) {
          setSessionActionError(sessionId, nodeId, dshPartsRes.error);
          emit();
          return { ok: false, error: dshPartsRes.error };
        }
        dshWireAttachments =
          dshPartsRes.parts.length > 0 ? dshPartsRes.parts : undefined;
      }
      const clientTimeZone = isSubagent
        ? (() => {
            try {
              return Intl.DateTimeFormat().resolvedOptions().timeZone;
            } catch {
              return undefined;
            }
          })()
        : undefined;
      const req = {
        nodeId,
        sessionId,
        text: dshWireText,
        attachments: dshWireAttachments,
        ...(dshWireContentParts && dshWireContentParts.length > 0
          ? { contentParts: dshWireContentParts }
          : {}),
        ...(incomingResourceLinks && incomingResourceLinks.length > 0
          ? { resourceLinks: incomingResourceLinks }
          : {}),
        ...(isSubagent
          ? {
              isSubagent: true,
              subagentMode: session?.subagentMode ?? ("unknown" as const),
              ...(clientTimeZone ? { clientTimeZone } : {}),
            }
          : {}),
      };
      const res = await safeInvoke(() =>
        mode === "steer"
          ? api.chat?.steer(req)
          : mode === "queue"
            ? api.chat?.queue(req)
            : api.chat?.send(req),
      );
      if (!res?.ok) {
        const error = res?.error?.trim()
          ? formatUserError(res.error)
          : "发送消息失败";
        setSessionActionError(sessionId, nodeId, error, res?.error, res?.code);
        emit();
        return { ok: false, error };
      }
      if (shouldQueue) {
        const queuedMap =
          state.queuedMessagesBySession ??
          ((
            state as {
              queuedMessagesBySession?: Record<
                string,
                readonly QueuedMessageItem[]
              >;
            }
          ).queuedMessagesBySession = {});
        const curQueue = queuedMap[sessionId] ?? [];
        const curRealQueuedCount = curQueue.filter(
          (q) => !q.id.startsWith("opt-") && q.text.trim() === displayText,
        ).length;
        if (curRealQueuedCount <= prevRealQueuedCount) {
          const optItem: QueuedMessageItem = {
            id: `opt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            queue: mode === "steer" ? "next-step" : "next-turn",
            text: displayText || "[附件]",
            createdAt: Date.now(),
          };
          const nextQueue = [...curQueue, optItem];
          queuedMap[sessionId] = nextQueue;
          if (session) session.queuedCount = nextQueue.length;
        }
        emit();
        return { ok: true };
      }
      const list = state.messagesBySession[sessionId] ?? [];
      const hadNoLocalMessages = list.length === 0;
      list.push({
        id: `u-${Date.now()}`,
        seq: nextSeqFor(list),
        role: "user",
        content,
        ...(contextAttachments.length > 0
          ? { attachments: contextAttachments }
          : {}),
        ...(optimisticMediaAttachments.length > 0
          ? { mediaAttachments: optimisticMediaAttachments }
          : {}),
        ...(optimisticContentParts && optimisticContentParts.length > 0
          ? { contentParts: optimisticContentParts }
          : {}),
        timestamp: formatClockTime(Date.now()),
        createdAt: Date.now(),
        mode,
      });
      state.messagesBySession[sessionId] = list;
      onMessagesMutated?.(sessionId);
      if (session && !session.archived) {
        if (!session.title || session.title === DEFAULT_SESSION_TITLE) {
          const optimisticTitle = buildOptimisticSessionTitle(content);
          if (optimisticTitle) session.title = optimisticTitle;
        }
        session.status = "running";
        optimisticRunningUntil?.set(sessionId, Date.now() + 8_000);
      }
      emit();
      if (hadNoLocalMessages) {
        void followActive(nodeId, sessionId);
      }
      return { ok: true };
    },
  };

  return actions;
}
