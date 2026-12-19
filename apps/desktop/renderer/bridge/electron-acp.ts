import {
  parseHostSessionConfigOptionType,
  parseMetisCompactionStatus,
  parseMetisNoticeSeverity,
  parseMetisPlanEntryPriority,
  parseMetisPlanEntryStatus,
  parseMetisQuestionMode,
  sanitizeExternalElicitationUrl,
  type HostElicitationFieldSchema,
  type HostElicitationFormSchema,
  type HostSessionConfigChoice,
  type HostSessionConfigOption,
  type HostSessionEventsResponse,
  type MetisPlanEntry,
  type MetisPlanSnapshot,
} from "@metis/protocol/runtime";
import {
  bumpDiffRevision,
  formatClockTime,
  formatRelativeTime,
  parseSubagentCatalog,
  parseSubagentTiming,
} from "./dsh-normalizers";
import { formatTokenCount } from "./dsh-telemetry";
import {
  safeInvoke,
  type ElectronDesktopApi,
  type ElectronIpcResult,
} from "./electron-ipc-types";
import {
  applyMetisSessionEventsToDesktopState,
  resetMetisSessionEventsCursor,
} from "./runtime-events";
import { buildSafeImageDataUrl } from "./media-attachments";
import {
  mergeOptimisticMediaAttachments,
  optimisticMatchesAuthoritative,
} from "./optimistic-matching";
import {
  findAcpModeConfigOption,
  mapAcpConfigOptionsToMode,
  mapAcpModeValue,
  normalizePermissionMode,
} from "./permission-modes";
import {
  normalizeAcpAvailableCommands,
  slashCommandsSignature,
} from "./slash-commands";
import {
  convertExternalEngineToProviderQuota,
  convertRawQuotaUpdateToProviderSnapshot,
  upsertExternalEngineInState,
  upsertNodeQuotaSnapshot,
} from "./quota-store";
import { nextSeqFor } from "./snapshot-utils";
import type {
  AssistantBlock,
  DesktopSnapshot,
  ExternalEngineInfo,
  HostNode,
  MessageItem,
  MessageMediaAttachment,
  ModelCatalogEntry,
  PendingApproval,
  PendingQuestion,
  SessionItem,
  SessionTelemetry,
  ToolCallItem,
} from "./types";
import type { ExternalEngineModelInfo } from "./types-models";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

export const isAcpProvider = (provider?: string): boolean =>
  Boolean(provider && provider.startsWith("acp:"));
export const acpDriverIdFromProvider = (provider: string): string =>
  provider.slice("acp:".length);
export const isAcpSessionId = (sessionId?: string | null): boolean =>
  Boolean(sessionId && sessionId.startsWith("acp-"));

const ACP_TOOL_PREVIEW_MAX_CHARS = 1200;
const DEFAULT_ACTIVE_POLL_INTERVAL_MS = 250;
const DEFAULT_CHILD_WAIT_POLL_INTERVAL_MS = 1000;
const ACP_FILE_MODIFYING_KINDS = new Set([
  "edit",
  "delete",
  "move",
  "execute",
]);
const ACP_FILE_MODIFYING_TOOL_NAME_RE =
  /(?:^|[_:/.-])(?:edit|write|patch|apply[_-]?patch|delete|remove|rm|unlink|move|mv|rename|create[_-]?file|replace|insert|multi[_-]?edit|str[_-]?replace|notebook[_-]?edit|bash|shell|sh|zsh|cmd|pwsh|powershell|terminal|exec|run[_-]?command|execute[_-]?command|command)(?:$|[_:/.-])/i;

function isCancelledStopReason(reason: string | undefined): boolean {
  if (!reason) return false;
  const lower = reason.trim().toLowerCase();
  return lower === "cancelled" || lower === "canceled" || lower === "aborted";
}

const SUBAGENT_SUMMARY_TOOL_NAMES = new Set([
  "invoke_subagent",
  "spawn_subagent",
  "spawn_agent",
  "spawnagent",
  "subagent",
  "sub_agent",
  "run_subagent",
  "call_subagent",
  "delegate",
  "delegate_task",
  "task",
  "agent",
]);

function normalizeAcpMediaAttachments(
  raw: unknown,
  prefix: string,
): MessageMediaAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: MessageMediaAttachment[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isRec(item)) continue;
    const type = str(item.type);
    if (type === "image") {
      const mediaType =
        str(item.mediaType) ?? str(item.mimeType) ?? "image/png";
      const rawData =
        typeof item.data === "string" && item.data.trim().length > 0
          ? item.data.trim()
          : undefined;
      const dataUrl = buildSafeImageDataUrl(rawData, mediaType);
      const name = str(item.name);
      const bytes = num(item.bytes);
      const width = num(item.width);
      const height = num(item.height);
      const attachmentId = str(item.attachmentId);
      if (!dataUrl && !attachmentId) continue;
      out.push({
        id: attachmentId ?? `${prefix}-img-${i + 1}`,
        kind: "image",
        mediaType,
        ...(name ? { name } : {}),
        ...(bytes !== undefined ? { bytes } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(attachmentId ? { attachmentId } : {}),
        ...(dataUrl ? { dataUrl } : {}),
      });
    } else if (type === "file") {
      const name = str(item.name) ?? "文件";
      const mediaType = str(item.mediaType) ?? str(item.mimeType);
      const bytes = num(item.bytes);
      const attachmentId = str(item.attachmentId);
      out.push({
        id: attachmentId ?? `${prefix}-file-${i + 1}`,
        kind: "file",
        ...(mediaType ? { mediaType } : {}),
        name,
        ...(bytes !== undefined ? { bytes } : {}),
        ...(attachmentId ? { attachmentId } : {}),
      });
    }
  }
  return out;
}

function normalizeAcpSubagentMode(
  raw: unknown,
): "one-shot" | "continuable" | "unknown" | undefined {
  if (raw === "one-shot" || raw === "continuable" || raw === "unknown") {
    return raw;
  }
  return undefined;
}

function mapAcpStateToSessionStatus(
  rawState?: string,
  hasPendingPerms?: boolean,
  archived?: boolean,
  hasPendingElicitations?: boolean,
): SessionItem["status"] {
  if (archived) return "archived";
  if (hasPendingPerms) return "approval";
  if (hasPendingElicitations) return "question";
  const lower = rawState?.trim().toLowerCase();
  if (
    lower === "running" ||
    lower === "active" ||
    lower === "in_progress" ||
    lower === "busy" ||
    lower === "alive"
  ) {
    return "running";
  }
  if (
    lower === "requires_action" ||
    lower === "waiting_permission" ||
    lower === "waiting_for_permission" ||
    lower === "paused"
  ) {
    return "approval";
  }
  if (lower === "waiting_elicitation" || lower === "question") {
    return "question";
  }
  return "idle";
}

function extractAcpDriverId(sessionId: string, provider?: string): string {
  if (provider && isAcpProvider(provider)) {
    const fromProvider = acpDriverIdFromProvider(provider).trim();
    if (fromProvider) return fromProvider;
  }
  const subMatch = /^acp-(.+?)-sub-/.exec(sessionId);
  if (subMatch?.[1]) return subMatch[1];
  const uuidMatch =
    /^acp-(.+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(
      sessionId,
    );
  if (uuidMatch?.[1]) return uuidMatch[1];
  if (sessionId.startsWith("acp-")) {
    const seg = sessionId.slice("acp-".length).split("-")[0]?.trim();
    if (seg) return seg;
  }
  return "acp";
}

function toChildMetisSessionId(
  rawChildId: string,
  parentSessionId: string,
  parentProvider?: string,
): string {
  const trimmed = rawChildId.trim();
  if (trimmed.startsWith("acp-")) return trimmed;
  const driverId = extractAcpDriverId(parentSessionId, parentProvider);
  return `acp-${driverId}-sub-${trimmed}`;
}

function formatToolPreview(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    return value.length > 0
      ? value.slice(0, ACP_TOOL_PREVIEW_MAX_CHARS)
      : undefined;
  }
  try {
    const serialized = JSON.stringify(value);
    if (!serialized) return undefined;
    return serialized.slice(0, ACP_TOOL_PREVIEW_MAX_CHARS);
  } catch {
    return undefined;
  }
}

function extractNestedText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map(extractNestedText).join("");
  }
  if (isRec(value)) {
    if (typeof value.text === "string") return value.text;
    if (value.content !== undefined) return extractNestedText(value.content);
  }
  return "";
}

function extractTextFromToolContent(content: unknown): string | undefined {
  if (content === undefined || content === null) return undefined;
  if (typeof content === "string") {
    return content.length > 0 ? content : undefined;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (isRec(item) && item.type === "session") continue;
      const text = extractNestedText(item);
      if (text.length > 0) parts.push(text);
    }
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (isRec(content) && content.type !== "session") {
    const text = extractNestedText(content);
    return text.length > 0 ? text : undefined;
  }
  return undefined;
}

function parseInputRecord(rawInput: unknown): Rec | null {
  if (isRec(rawInput)) return rawInput;
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRec(parsed)) return parsed;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function formatSubagentToolSummary(
  toolName: string,
  rawInput: unknown,
  isSubagentTool?: boolean,
): string | undefined {
  const inputRec = parseInputRecord(rawInput);
  if (!inputRec) return undefined;
  const normName = toolName.trim().toLowerCase();
  const isSubagent =
    Boolean(isSubagentTool) ||
    SUBAGENT_SUMMARY_TOOL_NAMES.has(normName) ||
    (normName.includes("subagent") && !normName.includes("manage"));
  const role = str(inputRec.Role) ?? str(inputRec.role);
  const typeName = str(inputRec.TypeName) ?? str(inputRec.typeName);
  if (role && typeName) {
    return role.toLowerCase() === typeName.toLowerCase()
      ? role
      : `${role} (${typeName})`;
  }
  if (role) return role;
  if (isSubagent) {
    const label =
      str(inputRec.Label) ??
      str(inputRec.label) ??
      str(inputRec.Name) ??
      str(inputRec.name) ??
      str(inputRec.Title) ??
      str(inputRec.title);
    if (label && typeName) {
      return label.toLowerCase() === typeName.toLowerCase()
        ? label
        : `${label} (${typeName})`;
    }
    if (label) return label;
    if (typeName) return typeName;
  }
  return undefined;
}

function isGenericToolSummary(summary: string, toolName: string): boolean {
  const normSummary = summary.trim().toLowerCase();
  const normTool = toolName.trim().toLowerCase();
  if (!normSummary || normSummary === "tool") return true;
  if (!normTool) return false;
  return (
    normSummary === normTool ||
    normSummary === `run ${normTool}` ||
    normSummary === `running ${normTool}` ||
    normSummary === `call ${normTool}`
  );
}

function upsertSubagentChildEntry(
  parent: SessionItem,
  entry: {
    readonly id: string;
    readonly mode: "one-shot" | "continuable" | "external" | "unknown";
    readonly createdAt?: number;
    readonly label?: string;
    readonly name?: string;
  },
): void {
  const list = parent.subagentChildren ? [...parent.subagentChildren] : [];
  const idx = list.findIndex((c) => c.id === entry.id);
  if (idx >= 0) {
    const prev = list[idx]!;
    list[idx] = {
      id: entry.id,
      mode: prev.mode !== "unknown" ? prev.mode : entry.mode,
      ...(prev.createdAt !== undefined
        ? { createdAt: prev.createdAt }
        : entry.createdAt !== undefined
          ? { createdAt: entry.createdAt }
          : {}),
      ...(entry.label
        ? { label: entry.label }
        : prev.label
          ? { label: prev.label }
          : {}),
      ...(entry.name
        ? { name: entry.name }
        : prev.name
          ? { name: prev.name }
          : {}),
    };
  } else {
    list.push({
      id: entry.id,
      mode: entry.mode,
      ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}),
      ...(entry.label ? { label: entry.label } : {}),
      ...(entry.name ? { name: entry.name } : {}),
    });
  }
  parent.subagentChildren = list;
}

export function normalizeAcpPlanSnapshot(
  raw: unknown,
): MetisPlanSnapshot | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!isRec(raw)) return undefined;
  if (raw.removed === true) return null;
  const rawEntries = Array.isArray(raw.entries) ? raw.entries : [];
  const entries: MetisPlanEntry[] = [];
  for (const item of rawEntries) {
    if (!isRec(item)) continue;
    const content = str(item.content) ?? str(item.title) ?? str(item.text);
    if (!content) continue;
    const status = parseMetisPlanEntryStatus(item.status) ?? "pending";
    const priority = parseMetisPlanEntryPriority(item.priority);
    const id = str(item.id);
    entries.push({
      ...(id ? { id } : {}),
      content,
      ...(priority ? { priority } : {}),
      status,
    });
  }
  if (entries.length === 0) return null;
  const planId = str(raw.planId);
  const title = str(raw.title);
  const updatedAtMs = num(raw.updatedAtMs);
  return {
    ...(planId ? { planId } : {}),
    ...(title ? { title } : {}),
    entries,
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
  };
}

export function normalizeAcpConfigOptions(
  raw: unknown,
): HostSessionConfigOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: HostSessionConfigOption[] = [];
  for (const item of raw) {
    if (!isRec(item)) continue;
    const id = str(item.id);
    if (!id) continue;
    const name = str(item.name) ?? id;
    const description = str(item.description);
    const category = str(item.category);
    const parsedType = parseHostSessionConfigOptionType(item.type);
    const type: HostSessionConfigOption["type"] =
      parsedType ??
      (typeof item.currentValue === "boolean" ? "boolean" : "select");
    const currentValue: string | boolean =
      type === "boolean"
        ? item.currentValue === true || item.currentValue === "true"
        : typeof item.currentValue === "string"
          ? item.currentValue
          : item.currentValue !== undefined && item.currentValue !== null
            ? String(item.currentValue)
            : "";
    const defaultValue: string | boolean | undefined =
      type === "boolean"
        ? typeof item.defaultValue === "boolean"
          ? item.defaultValue
          : undefined
        : typeof item.defaultValue === "string"
          ? item.defaultValue
          : undefined;
    let options: HostSessionConfigChoice[] | undefined;
    if (Array.isArray(item.options)) {
      const choices: HostSessionConfigChoice[] = [];
      for (const opt of item.options) {
        if (!isRec(opt)) continue;
        // Support grouped ACP option shapes (`{ group, name, options: [...] }`)
        if (Array.isArray(opt.options)) {
          const groupLabel = str(opt.name) ?? str(opt.group);
          for (const sub of opt.options) {
            if (!isRec(sub)) continue;
            const subVal = str(sub.value);
            if (!subVal) continue;
            choices.push({
              value: subVal,
              name: str(sub.name) ?? subVal,
              ...(str(sub.description)
                ? { description: str(sub.description) }
                : {}),
              ...(groupLabel ? { group: groupLabel } : {}),
            });
          }
          continue;
        }
        const optVal = str(opt.value);
        if (!optVal) continue;
        choices.push({
          value: optVal,
          name: str(opt.name) ?? optVal,
          ...(str(opt.description)
            ? { description: str(opt.description) }
            : {}),
          ...(str(opt.group) ? { group: str(opt.group) } : {}),
        });
      }
      if (choices.length > 0) options = choices;
    }
    out.push({
      id,
      name,
      ...(description ? { description } : {}),
      ...(category ? { category } : {}),
      type,
      currentValue,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(options ? { options } : {}),
    });
  }
  return out;
}

function normalizeAcpElicitationFieldSchema(
  raw: unknown,
): HostElicitationFieldSchema | undefined {
  if (!isRec(raw)) return undefined;
  const rawType = str(raw.type)?.toLowerCase();
  if (
    rawType !== "string" &&
    rawType !== "number" &&
    rawType !== "integer" &&
    rawType !== "boolean" &&
    rawType !== "array"
  ) {
    return undefined;
  }
  const title = str(raw.title);
  const description = str(raw.description);
  const format = str(raw.format);
  const enumVals = Array.isArray(raw.enum)
    ? raw.enum.filter((v): v is string => typeof v === "string")
    : undefined;
  const enumNames = Array.isArray(raw.enumNames)
    ? raw.enumNames.filter((v): v is string => typeof v === "string")
    : undefined;
  const minLength = num(raw.minLength);
  const maxLength = num(raw.maxLength);
  const minimum = num(raw.minimum);
  const maximum = num(raw.maximum);
  const defaultVal =
    typeof raw.default === "string" ||
    typeof raw.default === "number" ||
    typeof raw.default === "boolean"
      ? raw.default
      : Array.isArray(raw.default)
        ? raw.default.filter((v): v is string => typeof v === "string")
        : undefined;
  let items: HostElicitationFieldSchema["items"];
  if (isRec(raw.items)) {
    const itemEnum = Array.isArray(raw.items.enum)
      ? raw.items.enum.filter((v): v is string => typeof v === "string")
      : undefined;
    const itemEnumNames = Array.isArray(raw.items.enumNames)
      ? raw.items.enumNames.filter((v): v is string => typeof v === "string")
      : undefined;
    items = {
      ...(raw.items.type === "string" ? { type: "string" as const } : {}),
      ...(itemEnum ? { enum: itemEnum } : {}),
      ...(itemEnumNames ? { enumNames: itemEnumNames } : {}),
    };
  }
  return {
    type: rawType,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(format ? { format } : {}),
    ...(enumVals ? { enum: enumVals } : {}),
    ...(enumNames ? { enumNames } : {}),
    ...(minLength !== undefined ? { minLength } : {}),
    ...(maxLength !== undefined ? { maxLength } : {}),
    ...(minimum !== undefined ? { minimum } : {}),
    ...(maximum !== undefined ? { maximum } : {}),
    ...(defaultVal !== undefined ? { default: defaultVal } : {}),
    ...(items ? { items } : {}),
  };
}

function normalizeAcpElicitationFormSchema(
  raw: unknown,
): HostElicitationFormSchema | undefined {
  if (!isRec(raw) || !isRec(raw.properties)) return undefined;
  const properties: Record<string, HostElicitationFieldSchema> = {};
  for (const [key, val] of Object.entries(raw.properties)) {
    const field = normalizeAcpElicitationFieldSchema(val);
    if (field) properties[key] = field;
  }
  const title = str(raw.title);
  const description = str(raw.description);
  const required = Array.isArray(raw.required)
    ? raw.required.filter((v): v is string => typeof v === "string")
    : undefined;
  return {
    type: "object",
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    properties,
    ...(required && required.length > 0 ? { required } : {}),
  };
}

export function normalizeAcpPendingElicitation(
  raw: unknown,
  sessionId: string,
): PendingQuestion | null {
  if (!isRec(raw)) return null;
  const requestId = str(raw.requestId) ?? str(raw.elicitationId) ?? str(raw.id);
  if (!requestId) return null;
  const mode = parseMetisQuestionMode(raw.mode) ?? (str(raw.url) ? "url" : "form");
  const title = str(raw.title);
  const message =
    typeof raw.message === "string" ? raw.message : undefined;
  const prompt =
    (typeof raw.prompt === "string" && raw.prompt) ||
    message ||
    title ||
    "";
  const rawUrl = typeof raw.url === "string" ? raw.url.trim() : undefined;
  const safeUrl = rawUrl
    ? (() => {
        const check = sanitizeExternalElicitationUrl(rawUrl);
        return check.safe && check.url ? check.url : rawUrl;
      })()
    : undefined;
  const schema = normalizeAcpElicitationFormSchema(raw.schema);
  const awaitingExternal =
    typeof raw.awaitingExternal === "boolean"
      ? raw.awaitingExternal
      : mode === "url"
        ? true
        : undefined;
  const source = raw.source === "dsh" || raw.source === "acp" ? raw.source : "acp";
  return {
    id: requestId,
    sessionId,
    prompt,
    options: [],
    mode,
    ...(title ? { title } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(schema ? { schema } : {}),
    ...(safeUrl ? { url: safeUrl } : {}),
    source,
    ...(awaitingExternal !== undefined ? { awaitingExternal } : {}),
  };
}

function deriveModelsFromConfigOptions(
  configOptions: readonly HostSessionConfigOption[] | undefined,
): ExternalEngineModelInfo[] {
  if (!configOptions || configOptions.length === 0) return [];
  const modelOpt =
    configOptions.find(
      (opt) =>
        opt.category?.trim().toLowerCase() === "model" &&
        (opt.options?.length ?? 0) > 0,
    ) ??
    configOptions.find(
      (opt) =>
        opt.id.trim().toLowerCase() === "model" &&
        (opt.options?.length ?? 0) > 0,
    );
  if (!modelOpt?.options || modelOpt.options.length === 0) return [];

  const effortOpt = configOptions.find((opt) => {
    if (!opt.options || opt.options.length === 0) return false;
    const idLower = opt.id.trim().toLowerCase();
    const catLower = opt.category?.trim().toLowerCase() ?? "";
    return (
      idLower === "thought_level" ||
      idLower === "thoughtlevel" ||
      idLower === "reasoning_effort" ||
      idLower === "thinking_level" ||
      idLower === "effort" ||
      catLower.includes("thought") ||
      catLower.includes("reason") ||
      catLower.includes("think") ||
      catLower.includes("effort")
    );
  });
  const efforts = effortOpt?.options?.map((c) => ({
    id: c.value,
    label: c.name,
  }));
  const defaultEffort =
    typeof effortOpt?.defaultValue === "string"
      ? effortOpt.defaultValue
      : typeof effortOpt?.currentValue === "string"
        ? effortOpt.currentValue
        : undefined;

  const models: ExternalEngineModelInfo[] = [];
  const seen = new Set<string>();
  for (const choice of modelOpt.options) {
    const id = choice.value.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      displayName: choice.name.trim() || id,
      ...(efforts && efforts.length > 0 ? { efforts } : {}),
      ...(defaultEffort ? { defaultEffort } : {}),
    });
  }
  return models;
}

export function buildExternalModelEntries(
  engines: readonly ExternalEngineInfo[],
  sessions?: readonly SessionItem[],
): ModelCatalogEntry[] {
  const entries: ModelCatalogEntry[] = [];
  for (const engine of engines) {
    if (!engine.enabled || engine.status !== "ready") continue;
    const provider = `acp:${engine.id}`;
    const explicitModels = (engine.models ?? []).filter(
      (m) => m.id.trim().length > 0,
    );
    const realExplicitModels = explicitModels.filter(
      (m) => m.id.trim().toLowerCase() !== "default",
    );
    let resolvedModels: readonly ExternalEngineModelInfo[] =
      realExplicitModels.length > 0 ? realExplicitModels : [];

    if (resolvedModels.length === 0) {
      const fromEngineConfig = deriveModelsFromConfigOptions(
        engine.defaultConfigOptions ?? engine.configOptions,
      );
      if (fromEngineConfig.length > 0) {
        resolvedModels = fromEngineConfig;
      }
    }

    if (resolvedModels.length === 0 && sessions && sessions.length > 0) {
      for (const sess of sessions) {
        if (sess.provider !== provider || !sess.configOptions) continue;
        const fromSessionConfig = deriveModelsFromConfigOptions(
          sess.configOptions,
        );
        if (fromSessionConfig.length > 0) {
          resolvedModels = fromSessionConfig;
          break;
        }
      }
    }

    const models: readonly ExternalEngineModelInfo[] =
      resolvedModels.length > 0
        ? resolvedModels
        : explicitModels.length > 0
          ? explicitModels
          : [{ id: "default", displayName: `${engine.displayName} (Default)` }];

    for (const m of models) {
      const efforts = m.efforts ?? [];
      entries.push({
        id: m.id,
        provider,
        providerName: engine.displayName,
        displayName: m.displayName,
        contextWindow: m.contextWindow,
        supportsTools: true,
        supportsVision: true,
        reasoning:
          efforts.length > 1
            ? {
                kind: "levels",
                levels: efforts.map((e) => ({ id: e.id, label: e.label })),
                ...(m.defaultEffort ? { defaultLevel: m.defaultEffort } : {}),
              }
            : { kind: "none" },
        configured: true,
      });
    }
  }
  return entries;
}

import {
  isLikelyManagedWorktreePath,
  pathBaseName,
  resolveMainRepoRootFromGit,
  sameWorkspacePath,
} from "./path-utils";

function extractAcpConfigModelAndEffort(configOptions: unknown): {
  readonly model?: string;
  readonly effort?: string;
} {
  if (!Array.isArray(configOptions)) return {};
  let model: string | undefined;
  let effort: string | undefined;
  for (const item of configOptions) {
    if (!isRec(item)) continue;
    const val = str(item.currentValue);
    if (!val) continue;
    const idLower = str(item.id)?.toLowerCase();
    const catLower = str(item.category)?.toLowerCase();
    if (!model && (idLower === "model" || catLower === "model")) {
      model = val;
    } else if (
      !effort &&
      (idLower === "thought_level" ||
        idLower === "thoughtlevel" ||
        idLower === "reasoning_effort" ||
        catLower === "thought_level" ||
        catLower === "reasoning")
    ) {
      effort = val;
    }
  }
  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

function applyAcpUsageToTelemetry(
  telemetry: SessionTelemetry,
  rawUsage: unknown,
): boolean {
  if (!isRec(rawUsage)) return false;
  let changed = false;
  const used = num(rawUsage.contextUsedTokens);
  const size = num(rawUsage.contextWindowTokens);
  const inp = num(rawUsage.inputTokens) ?? num(rawUsage.uncachedInputTokens);
  const out = num(rawUsage.outputTokens);
  const cacheRead =
    num(rawUsage.cachedReadTokens) ?? num(rawUsage.cacheReadTokens);
  const cacheWrite =
    num(rawUsage.cachedWriteTokens) ?? num(rawUsage.cacheWriteTokens);
  const thought =
    num(rawUsage.thoughtTokens) ?? num(rawUsage.reasoningTokens);
  const rawCostUsd = num(rawUsage.costUsd);
  const rawCurrency = str(rawUsage.costCurrency)?.toUpperCase();

  if (used !== undefined && used >= 0) {
    const rounded = Math.round(used);
    if (telemetry.contextUsedTokens !== rounded) {
      telemetry.contextUsedTokens = rounded;
      changed = true;
    }
  }
  if (size !== undefined && size > 0) {
    const rounded = Math.round(size);
    if (telemetry.contextWindow !== rounded) {
      telemetry.contextWindow = rounded;
      changed = true;
    }
  }
  const effUsed = telemetry.contextUsedTokens;
  const effSize = telemetry.contextWindow;
  if (effUsed !== undefined && effUsed > 0) {
    const nextPct =
      effSize && effSize > 0
        ? Math.min(100, Math.round((effUsed / effSize) * 100))
        : 0;
    const nextTokens =
      effSize && effSize > 0
        ? `${formatTokenCount(effUsed)} / ${formatTokenCount(effSize)}`
        : formatTokenCount(effUsed);
    if (telemetry.contextPct !== nextPct) {
      telemetry.contextPct = nextPct;
      changed = true;
    }
    if (telemetry.contextTokens !== nextTokens) {
      telemetry.contextTokens = nextTokens;
      changed = true;
    }
  }

  if (inp !== undefined && inp >= 0) {
    const rounded = Math.round(inp);
    if (telemetry.uncachedInputTokens !== rounded) {
      telemetry.uncachedInputTokens = rounded;
      changed = true;
    }
  }
  if (out !== undefined && out >= 0) {
    const rounded = Math.round(out);
    if (telemetry.outputTokens !== rounded) {
      telemetry.outputTokens = rounded;
      changed = true;
    }
  }
  if (cacheRead !== undefined && cacheRead >= 0) {
    const rounded = Math.round(cacheRead);
    if (telemetry.cacheReadTokens !== rounded) {
      telemetry.cacheReadTokens = rounded;
      changed = true;
    }
  }
  if (cacheWrite !== undefined && cacheWrite >= 0) {
    const rounded = Math.round(cacheWrite);
    if (telemetry.cacheWriteTokens !== rounded) {
      telemetry.cacheWriteTokens = rounded;
      changed = true;
    }
  }
  if (thought !== undefined && thought >= 0) {
    const rounded = Math.round(thought);
    if (telemetry.thoughtTokens !== rounded) {
      telemetry.thoughtTokens = rounded;
      changed = true;
    }
  }
  if (rawCurrency && rawCurrency !== "USD") {
    if (telemetry.costCurrency !== rawCurrency) {
      telemetry.costCurrency = rawCurrency;
      changed = true;
    }
    if (telemetry.costUsd !== undefined) {
      delete telemetry.costUsd;
      changed = true;
    }
  } else {
    if (rawCurrency === "USD" && telemetry.costCurrency !== "USD") {
      telemetry.costCurrency = "USD";
      changed = true;
    }
    if (rawCostUsd !== undefined && rawCostUsd >= 0) {
      if (telemetry.costUsd !== rawCostUsd) {
        telemetry.costUsd = rawCostUsd;
        changed = true;
      }
      if (telemetry.costCurrency && telemetry.costCurrency !== "USD") {
        telemetry.costCurrency = "USD";
        changed = true;
      }
    }
  }
  if (
    inp !== undefined ||
    cacheRead !== undefined ||
    cacheWrite !== undefined
  ) {
    const totalIn =
      (telemetry.uncachedInputTokens ?? 0) +
      (telemetry.cacheReadTokens ?? 0) +
      (telemetry.cacheWriteTokens ?? 0);
    const nextCachePct =
      totalIn > 0
        ? Math.round(((telemetry.cacheReadTokens ?? 0) / totalIn) * 100)
        : 0;
    if (telemetry.cacheHitPct !== nextCachePct) {
      telemetry.cacheHitPct = nextCachePct;
      changed = true;
    }
  }
  return changed;
}

function applyAcpTurnTelemetryToTelemetry(
  telemetry: SessionTelemetry,
  rawTelemetry: unknown,
): boolean {
  if (!isRec(rawTelemetry)) return false;
  let changed = false;
  const tps = num(rawTelemetry.estimatedTokPerSec);
  const ttft = num(rawTelemetry.ttftMs);
  const llmMs = num(rawTelemetry.llmMs);
  const toolMs = num(rawTelemetry.toolDurationMs);
  const totalMs = num(rawTelemetry.totalMs);
  const thinkingMs = num(rawTelemetry.thinkingMs);
  if (tps !== undefined && tps >= 0 && telemetry.tokPerSec !== tps) {
    telemetry.tokPerSec = tps;
    changed = true;
  }
  if (ttft !== undefined && ttft >= 0 && telemetry.ttftMs !== Math.round(ttft)) {
    telemetry.ttftMs = Math.round(ttft);
    changed = true;
  }
  if (llmMs !== undefined && llmMs >= 0 && telemetry.llmMs !== Math.round(llmMs)) {
    telemetry.llmMs = Math.round(llmMs);
    changed = true;
  }
  if (
    toolMs !== undefined &&
    toolMs >= 0 &&
    telemetry.toolMs !== Math.round(toolMs)
  ) {
    telemetry.toolMs = Math.round(toolMs);
    changed = true;
  }
  if (
    totalMs !== undefined &&
    totalMs >= 0 &&
    telemetry.totalMs !== Math.round(totalMs)
  ) {
    telemetry.totalMs = Math.round(totalMs);
    changed = true;
  }
  if (
    thinkingMs !== undefined &&
    thinkingMs >= 0 &&
    telemetry.thinkingMs !== Math.round(thinkingMs)
  ) {
    telemetry.thinkingMs = Math.round(thinkingMs);
    changed = true;
  }
  if (isRec(rawTelemetry.usage)) {
    if (applyAcpUsageToTelemetry(telemetry, rawTelemetry.usage)) {
      changed = true;
    }
  }
  return changed;
}

export function normalizeAcpSessionSummary(
  raw: unknown,
  host: HostNode,
): SessionItem | null {
  if (!isRec(raw)) return null;
  const id = str(raw.sessionId);
  const driverId = str(raw.driverId);
  if (!id || !driverId) return null;
  const cwd = str(raw.cwd) ?? "";
  const matchedHostWs = cwd
    ? host.workspaceEntries?.find((e) => sameWorkspacePath(e.cwd, cwd))
    : undefined;
  const isWorktree =
    raw.isWorktree === true || matchedHostWs?.isWorktree === true
      ? true
      : undefined;
  const rawRepoRoot = str(raw.repoRoot);
  const rawMainRepoRoot = str(raw.mainRepoRoot);
  const mainRepoRoot = isWorktree
    ? resolveMainRepoRootFromGit(
        {
          cwd,
          isWorktree: true,
          repoRoot: rawRepoRoot,
          mainRepoRoot: rawMainRepoRoot,
        },
        matchedHostWs?.mainRepoRoot,
      )
    : (rawMainRepoRoot ?? rawRepoRoot);
  const repoRoot = isWorktree ? mainRepoRoot : rawRepoRoot;
  const isManagedWorktree = isWorktree
    ? matchedHostWs?.isManagedWorktree ||
      isLikelyManagedWorktreePath(cwd) ||
      undefined
    : undefined;
  const mainHostWs =
    isWorktree && mainRepoRoot
      ? (host.workspaceEntries?.find(
          (e) => !e.isWorktree && sameWorkspacePath(e.cwd, mainRepoRoot),
        ) ??
        host.workspaceEntries?.find((e) =>
          sameWorkspacePath(e.cwd, mainRepoRoot),
        ))
      : undefined;
  const project =
    isWorktree && mainRepoRoot
      ? mainHostWs?.project || pathBaseName(mainRepoRoot) || pathBaseName(cwd) || cwd || "workspace"
      : (!matchedHostWs?.isWorktree && matchedHostWs?.project) ||
        pathBaseName(cwd) ||
        cwd ||
        "workspace";
  const archived = raw.archived === true;
  const archivedAtMs = num(raw.archivedAtMs);
  const cwdExists =
    typeof raw.cwdExists === "boolean"
      ? raw.cwdExists
      : matchedHostWs?.pathExists;
  const updatedAtMs = num(raw.lastActivityMs) ?? num(raw.createdAtMs);
  const engineLabel = str(raw.driverName) ?? driverId;
  const branch = str(raw.branch) ?? "";
  const rawState = str(raw.state);
  const pendingPerms = Array.isArray(raw.pendingPermissions)
    ? raw.pendingPermissions
    : [];
  const pendingElicitations = Array.isArray(raw.pendingElicitations)
    ? raw.pendingElicitations
    : Array.isArray(raw.pendingQuestions)
      ? raw.pendingQuestions
      : [];
  const status = mapAcpStateToSessionStatus(
    rawState,
    pendingPerms.length > 0,
    archived,
    pendingElicitations.length > 0,
  );

  const origin: SessionItem["origin"] =
    raw.origin === "subagent" ? "subagent" : undefined;
  const parentSessionId = str(raw.parentSessionId);
  const subagentMode =
    normalizeAcpSubagentMode(raw.subagentMode) ??
    (origin === "subagent" ? "one-shot" : undefined);
  const subagentLabel = str(raw.subagentLabel);
  const subagentName = str(raw.subagentName);
  const subagentTiming = parseSubagentTiming(raw.subagentTiming);
  const subagentChildren = parseSubagentCatalog(raw.subagentChildren);
  const explicitTitle = str(raw.title);
  const title =
    origin === "subagent"
      ? explicitTitle || subagentLabel || subagentName || "Subagent"
      : (explicitTitle ?? `${driverId} 会话`);

  const configOptions = Array.isArray(raw.configOptions)
    ? raw.configOptions
    : [];
  const normalizedConfigOptions = normalizeAcpConfigOptions(configOptions);
  const normalizedPlan = normalizeAcpPlanSnapshot(raw.plan);
  const configMeta = extractAcpConfigModelAndEffort(configOptions);
  const modeOpt = findAcpModeConfigOption(configOptions);
  const permissionPreset =
    normalizePermissionMode(raw.permissionMode) ??
    mapAcpModeValue(
      (modeOpt ? str(modeOpt.currentValue) : undefined) ?? str(raw.mode),
    );
  const model = configMeta.model ?? str(raw.model);
  const effort = configMeta.effort ?? str(raw.thoughtLevel);
  const telemetry: SessionTelemetry = {
    hostName: host.name,
    branch,
    mcpConnected: 0,
    backgroundJobs: status === "running" ? 1 : 0,
    tokPerSec: 0,
    cacheHitPct: 0,
    contextPct: 0,
    contextTokens: "",
  };
  applyAcpTurnTelemetryToTelemetry(telemetry, raw.lastTelemetry);
  applyAcpUsageToTelemetry(telemetry, raw.usage);

  return {
    id,
    title,
    hostId: host.id,
    hostName: host.name,
    isRemote: !host.isLocal,
    project,
    cwd,
    branch,
    ...(isWorktree !== undefined ? { isWorktree } : {}),
    ...(isManagedWorktree !== undefined ? { isManagedWorktree } : {}),
    ...(repoRoot ? { repoRoot } : {}),
    ...(mainRepoRoot ? { mainRepoRoot } : {}),
    ...(origin ? { origin } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(subagentMode ? { subagentMode } : {}),
    ...(subagentLabel ? { subagentLabel } : {}),
    ...(subagentName ? { subagentName } : {}),
    ...(subagentTiming ? { subagentTiming } : {}),
    ...(subagentChildren ? { subagentChildren } : {}),
    status,
    unread: false,
    pinned: false,
    archived,
    updatedLabel: formatRelativeTime(updatedAtMs ?? Date.now()),
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    ...(archived && archivedAtMs !== undefined ? { archivedAtMs } : {}),
    ...(cwdExists !== undefined ? { cwdExists } : {}),
    engineLabel,
    provider: `acp:${driverId}`,
    model,
    effort,
    ...(permissionPreset ? { permissionPreset } : {}),
    ...(normalizedPlan !== undefined ? { plan: normalizedPlan } : {}),
    ...(normalizedConfigOptions && normalizedConfigOptions.length > 0
      ? { configOptions: normalizedConfigOptions }
      : {}),
    telemetry,
  };
}

export interface AcpPollerDeps {
  readonly api: ElectronDesktopApi;
  readonly state: DesktopSnapshot;
  readonly emit: () => void;
  readonly onGitRefresh?: (
    hostId: string,
    cwd: string,
    sessionId?: string,
  ) => void;
  readonly onCommandsChanged?: (nodeId: string, sessionId: string) => void;
  readonly activePollIntervalMs?: number;
  readonly childWaitPollIntervalMs?: number;
  readonly now?: () => number;
  /** Sessions currently being cancelled: suppress stale `running` snapshots until settled. */
  readonly abortingSessions?: ReadonlyMap<string, number>;
}

export interface AcpSessionPoller {
  startPolling(nodeId: string, sessionId: string): void;
  stopPolling(sessionId: string): void;
  pollOnce(nodeId: string, sessionId: string): Promise<void>;
  hydrateIfNeeded?(nodeId: string, sessionId: string): Promise<void>;
  isHydrated?(sessionId: string): boolean;
  isPolling?(sessionId: string): boolean;
  resolvePermissionOptionId(
    requestId: string,
    decision: "allow_once" | "allow_session" | "deny",
  ): string | undefined;
  clearPermissionOptions?(requestId: string): void;
  dispose(): void;
}

function settleStreamingAssistants(
  list: MessageItem[],
  endTs?: number,
): boolean {
  let changed = false;
  for (const m of list) {
    if (m.role !== "assistant" || m.receipt || m.systemContext || m.compaction)
      continue;
    if (!m.streaming) continue;
    m.streaming = false;
    changed = true;
    if (
      m.elapsedMs === undefined &&
      typeof m.startedAt === "number" &&
      Number.isFinite(m.startedAt) &&
      typeof endTs === "number" &&
      Number.isFinite(endTs)
    ) {
      m.elapsedMs = Math.max(0, Math.round(endTs - m.startedAt));
    }
  }
  return changed;
}

function ensureStreamingAssistant(
  state: DesktopSnapshot,
  sessionId: string,
  eventTs?: number,
  turnStartTs?: number,
  nowMs = Date.now(),
): MessageItem {
  const list = state.messagesBySession[sessionId] ?? [];
  state.messagesBySession[sessionId] = list;
  const last = list[list.length - 1];
  if (last && last.role === "assistant" && last.streaming) {
    if (
      last.startedAt === undefined &&
      (turnStartTs !== undefined || eventTs !== undefined)
    ) {
      last.startedAt = turnStartTs ?? eventTs;
    }
    return last;
  }
  settleStreamingAssistants(list, eventTs);
  const createdAt = eventTs ?? nowMs;
  const startedAt = turnStartTs ?? eventTs ?? createdAt;
  const msg: MessageItem = {
    id: `acp-a-${createdAt}-${list.length}`,
    seq: nextSeqFor(list),
    role: "assistant",
    content: "",
    thinking: "",
    blocks: [],
    timestamp: formatClockTime(createdAt),
    createdAt,
    startedAt,
    streaming: true,
  };
  list.push(msg);
  return msg;
}

function findAssistantMessageWithToolCall(
  list: readonly MessageItem[],
  callId: string,
): MessageItem | undefined {
  if (!callId) return undefined;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!msg) continue;
    // Tool call IDs are only unique within the current turn; stop at the
    // latest committed user message so an old turn cannot be mutated.
    if (msg.role === "user") break;
    if (
      msg.role !== "assistant" ||
      msg.receipt ||
      msg.systemContext ||
      msg.compaction
    ) {
      continue;
    }
    const blocks = msg.blocks;
    if (
      blocks?.some(
        (block) =>
          block.kind === "tools" &&
          block.tools.some((tool) => tool.id === callId),
      )
    ) {
      return msg;
    }
  }
  return undefined;
}

function appendTextBlock(
  msg: MessageItem,
  kind: "text" | "reasoning",
  chunk: string,
): void {
  if (!chunk) return;
  if (kind === "text") msg.content += chunk;
  else msg.thinking = (msg.thinking ?? "") + chunk;
  const blocks: AssistantBlock[] = msg.blocks ? [...msg.blocks] : [];
  const tail = blocks[blocks.length - 1];
  if (tail && tail.kind === kind) {
    blocks[blocks.length - 1] = { ...tail, text: tail.text + chunk };
  } else {
    blocks.push({ kind, text: chunk });
  }
  msg.blocks = blocks;
}

interface ToolUpsertContext {
  readonly sessionId: string;
  readonly provider?: string;
  readonly timestamp: number;
  readonly toolStartedAt: Map<string, number>;
}

interface ToolUpsertResult {
  readonly newlyCompleted: boolean;
  readonly toolName: string;
  readonly toolKind?: string;
}

function upsertToolCall(
  msg: MessageItem,
  rawTool: Rec,
  ctx: ToolUpsertContext,
): ToolUpsertResult {
  const id = str(rawTool.toolCallId) ?? "tool";
  const incomingName = str(rawTool.name);
  const incomingTitle = str(rawTool.title);
  const rawStatus = str(rawTool.status);
  const incomingStatus: ToolCallItem["status"] | undefined =
    rawStatus === undefined
      ? undefined
      : rawStatus === "completed"
        ? "done"
        : rawStatus === "failed" || rawStatus === "cancelled"
          ? "error"
          : "running";

  const blocks: AssistantBlock[] = msg.blocks ? [...msg.blocks] : [];

  // Locate existing tool entry if this is a tool_call_update
  let existingBlockIdx = -1;
  let existingToolIdx = -1;
  let existing: ToolCallItem | undefined;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const b = blocks[i];
    if (b && b.kind === "tools") {
      const idx = b.tools.findIndex((t) => t.id === id);
      if (idx !== -1) {
        existingBlockIdx = i;
        existingToolIdx = idx;
        existing = b.tools[idx];
        break;
      }
    }
  }

  const name = existing
    ? (incomingName ??
      (existing.name && existing.name !== "tool"
        ? existing.name
        : (incomingTitle ?? existing.name ?? "tool")))
    : (incomingName ?? incomingTitle ?? "tool");

  const status: ToolCallItem["status"] =
    incomingStatus ?? existing?.status ?? "running";

  const subagentSummary = formatSubagentToolSummary(
    name,
    rawTool.rawInput,
    rawTool.isSubagentTool === true,
  );

  let summary: string;
  if (subagentSummary) {
    summary = subagentSummary;
  } else if (existing) {
    if (
      incomingTitle &&
      (isGenericToolSummary(existing.summary, existing.name) ||
        !isGenericToolSummary(incomingTitle, name))
    ) {
      summary = incomingTitle;
    } else {
      summary = existing.summary || incomingTitle || name;
    }
  } else {
    summary = incomingTitle ?? name;
  }

  const startKey = `${ctx.sessionId}:${id}`;
  let durationMs = existing?.durationMs ?? 0;
  if (status === "running") {
    if (!ctx.toolStartedAt.has(startKey)) {
      ctx.toolStartedAt.set(startKey, ctx.timestamp);
    }
  } else {
    const started = ctx.toolStartedAt.get(startKey);
    if (started !== undefined) {
      durationMs = Math.max(0, ctx.timestamp - started);
      ctx.toolStartedAt.delete(startKey);
    }
  }

  const inputPreview = formatToolPreview(rawTool.rawInput);
  const rawOutputPreview = formatToolPreview(rawTool.rawOutput);
  const textContentPreview =
    typeof rawTool.textContent === "string" && rawTool.textContent.length > 0
      ? rawTool.textContent.slice(0, ACP_TOOL_PREVIEW_MAX_CHARS)
      : undefined;
  const contentBlockPreview =
    !rawOutputPreview && !textContentPreview
      ? formatToolPreview(extractTextFromToolContent(rawTool.content))
      : undefined;
  const outputPreview =
    rawOutputPreview ?? textContentPreview ?? contentBlockPreview;

  const refSessionIds = Array.isArray(rawTool.referencedSessionIds)
    ? rawTool.referencedSessionIds.filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      )
    : [];
  const firstRefId = refSessionIds[0]?.trim();
  const originChildDriverId = str(rawTool.originChildDriverSessionId);
  const originChildSessionId = originChildDriverId
    ? toChildMetisSessionId(originChildDriverId, ctx.sessionId, ctx.provider)
    : undefined;
  const rawSubagentId = firstRefId ?? originChildDriverId;
  const subagentSessionId = rawSubagentId
    ? toChildMetisSessionId(rawSubagentId, ctx.sessionId, ctx.provider)
    : undefined;

  const nextTool: ToolCallItem = {
    ...(existing ?? {}),
    id,
    name,
    summary,
    status,
    durationMs,
    ...(inputPreview !== undefined ? { inputPreview } : {}),
    ...(outputPreview !== undefined ? { outputPreview } : {}),
    ...(subagentSessionId !== undefined ? { subagentSessionId } : {}),
    ...(originChildSessionId !== undefined ? { originChildSessionId } : {}),
  };

  const prevStatus = existing?.status;
  const newlyCompleted = status === "done" && prevStatus !== "done";
  const toolKind = str(rawTool.kind)?.toLowerCase();
  const result: ToolUpsertResult = {
    newlyCompleted,
    toolName: name,
    ...(toolKind ? { toolKind } : {}),
  };

  if (existingBlockIdx !== -1 && existingToolIdx !== -1) {
    const block = blocks[existingBlockIdx];
    if (block && block.kind === "tools") {
      const nextTools = [...block.tools];
      nextTools[existingToolIdx] = nextTool;
      blocks[existingBlockIdx] = { kind: "tools", tools: nextTools };
      msg.blocks = blocks;
      return result;
    }
  }

  const tail = blocks[blocks.length - 1];
  if (tail && tail.kind === "tools") {
    blocks[blocks.length - 1] = {
      kind: "tools",
      tools: [...tail.tools, nextTool],
    };
  } else {
    blocks.push({ kind: "tools", tools: [nextTool] });
  }
  msg.blocks = blocks;
  return result;
}

export function createAcpSessionPoller(deps: AcpPollerDeps): AcpSessionPoller {
  const { api, state, emit, onGitRefresh, onCommandsChanged } = deps;
  const now = deps.now ?? (() => Date.now());
  const isSessionAborting = (sessionId: string): boolean => {
    const abortingUntil = deps.abortingSessions?.get(sessionId);
    return abortingUntil !== undefined && abortingUntil > now();
  };
  const activePollMs =
    deps.activePollIntervalMs ?? DEFAULT_ACTIVE_POLL_INTERVAL_MS;
  const childWaitPollMs =
    deps.childWaitPollIntervalMs ?? DEFAULT_CHILD_WAIT_POLL_INTERVAL_MS;
  const lastSeqBySession = new Map<string, number>();
  const turnStartTsBySession = new Map<string, number>();
  const lastEventTsBySession = new Map<string, number>();
  const hydratedSessions = new Set<string>();
  const inFlightPolls = new Map<string, Promise<void>>();
  const timers = new Map<string, ReturnType<typeof setInterval>>();
  const timerIntervals = new Map<string, number>();
  const pollGeneration = new Map<string, number>();
  const toolStartedAt = new Map<string, number>();
  const permOptionsByRequest = new Map<
    string,
    ReadonlyArray<{ readonly optionId: string; readonly kind?: string }>
  >();
  const runtimeEventsUnsupportedNodes = new Set<string>();

  /**
   * Gradual Unified Event Stream Convergence rule:
   * - Prefer unified `runtime:sessionEvents` (`GET /api/metis/sessions/events`)
   *   for standard ACP sessions (e.g. claude, codex, gemini, opencode, custom)
   *   so Desktop consumes `MetisSessionEvent` (`compaction_update`, structured
   *   `system_notice`, rich `usage`, `turnTelemetry`, and `quota`).
   * - Keep legacy `acp:sessionEvents` (`GET /api/metis/acp/sessions/events`) for:
   *   1. Nodes whose server returned 404/NOT_FOUND/UNSUPPORTED on the unified
   *      route (automatic per-node fallback for older remote `agent-server`s).
   *   2. Sessions requiring legacy subagent sidecar metadata not carried by
   *      `HostSessionEventsResponse` (`subagent` events, `subagentChildren`,
   *      `subagentTiming`, `subagentLabel`, `subagentName`), specifically `agy`
   *      sessions, subagent child sessions, or sessions with known subagent
   *      children — guaranteeing ZERO regression on `agy` subagents.
   */
  const shouldUseUnifiedRuntimeEvents = (
    nodeId: string,
    sessionId: string,
    session: SessionItem | undefined,
  ): boolean => {
    if (!api.runtime?.sessionEvents) return false;
    if (runtimeEventsUnsupportedNodes.has(nodeId)) return false;
    if (session?.origin === "subagent") return false;
    if (session?.parentSessionId) return false;
    if (session?.subagentChildren && session.subagentChildren.length > 0) {
      return false;
    }
    if (sessionId.includes("-sub-")) return false;
    const driverId = extractAcpDriverId(sessionId, session?.provider).toLowerCase();
    if (driverId === "agy") return false;
    return true;
  };

  const isRuntimeEventsRouteNotFound = (
    res: ElectronIpcResult | undefined,
  ): boolean => {
    if (!res || res.ok) return false;
    if (res.code === "SESSION_NOT_FOUND") return false;
    if (res.code === "NOT_FOUND" || res.code === "UNSUPPORTED") return true;
    const err = typeof res.error === "string" ? res.error : "";
    return (
      /\b404\b/.test(err) ||
      /\bnot found\b/i.test(err) ||
      /\bunsupported\b/i.test(err)
    );
  };

  const syncAcpAvailableCommands = (
    nodeId: string,
    sessionId: string,
    rawCommands: unknown,
  ): boolean => {
    if (!Array.isArray(rawCommands)) return false;
    const normalized = normalizeAcpAvailableCommands(rawCommands);
    const nextSig = slashCommandsSignature(normalized);
    const prevCommands = state.commandsBySessionKey?.[sessionId];
    if (prevCommands && slashCommandsSignature(prevCommands) === nextSig) {
      return false;
    }
    if (!state.commandsBySessionKey) state.commandsBySessionKey = {};
    state.commandsBySessionKey[sessionId] = normalized;
    onCommandsChanged?.(nodeId, sessionId);
    return true;
  };

  const hasActiveSubagentChildren = (parentId: string): boolean =>
    state.sessions.some(
      (child) =>
        child.parentSessionId === parentId &&
        !child.archived &&
        (child.status === "running" ||
          child.status === "approval" ||
          child.status === "question"),
    );

  const scheduleTimer = (
    nodeId: string,
    sessionId: string,
    intervalMs: number,
  ): void => {
    if (
      timers.has(sessionId) &&
      timerIntervals.get(sessionId) === intervalMs
    ) {
      return;
    }
    const existingTimer = timers.get(sessionId);
    if (existingTimer) {
      clearInterval(existingTimer);
    }
    const timer = setInterval(() => {
      void pollOnce(nodeId, sessionId);
    }, intervalMs);
    timers.set(sessionId, timer);
    timerIntervals.set(sessionId, intervalMs);
  };

  const applyEventEnvelope = (
    nodeId: string,
    sessionId: string,
    env: Rec,
    opts?: {
      readonly isReplay?: boolean;
      readonly onLiveSettled?: () => void;
    },
  ): boolean => {
    const seq = num(env.seq);
    if (seq !== undefined) {
      const prev = lastSeqBySession.get(sessionId) ?? 0;
      if (seq <= prev) return false;
      lastSeqBySession.set(sessionId, seq);
    }
    const ev = isRec(env.event) ? env.event : null;
    if (!ev) return false;
    const isReplay = opts?.isReplay === true;
    const eventTs = num(env.timestamp);
    if (eventTs !== undefined) {
      lastEventTsBySession.set(sessionId, eventTs);
    }
    const kind = str(ev.kind);
    const session = state.sessions.find((s) => s.id === sessionId);

    if (kind === "message_chunk" && str(ev.role) === "user") {
      const text = typeof ev.text === "string" ? ev.text : "";
      const list = state.messagesBySession[sessionId] ?? [];
      const stableId =
        seq !== undefined
          ? `acp-u-${sessionId}-${seq}`
          : `acp-u-${sessionId}-${list.length}`;
      const mediaAttachments = normalizeAcpMediaAttachments(
        ev.attachments,
        stableId,
      );
      if (!text && mediaAttachments.length === 0) return false;
      state.messagesBySession[sessionId] = list;
      if (list.some((m) => m.id === stableId)) return false;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const candidate = list[i];
        if (!candidate) continue;
        if (candidate.role !== "user") {
          if (!candidate.streaming) break;
          continue;
        }
        if (candidate.id.startsWith("acp-u-")) break;
        if (
          optimisticMatchesAuthoritative(candidate, {
            content: text,
            ...(mediaAttachments.length > 0 ? { mediaAttachments } : {}),
          })
        ) {
          settleStreamingAssistants(list.slice(0, i), eventTs);
          turnStartTsBySession.set(
            sessionId,
            eventTs ?? candidate.createdAt ?? now(),
          );
          candidate.renderKey = candidate.renderKey ?? candidate.id;
          candidate.id = stableId;
          const mergedMedia = mergeOptimisticMediaAttachments(
            candidate.mediaAttachments,
            mediaAttachments.length > 0 ? mediaAttachments : undefined,
          );
          if (mergedMedia && mergedMedia.length > 0) {
            candidate.mediaAttachments = mergedMedia;
          }
          return true;
        }
        break;
      }
      settleStreamingAssistants(list, eventTs);
      const ts = eventTs ?? now();
      turnStartTsBySession.set(sessionId, ts);
      list.push({
        id: stableId,
        seq: nextSeqFor(list),
        role: "user",
        content: text,
        ...(mediaAttachments.length > 0 ? { mediaAttachments } : {}),
        timestamp: formatClockTime(ts),
        createdAt: ts,
      });
      return true;
    }
    if (kind === "message_chunk" && str(ev.role) === "assistant") {
      const msg = ensureStreamingAssistant(
        state,
        sessionId,
        eventTs,
        turnStartTsBySession.get(sessionId),
        now(),
      );
      appendTextBlock(msg, "text", typeof ev.text === "string" ? ev.text : "");
      if (
        session &&
        !session.archived &&
        !isSessionAborting(sessionId)
      ) {
        session.status = "running";
      }
      return true;
    }
    if (kind === "thought_chunk") {
      const msg = ensureStreamingAssistant(
        state,
        sessionId,
        eventTs,
        turnStartTsBySession.get(sessionId),
        now(),
      );
      appendTextBlock(
        msg,
        "reasoning",
        typeof ev.text === "string" ? ev.text : "",
      );
      if (
        session &&
        !session.archived &&
        !isSessionAborting(sessionId)
      ) {
        session.status = "running";
      }
      return true;
    }
    if (kind === "tool_call" && isRec(ev.tool)) {
      const toolCallId = str(ev.tool.toolCallId);
      const existingToolMsg = toolCallId
        ? findAssistantMessageWithToolCall(
            state.messagesBySession[sessionId] ?? [],
            toolCallId,
          )
        : undefined;
      const msg =
        existingToolMsg ??
        ensureStreamingAssistant(
          state,
          sessionId,
          eventTs,
          turnStartTsBySession.get(sessionId),
          now(),
        );
      const upsertRes = upsertToolCall(msg, ev.tool, {
        sessionId,
        provider: session?.provider,
        timestamp: eventTs ?? now(),
        toolStartedAt,
      });
      if (
        !isReplay &&
        upsertRes.newlyCompleted &&
        ((upsertRes.toolKind &&
          ACP_FILE_MODIFYING_KINDS.has(upsertRes.toolKind)) ||
          ACP_FILE_MODIFYING_TOOL_NAME_RE.test(upsertRes.toolName))
      ) {
        bumpDiffRevision(state, session?.hostId || nodeId, session?.cwd);
      }
      return true;
    }
    if (kind === "subagent") {
      const childDriverId = str(ev.childSessionId);
      if (!childDriverId) return false;
      const title = str(ev.title);
      const description = str(ev.description);
      const eventCwd = str(ev.cwd);
      const rawSubState = str(ev.state);
      const explicitMetisId = isRec(ev.payload)
        ? str(ev.payload.childMetisSessionId)
        : undefined;
      const payloadModel = isRec(ev.payload) ? str(ev.payload.model) : undefined;
      const payloadEffort = isRec(ev.payload)
        ? (str(ev.payload.thoughtLevel) ??
          str(ev.payload.reasoningEffort) ??
          str(ev.payload.effort))
        : undefined;
      const payloadUsage = isRec(ev.payload) ? ev.payload.usage : undefined;
      const childMetisId = toChildMetisSessionId(
        explicitMetisId ?? childDriverId,
        sessionId,
        session?.provider,
      );
      const childStatus = mapAcpStateToSessionStatus(rawSubState);
      const ts = num(env.timestamp) ?? Date.now();
      const driverId = extractAcpDriverId(sessionId, session?.provider);

      const existingChild = state.sessions.find((s) => s.id === childMetisId);
      if (existingChild) {
        const prevChildStatus = existingChild.status;
        existingChild.origin = "subagent";
        existingChild.parentSessionId = sessionId;
        if (!existingChild.subagentMode) {
          existingChild.subagentMode = "one-shot";
        }
        if (title) {
          existingChild.subagentLabel = title;
          existingChild.title = title;
        }
        if (description) {
          existingChild.subagentName = description;
          if (!existingChild.title || existingChild.title === "Subagent") {
            existingChild.title = description;
          }
        }
        if (eventCwd && !existingChild.cwd) {
          existingChild.cwd = eventCwd;
        }
        if (payloadModel) {
          existingChild.model = payloadModel;
        } else if (!existingChild.model && session?.model) {
          existingChild.model = session.model;
        }
        if (payloadEffort) {
          existingChild.effort = payloadEffort;
        }
        if (payloadUsage) {
          applyAcpUsageToTelemetry(existingChild.telemetry, payloadUsage);
        }
        if (rawSubState && !existingChild.archived) {
          existingChild.status = childStatus;
          existingChild.telemetry.backgroundJobs =
            childStatus === "running" ? 1 : 0;
          if (
            !isReplay &&
            childStatus === "idle" &&
            (prevChildStatus === "running" ||
              prevChildStatus === "approval" ||
              prevChildStatus === "question")
          ) {
            const childHost = existingChild.hostId || session?.hostId || nodeId;
            const childCwd = existingChild.cwd || eventCwd;
            bumpDiffRevision(state, childHost, childCwd);
            if (session?.cwd && session.cwd !== childCwd) {
              bumpDiffRevision(state, session.hostId || nodeId, session.cwd);
            }
          }
        }
        existingChild.updatedLabel = formatRelativeTime(ts);
      } else {
        const childCwd = eventCwd ?? session?.cwd ?? "";
        const childProject =
          session?.project ??
          (childCwd ? pathBaseName(childCwd) || childCwd : "workspace");
        const childModel = payloadModel ?? session?.model;
        const childEffort =
          payloadEffort ??
          (!payloadModel || payloadModel === session?.model
            ? session?.effort
            : undefined);
        const childTelemetry: SessionTelemetry = {
          hostName: session?.hostName ?? "",
          branch: session?.branch ?? "",
          mcpConnected: session?.telemetry.mcpConnected ?? 0,
          backgroundJobs: childStatus === "running" ? 1 : 0,
          tokPerSec: 0,
          cacheHitPct: 0,
          contextPct: 0,
          contextTokens: "",
        };
        if (payloadUsage) {
          applyAcpUsageToTelemetry(childTelemetry, payloadUsage);
        }
        const childSession: SessionItem = {
          id: childMetisId,
          title: title || description || "Subagent",
          hostId: session?.hostId ?? "",
          hostName: session?.hostName ?? "",
          isRemote: session?.isRemote ?? false,
          project: childProject,
          cwd: childCwd,
          branch: session?.branch ?? "",
          ...(session?.isWorktree !== undefined
            ? { isWorktree: session.isWorktree }
            : {}),
          ...(session?.isManagedWorktree !== undefined
            ? { isManagedWorktree: session.isManagedWorktree }
            : {}),
          ...(session?.repoRoot ? { repoRoot: session.repoRoot } : {}),
          ...(session?.mainRepoRoot
            ? { mainRepoRoot: session.mainRepoRoot }
            : {}),
          origin: "subagent",
          parentSessionId: sessionId,
          subagentMode: "one-shot",
          ...(title ? { subagentLabel: title } : {}),
          ...(description ? { subagentName: description } : {}),
          status: session?.archived ? "archived" : childStatus,
          unread: false,
          pinned: false,
          archived: Boolean(session?.archived),
          ...(session?.archivedAtMs !== undefined
            ? { archivedAtMs: session.archivedAtMs }
            : {}),
          updatedLabel: formatRelativeTime(ts),
          updatedAtMs: ts,
          engineLabel: session?.engineLabel ?? driverId,
          provider: session?.provider ?? `acp:${driverId}`,
          ...(childModel ? { model: childModel } : {}),
          ...(childEffort ? { effort: childEffort } : {}),
          telemetry: childTelemetry,
        };
        state.sessions.push(childSession);
      }

      if (session) {
        upsertSubagentChildEntry(session, {
          id: childMetisId,
          mode: existingChild?.subagentMode ?? "one-shot",
          createdAt: ts,
          ...(title ? { label: title } : {}),
          ...(description ? { name: description } : {}),
        });
      }
      return true;
    }
    if (kind === "session_message") {
      const text = typeof ev.text === "string" ? ev.text : "";
      const rawRole = str(ev.role);
      const isChunk = ev.isChunk === true;
      const messageId = str(ev.messageId);
      const senderSessionId = str(ev.senderSessionId);
      const ts = num(env.timestamp) ?? Date.now();
      const list = state.messagesBySession[sessionId] ?? [];
      const mediaPrefix = messageId
        ? `acp-sm-${sessionId}-${messageId}`
        : `acp-sm-${sessionId}-${seq ?? list.length}`;
      const mediaAttachments = normalizeAcpMediaAttachments(
        ev.attachments,
        mediaPrefix,
      );
      if (!text && mediaAttachments.length === 0) return false;
      state.messagesBySession[sessionId] = list;

      const effectiveRole: "delegated_task" | "child_reply" | "system" =
        rawRole === "delegated_task" ||
        rawRole === "child_reply" ||
        rawRole === "system"
          ? rawRole
          : session?.origin === "subagent" && list.length === 0
            ? "delegated_task"
            : senderSessionId &&
                session?.parentSessionId &&
                (senderSessionId === session.parentSessionId ||
                  session.parentSessionId.endsWith(senderSessionId))
              ? "delegated_task"
              : session?.origin === "subagent"
                ? "child_reply"
                : "system";

      if (effectiveRole === "delegated_task") {
        const stableId = messageId
          ? `acp-sm-u-${sessionId}-${messageId}`
          : seq !== undefined
            ? `acp-sm-u-${sessionId}-${seq}`
            : `acp-sm-u-${sessionId}-${list.length}`;
        if (isChunk) {
          const tail = list[list.length - 1];
          if (
            tail &&
            tail.role === "user" &&
            !tail.systemContext &&
            (messageId
              ? tail.id === stableId
              : tail.id.startsWith(`acp-sm-u-${sessionId}-`))
          ) {
            if (!turnStartTsBySession.has(sessionId)) {
              turnStartTsBySession.set(sessionId, eventTs ?? ts);
            }
            tail.content += text;
            return true;
          }
          if (messageId) {
            const existingMsg = list.find(
              (m) => m.id === stableId && m.role === "user",
            );
            if (existingMsg) {
              if (!turnStartTsBySession.has(sessionId)) {
                turnStartTsBySession.set(sessionId, eventTs ?? ts);
              }
              existingMsg.content += text;
              return true;
            }
          }
        } else if (messageId && list.some((m) => m.id === stableId)) {
          return false;
        }
        settleStreamingAssistants(list, eventTs);
        turnStartTsBySession.set(sessionId, eventTs ?? ts);
        list.push({
          id: stableId,
          seq: nextSeqFor(list),
          role: "user",
          content: text,
          ...(mediaAttachments.length > 0 ? { mediaAttachments } : {}),
          timestamp: formatClockTime(ts),
          createdAt: ts,
        });
        return true;
      }

      if (effectiveRole === "child_reply") {
        const msg = ensureStreamingAssistant(
          state,
          sessionId,
          eventTs,
          turnStartTsBySession.get(sessionId),
          now(),
        );
        const replyKey = messageId ? `acp-sm-a-${sessionId}-${messageId}` : undefined;
        if (!isChunk && replyKey && msg.mergedIds?.includes(replyKey)) {
          return false;
        }
        appendTextBlock(msg, "text", text);
        if (!isChunk && replyKey) {
          msg.mergedIds = [...(msg.mergedIds ?? []), replyKey];
        }
        return true;
      }

      // system notice
      const sysId = messageId
        ? `acp-sm-s-${sessionId}-${messageId}`
        : seq !== undefined
          ? `acp-sm-s-${sessionId}-${seq}`
          : `acp-sm-s-${sessionId}-${list.length}`;
      if (isChunk) {
        const tail = list[list.length - 1];
        if (
          tail &&
          tail.systemContext &&
          (messageId
            ? tail.id === sysId
            : tail.id.startsWith(`acp-sm-s-${sessionId}-`))
        ) {
          tail.content += text;
          tail.systemContext = {
            ...tail.systemContext,
            detail: tail.systemContext.detail + text,
          };
          return true;
        }
      } else if (messageId && list.some((m) => m.id === sysId)) {
        return false;
      }
      settleStreamingAssistants(list, eventTs);
      if (eventTs !== undefined) {
        turnStartTsBySession.set(sessionId, eventTs);
      } else {
        turnStartTsBySession.delete(sessionId);
      }
      list.push({
        id: sysId,
        seq: nextSeqFor(list),
        role: "user",
        content: text,
        systemContext: {
          label: "子代理通知",
          detail: text,
        },
        timestamp: formatClockTime(ts),
        createdAt: ts,
      });
      return true;
    }
    if (kind === "session_info" && session && str(ev.title)) {
      session.title = str(ev.title)!;
      return true;
    }

    if (kind === "usage" && session && isRec(ev.usage)) {
      return applyAcpUsageToTelemetry(session.telemetry, ev.usage);
    }
    if (kind === "state_update" && session) {
      const st = str(ev.state);
      if (st === "idle" || st === "error" || st === "closed") {
        const list = state.messagesBySession[sessionId] ?? [];
        const hadStreaming = list.some(
          (m) =>
            m.role === "assistant" &&
            !m.receipt &&
            !m.systemContext &&
            !m.compaction &&
            Boolean(m.streaming),
        );
        const wasRunning =
          session.status === "running" ||
          session.status === "approval" ||
          hadStreaming;
        if (!session.archived) session.status = "idle";
        session.telemetry.backgroundJobs = 0;
        const turnStart = turnStartTsBySession.get(sessionId);
        settleStreamingAssistants(list, eventTs);
        if (
          turnStart !== undefined &&
          eventTs !== undefined &&
          Number.isFinite(eventTs)
        ) {
          for (let i = list.length - 1; i >= 0; i -= 1) {
            const msg = list[i];
            if (
              !msg ||
              msg.receipt ||
              msg.systemContext ||
              msg.compaction
            ) {
              continue;
            }
            if (msg.role === "user") break;
            if (
              msg.role === "assistant" &&
              msg.elapsedMs === undefined &&
              typeof msg.startedAt === "number" &&
              Number.isFinite(msg.startedAt)
            ) {
              msg.elapsedMs = Math.max(
                0,
                Math.round(eventTs - msg.startedAt),
              );
            }
            break;
          }
        }
        turnStartTsBySession.delete(sessionId);
        if (
          !session.archived &&
          (st === "error" || str(ev.stopReason) === "error") &&
          isRec(ev.error) &&
          str(ev.error.message)
        ) {
          state.lastError = str(ev.error.message)!;
        }
        if (!isReplay && wasRunning && !session.archived) {
          opts?.onLiveSettled?.();
          bumpDiffRevision(state, session.hostId || nodeId, session.cwd);
          if (
            sessionId !== state.activeSessionId &&
            !isCancelledStopReason(str(ev.stopReason))
          ) {
            session.unread = true;
            const ts = eventTs ?? now();
            (session as { updatedAtMs?: number }).updatedAtMs = ts;
            session.updatedLabel = formatRelativeTime(ts, ts);
          }
        }
        if (wasRunning && session.hostId && session.cwd) {
          onGitRefresh?.(session.hostId, session.cwd, sessionId);
        }
      } else if (st === "running") {
        if (!turnStartTsBySession.has(sessionId)) {
          if (eventTs !== undefined) {
            turnStartTsBySession.set(sessionId, eventTs);
          } else if (!isReplay) {
            turnStartTsBySession.set(sessionId, now());
          }
        }
        if (!session.archived && !isSessionAborting(sessionId)) {
          session.status = "running";
          session.telemetry.backgroundJobs = 1;
        }
      } else if (st === "requires_action" || st === "waiting_permission") {
        if (!session.archived) {
          session.status = "approval";
        }
      } else if (st === "waiting_elicitation" || st === "question") {
        if (!session.archived && !state.pendingApprovalsBySession[sessionId]) {
          session.status = "question";
        }
      }
      return true;
    }
    if (kind === "plan" || kind === "plan_update") {
      if (!session) return false;
      const nextPlan =
        ev.removed === true
          ? null
          : normalizeAcpPlanSnapshot(isRec(ev.plan) ? ev.plan : ev) ?? null;
      if (JSON.stringify(session.plan ?? null) === JSON.stringify(nextPlan)) {
        return false;
      }
      session.plan = nextPlan;
      return true;
    }
    if (kind === "config_options" || kind === "config_update") {
      if (!session) return false;
      const rawOpts = ev.options ?? ev.configOptions;
      const normalized = normalizeAcpConfigOptions(rawOpts);
      let updated = false;
      if (
        normalized !== undefined &&
        JSON.stringify(session.configOptions ?? null) !==
          JSON.stringify(normalized)
      ) {
        session.configOptions = normalized;
        updated = true;
      }
      const nextMeta = extractAcpConfigModelAndEffort(rawOpts);
      const nextModel = nextMeta.model ?? str(ev.model);
      if (nextModel && session.model !== nextModel) {
        session.model = nextModel;
        updated = true;
      }
      const nextEffort =
        nextMeta.effort ??
        str(ev.effort) ??
        str(ev.reasoningEffort) ??
        str(ev.thoughtLevel);
      if (nextEffort && session.effort !== nextEffort) {
        session.effort = nextEffort;
        updated = true;
      }
      const nextPerm =
        normalizePermissionMode(ev.permissionMode) ??
        mapAcpConfigOptionsToMode(rawOpts);
      if (nextPerm && session.permissionPreset !== nextPerm) {
        session.permissionPreset = nextPerm;
        updated = true;
      }
      if (normalized && normalized.length > 0 && session.provider) {
        if (backfillNodeModelsFromConfigOptions(nodeId, session.provider, normalized)) {
          updated = true;
        }
      }
      return updated;
    }
    if (kind === "question_request") {
      if (session?.archived) return false;
      const nextQuestion = normalizeAcpPendingElicitation(ev, sessionId);
      if (!nextQuestion) return false;
      const existing = state.pendingQuestionsBySession[sessionId];
      let updated = false;
      if (JSON.stringify(existing ?? null) !== JSON.stringify(nextQuestion)) {
        state.pendingQuestionsBySession[sessionId] = nextQuestion;
        updated = true;
      }
      if (
        session &&
        !state.pendingApprovalsBySession[sessionId] &&
        session.status !== "question"
      ) {
        session.status = "question";
        updated = true;
      }
      return updated;
    }
    if (kind === "question_resolved" || kind === "elicitation_complete") {
      const reqId = str(ev.requestId) ?? str(ev.elicitationId);
      const existing = state.pendingQuestionsBySession[sessionId];
      let updated = false;
      if (existing && (!reqId || existing.id === reqId)) {
        delete state.pendingQuestionsBySession[sessionId];
        updated = true;
      }
      if (
        session &&
        !session.archived &&
        session.status === "question" &&
        !state.pendingQuestionsBySession[sessionId]
      ) {
        session.status = state.pendingApprovalsBySession[sessionId]
          ? "approval"
          : "running";
        updated = true;
      }
      return updated;
    }
    if (kind === "available_commands" && Array.isArray(ev.commands)) {
      return syncAcpAvailableCommands(nodeId, sessionId, ev.commands);
    }
    if (kind === "quota_update") {
      const driverId =
        str(ev.driverId) ?? extractAcpDriverId(sessionId, session?.provider);
      const engineMeta = (state.externalEnginesByNode?.[nodeId] ?? []).find(
        (e) => e.id === driverId,
      );
      const quotaSnap = convertRawQuotaUpdateToProviderSnapshot(
        ev,
        driverId,
        engineMeta,
        eventTs ?? now(),
      );
      if (quotaSnap) {
        return upsertNodeQuotaSnapshot(state, nodeId, quotaSnap);
      }
      return false;
    }
    if (kind === "ineligible_detected") {
      state.lastError =
        str(ev.reason) ??
        "当前账号暂无该外部引擎使用资格，请在「设置 → 模型 → 外部智能体引擎」查看详情。";
      return true;
    }
    if (kind === "notice" || kind === "system_notice") {
      const list = state.messagesBySession[sessionId] ?? [];
      state.messagesBySession[sessionId] = list;
      const stableId =
        seq !== undefined
          ? `acp-notice-${sessionId}-${seq}`
          : `acp-notice-${sessionId}-${list.length}`;
      if (list.some((m) => m.id === stableId)) return false;
      const severity =
        parseMetisNoticeSeverity(ev.severity) ??
        parseMetisNoticeSeverity(ev.form) ??
        (kind === "notice" ? "info" : undefined);
      const title = str(ev.title);
      const code = str(ev.code);
      const detail =
        (typeof ev.message === "string" && ev.message.trim()
          ? ev.message.trim()
          : undefined) ??
        (typeof ev.detail === "string" && ev.detail.trim()
          ? ev.detail.trim()
          : undefined) ??
        title ??
        "";
      const label = str(ev.label) ?? title ?? code ?? severity ?? "系统通知";
      const form = str(ev.form);
      const checkedUrl =
        typeof ev.actionUrl === "string" && ev.actionUrl.trim().length > 0
          ? sanitizeExternalElicitationUrl(ev.actionUrl)
          : undefined;
      const safeActionUrl =
        checkedUrl?.safe && checkedUrl.url ? checkedUrl.url : undefined;
      const ts = eventTs ?? now();
      list.push({
        id: stableId,
        seq: nextSeqFor(list),
        role: "user",
        content: detail,
        systemContext: {
          label,
          detail,
          ...(form ? { form } : {}),
          ...(severity ? { severity } : {}),
          ...(title ? { title } : {}),
          ...(code ? { code } : {}),
          ...(safeActionUrl ? { actionUrl: safeActionUrl } : {}),
        },
        timestamp: formatClockTime(ts),
        createdAt: ts,
      });
      return true;
    }
    if (kind === "compaction_update") {
      const status = parseMetisCompactionStatus(ev.status);
      if (!status) return false;
      const ts = eventTs ?? now();
      const compactionId = str(ev.compactionId);
      const beforeTokens =
        num(ev.beforeTokens) !== undefined && num(ev.beforeTokens)! >= 0
          ? Math.round(num(ev.beforeTokens)!)
          : undefined;
      const afterTokens =
        num(ev.afterTokens) !== undefined && num(ev.afterTokens)! >= 0
          ? Math.round(num(ev.afterTokens)!)
          : undefined;

      if (status === "started") {
        if (!session) return false;
        const nextActive = {
          ...(compactionId ? { compactionId } : {}),
          ...(beforeTokens !== undefined ? { beforeTokens } : {}),
          startedAtMs: ts,
        };
        if (
          JSON.stringify(session.activeCompaction ?? null) ===
          JSON.stringify(nextActive)
        ) {
          return false;
        }
        session.activeCompaction = nextActive;
        return true;
      }

      let updated = false;
      if (session && session.activeCompaction != null) {
        session.activeCompaction = null;
        updated = true;
      }
      const list = state.messagesBySession[sessionId] ?? [];
      state.messagesBySession[sessionId] = list;

      if (status === "completed") {
        const stableId = compactionId
          ? `compact-${sessionId}-${compactionId}`
          : `compact-${sessionId}-${seq ?? list.length}`;
        const alreadyExists = list.some(
          (m) =>
            m.id === stableId ||
            Boolean(compactionId && m.compaction?.compactionId === compactionId),
        );
        if (alreadyExists) return updated;
        const summary =
          typeof ev.summary === "string" && ev.summary.trim().length > 0
            ? ev.summary.trim()
            : undefined;
        list.push({
          id: stableId,
          seq: nextSeqFor(list),
          role: "user",
          content: summary ?? "",
          compaction: {
            ...(compactionId ? { compactionId } : {}),
            ...(beforeTokens !== undefined ? { beforeTokens } : {}),
            ...(afterTokens !== undefined ? { afterTokens } : {}),
            ...(summary ? { summary } : {}),
          },
          timestamp: formatClockTime(ts),
          createdAt: ts,
        });
        return true;
      }

      const stableId = compactionId
        ? `compact-err-${sessionId}-${compactionId}`
        : `compact-err-${sessionId}-${seq ?? list.length}`;
      if (list.some((m) => m.id === stableId)) return updated;
      const detail =
        str(ev.errorMessage) ?? "上下文压缩未完成，可稍后重试 /compact。";
      list.push({
        id: stableId,
        seq: nextSeqFor(list),
        role: "user",
        content: detail,
        systemContext: {
          label: "上下文压缩失败",
          title: "上下文压缩失败",
          detail,
          severity: "warning",
          code: "COMPACTION_FAILED",
          retryCommand: "/compact",
        },
        timestamp: formatClockTime(ts),
        createdAt: ts,
      });
      return true;
    }
    return false;
  };

  const backfillNodeModelsFromConfigOptions = (
    nodeId: string,
    provider: string,
    configOptions: readonly HostSessionConfigOption[] | undefined,
  ): boolean => {
    if (!configOptions || configOptions.length === 0) return false;
    const derived = deriveModelsFromConfigOptions(configOptions);
    if (derived.length === 0) return false;
    const existingCatalog = state.modelCatalogByNode[nodeId] ?? [];
    const existingForProvider = existingCatalog.filter(
      (e) => e.provider === provider,
    );
    const hasRealExisting = existingForProvider.some(
      (e) => e.id.trim().toLowerCase() !== "default",
    );
    if (hasRealExisting) return false;
    const driverId = isAcpProvider(provider)
      ? acpDriverIdFromProvider(provider)
      : provider;
    const engineMeta = (state.externalEnginesByNode?.[nodeId] ?? []).find(
      (e) => e.id === driverId,
    );
    const providerName =
      engineMeta?.displayName ?? existingForProvider[0]?.providerName ?? driverId;
    const nextEntries: ModelCatalogEntry[] = derived.map((m) => {
      const efforts = m.efforts ?? [];
      return {
        id: m.id,
        provider,
        providerName,
        displayName: m.displayName,
        contextWindow: m.contextWindow,
        supportsTools: true,
        supportsVision: true,
        reasoning:
          efforts.length > 1
            ? {
                kind: "levels",
                levels: efforts.map((e) => ({ id: e.id, label: e.label })),
                ...(m.defaultEffort ? { defaultLevel: m.defaultEffort } : {}),
              }
            : { kind: "none" },
        configured: true,
      };
    });
    state.modelCatalogByNode[nodeId] = [
      ...existingCatalog.filter((e) => e.provider !== provider),
      ...nextEntries,
    ];
    return true;
  };

  const syncPendingElicitations = (
    sessionId: string,
    rawSession: Rec,
  ): boolean => {
    const rawList = Array.isArray(rawSession.pendingElicitations)
      ? rawSession.pendingElicitations
      : Array.isArray(rawSession.pendingQuestions)
        ? rawSession.pendingQuestions
        : null;
    if (rawList === null) return false;
    const session = state.sessions.find((s) => s.id === sessionId);
    const existing = state.pendingQuestionsBySession[sessionId];
    if (session?.archived || rawSession.archived === true) {
      if (existing) {
        delete state.pendingQuestionsBySession[sessionId];
        return true;
      }
      return false;
    }
    const first =
      rawList.length > 0
        ? normalizeAcpPendingElicitation(rawList[0], sessionId)
        : null;
    if (first) {
      let updated = false;
      if (JSON.stringify(existing ?? null) !== JSON.stringify(first)) {
        state.pendingQuestionsBySession[sessionId] = first;
        updated = true;
      }
      if (
        session &&
        !state.pendingApprovalsBySession[sessionId] &&
        session.status !== "question"
      ) {
        session.status = "question";
        updated = true;
      }
      return updated;
    }
    if (
      existing &&
      (existing.source === "acp" ||
        existing.mode === "form" ||
        existing.mode === "url")
    ) {
      delete state.pendingQuestionsBySession[sessionId];
      if (session && session.status === "question") {
        session.status = state.pendingApprovalsBySession[sessionId]
          ? "approval"
          : str(rawSession.state) === "running"
            ? "running"
            : "idle";
      }
      return true;
    }
    return false;
  };

  const syncPendingPermissions = (
    sessionId: string,
    rawSession: Rec,
  ): boolean => {
    const perms = Array.isArray(rawSession.pendingPermissions)
      ? rawSession.pendingPermissions
      : [];
    const session = state.sessions.find((s) => s.id === sessionId);
    const existing = state.pendingApprovalsBySession[sessionId];
    if (session?.archived || rawSession.archived === true) {
      if (existing) {
        delete state.pendingApprovalsBySession[sessionId];
        permOptionsByRequest.delete(existing.id);
        return true;
      }
      return false;
    }
    if (perms.length > 0 && isRec(perms[0])) {
      const first = perms[0];
      const reqId = str(first.requestId);
      if (reqId) {
        const rawOpts = Array.isArray(first.options) ? first.options : [];
        permOptionsByRequest.set(
          reqId,
          rawOpts
            .filter(isRec)
            .map((o) => ({
              optionId: str(o.optionId) ?? "",
              kind: str(o.kind),
            }))
            .filter((o) => o.optionId.length > 0),
        );
      }
      if (reqId && existing?.id !== reqId) {
        if (existing?.id) permOptionsByRequest.delete(existing.id);
        const approval: PendingApproval = {
          id: reqId,
          sessionId,
          hostName: session?.hostName ?? "",
          cwd: session?.cwd ?? "",
          toolName: str(first.title) ?? "ACP 工具调用",
          command: str(first.title) ?? "请求执行操作",
          riskLevel: "write",
          reason: "外部引擎请求权限确认",
        };
        state.pendingApprovalsBySession[sessionId] = approval;
        if (session) session.status = "approval";
        return true;
      }
    } else if (existing) {
      delete state.pendingApprovalsBySession[sessionId];
      permOptionsByRequest.delete(existing.id);
      if (session && session.status === "approval") {
        session.status =
          str(rawSession.state) === "running" ? "running" : "idle";
      }
      return true;
    }
    return false;
  };

  const extractTrailingOptimisticUsers = (
    list: readonly MessageItem[] | undefined,
  ): MessageItem[] => {
    if (!list || list.length === 0) return [];
    const out: MessageItem[] = [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const m = list[i]!;
      if (m.role !== "user" || !m.id.startsWith("u-")) break;
      out.unshift(m);
    }
    return out;
  };

  const restoreUnmatchedOptimisticUsers = (
    sessionId: string,
    optimistic: readonly MessageItem[],
    opts?: {
      readonly excludeUserIds?: ReadonlySet<string>;
      readonly preserveSequence?: boolean;
    },
  ): boolean => {
    if (optimistic.length === 0) return false;
    const list = state.messagesBySession[sessionId] ?? [];
    state.messagesBySession[sessionId] = list;
    let restored = false;
    const usedCandidateIndices = new Set<number>();
    for (const opt of optimistic) {
      let matchedIdx = -1;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const m = list[i];
        if (
          !m ||
          m.role !== "user" ||
          usedCandidateIndices.has(i) ||
          opts?.excludeUserIds?.has(m.id)
        ) {
          continue;
        }
        if (optimisticMatchesAuthoritative(opt, m)) {
          matchedIdx = i;
          break;
        }
      }
      const matchedMsg = matchedIdx >= 0 ? list[matchedIdx] : undefined;
      if (matchedMsg) {
        usedCandidateIndices.add(matchedIdx);
        if (!matchedMsg.renderKey) {
          matchedMsg.renderKey = opt.renderKey ?? opt.id;
          restored = true;
        }
        if (opt.attachments && !matchedMsg.attachments) {
          matchedMsg.attachments = opt.attachments;
          restored = true;
        }
        const mergedMedia = mergeOptimisticMediaAttachments(
          opt.mediaAttachments,
          matchedMsg.mediaAttachments,
        );
        if (mergedMedia && mergedMedia.length > 0) {
          const changedMedia =
            !matchedMsg.mediaAttachments ||
            mergedMedia.length !== matchedMsg.mediaAttachments.length ||
            mergedMedia.some(
              (m, idx) =>
                m.dataUrl !== matchedMsg.mediaAttachments?.[idx]?.dataUrl,
            );
          if (changedMedia) {
            matchedMsg.mediaAttachments = mergedMedia;
            restored = true;
          }
        }
      } else if (opts?.preserveSequence) {
        list.push(opt);
        restored = true;
      } else {
        list.push({
          ...opt,
          seq: nextSeqFor(list),
        });
        restored = true;
      }
    }
    return restored;
  };

  const pollOnceUnified = async (
    nodeId: string,
    sessionId: string,
    gen: number,
    sinceSeq: number,
    wasBusyBeforePoll: boolean,
    forceFullReplay: boolean,
  ): Promise<"handled" | "fallback"> => {
    if (!api.runtime?.sessionEvents) return "fallback";
    const res = await safeInvoke(() =>
      api.runtime?.sessionEvents({ nodeId, sessionId, sinceSeq }),
    );
    if ((pollGeneration.get(sessionId) ?? 0) !== gen) return "handled";
    if (isRuntimeEventsRouteNotFound(res)) {
      runtimeEventsUnsupportedNodes.add(nodeId);
      return "fallback";
    }
    if (!res?.ok || !res.data) return "handled";

    const data: HostSessionEventsResponse = res.data;
    const rawLastSeq =
      typeof data.lastSeq === "number" && Number.isFinite(data.lastSeq)
        ? data.lastSeq
        : undefined;
    const serverTruncated = data.truncated === true;
    const cursorRegressed =
      !forceFullReplay &&
      sinceSeq > 0 &&
      rawLastSeq !== undefined &&
      rawLastSeq < sinceSeq;

    if (cursorRegressed && !serverTruncated) {
      lastSeqBySession.set(sessionId, 0);
      resetMetisSessionEventsCursor(state, sessionId);
      await pollOnceInternal(nodeId, sessionId, true);
      return "handled";
    }

    let changed = false;
    const existingList = state.messagesBySession[sessionId];
    const preExistingUserIds = existingList
      ? new Set(
          existingList
            .filter((m) => m.role === "user")
            .map((m) => m.id),
        )
      : undefined;
    const hasOnlyOptimisticBeforeInitialHydrate =
      sinceSeq === 0 &&
      !hydratedSessions.has(sessionId) &&
      Boolean(
        existingList &&
          existingList.length > 0 &&
          existingList.every((m) => m.role === "user" && m.id.startsWith("u-")),
      );
    const needsCleanRebuild =
      serverTruncated ||
      forceFullReplay ||
      hasOnlyOptimisticBeforeInitialHydrate;
    const isHistoricalReplay =
      (sinceSeq === 0 && !wasBusyBeforePoll) || needsCleanRebuild;

    let deferredOptimistic: MessageItem[] = [];
    if (data.events.length > 0) {
      deferredOptimistic = extractTrailingOptimisticUsers(existingList);
      if (deferredOptimistic.length > 0 && existingList) {
        state.messagesBySession[sessionId] = existingList.slice(
          0,
          existingList.length - deferredOptimistic.length,
        );
      }
    }
    if (needsCleanRebuild && data.events.length > 0) {
      lastSeqBySession.set(sessionId, 0);
      resetMetisSessionEventsCursor(state, sessionId);
      turnStartTsBySession.delete(sessionId);
      lastEventTsBySession.delete(sessionId);
      state.messagesBySession[sessionId] = [];
      const rebuildSess = state.sessions.find((s) => s.id === sessionId);
      if (rebuildSess && rebuildSess.activeCompaction != null) {
        rebuildSess.activeCompaction = null;
      }
      const existingApproval = state.pendingApprovalsBySession[sessionId];
      if (existingApproval) {
        permOptionsByRequest.delete(existingApproval.id);
        delete state.pendingApprovalsBySession[sessionId];
      }
      changed = true;
    }

    const prevCmds = state.commandsBySessionKey?.[sessionId];
    const prevCmdSig = prevCmds ? slashCommandsSignature(prevCmds) : null;
    const prevApprovalId = state.pendingApprovalsBySession[sessionId]?.id;

    let modifiedFileInBatch = false;
    let settledTurnStopReason: string | undefined;
    let lastEventTs: number | undefined;
    let sawFreshCompactionStarted = false;

    for (const ev of data.events) {
      if (ev.timestampMs > 0) {
        lastEventTs = ev.timestampMs;
        lastEventTsBySession.set(sessionId, ev.timestampMs);
      }
      if (ev.kind === "permission_request" && ev.options && ev.options.length > 0) {
        permOptionsByRequest.set(
          ev.requestId,
          ev.options
            .map((o) => ({ optionId: o.optionId, kind: o.kind }))
            .filter((o) => o.optionId.length > 0),
        );
      } else if (ev.kind === "permission_resolved") {
        permOptionsByRequest.delete(ev.requestId);
      } else if (
        !isHistoricalReplay &&
        ev.kind === "tool_call" &&
        ev.status === "done" &&
        ACP_FILE_MODIFYING_TOOL_NAME_RE.test(ev.name)
      ) {
        modifiedFileInBatch = true;
      } else if (ev.kind === "turn_complete") {
        settledTurnStopReason = ev.stopReason ?? "";
        sawFreshCompactionStarted = false;
      } else if (ev.kind === "compaction_update") {
        sawFreshCompactionStarted = ev.status === "started";
      }
    }

    const aborting = isSessionAborting(sessionId);
    const dataForApply: HostSessionEventsResponse = aborting
      ? {
          ...data,
          state: data.state === "running" ? "idle" : data.state,
          events: data.events.map((ev) =>
            ev.kind === "state_change" && ev.state === "running"
              ? { ...ev, state: "idle" }
              : ev,
          ),
        }
      : data;
    const applyRes = applyMetisSessionEventsToDesktopState(
      state,
      nodeId,
      dataForApply,
    );
    if (applyRes.changed) changed = true;
    if (
      prevApprovalId &&
      state.pendingApprovalsBySession[sessionId]?.id !== prevApprovalId
    ) {
      permOptionsByRequest.delete(prevApprovalId);
    }

    const nextSeq = Math.max(
      needsCleanRebuild ? 0 : sinceSeq,
      applyRes.lastSeq,
    );
    lastSeqBySession.set(sessionId, nextSeq);

    if (deferredOptimistic.length > 0) {
      if (
        restoreUnmatchedOptimisticUsers(
          sessionId,
          deferredOptimistic,
          needsCleanRebuild
            ? undefined
            : { excludeUserIds: preExistingUserIds, preserveSequence: true },
        )
      ) {
        changed = true;
      }
    }

    const nextCmds = state.commandsBySessionKey?.[sessionId];
    const nextCmdSig = nextCmds ? slashCommandsSignature(nextCmds) : null;
    if (nextCmdSig !== null && nextCmdSig !== prevCmdSig) {
      onCommandsChanged?.(nodeId, sessionId);
    }

    const sess = state.sessions.find((s) => s.id === sessionId);
    if (
      sess &&
      sess.configOptions &&
      sess.configOptions.length > 0 &&
      sess.provider &&
      backfillNodeModelsFromConfigOptions(nodeId, sess.provider, sess.configOptions)
    ) {
      changed = true;
    }

    if (modifiedFileInBatch && sess) {
      bumpDiffRevision(state, sess.hostId || nodeId, sess.cwd);
    }

    const isArchivedNow = Boolean(sess?.archived || data.state === "archived");
    const isNowIdle = Boolean(
      !isArchivedNow &&
        (sess?.status === "idle" ||
          dataForApply.state === "idle" ||
          dataForApply.state === "error"),
    );
    if (
      sess &&
      sess.activeCompaction != null &&
      (isArchivedNow ||
        data.state === "error" ||
        (wasBusyBeforePoll && isNowIdle && !sawFreshCompactionStarted))
    ) {
      sess.activeCompaction = null;
      changed = true;
    }
    if (
      !isHistoricalReplay &&
      wasBusyBeforePoll &&
      (settledTurnStopReason !== undefined || isNowIdle) &&
      sess &&
      !isArchivedNow
    ) {
      bumpDiffRevision(state, sess.hostId || nodeId, sess.cwd);
      if (
        sessionId !== state.activeSessionId &&
        !isCancelledStopReason(settledTurnStopReason)
      ) {
        sess.unread = true;
        const ts = lastEventTs ?? lastEventTsBySession.get(sessionId) ?? now();
        (sess as { updatedAtMs?: number }).updatedAtMs = ts;
        sess.updatedLabel = formatRelativeTime(ts, ts);
        changed = true;
      }
      if (sess.hostId && sess.cwd) {
        onGitRefresh?.(sess.hostId, sess.cwd, sessionId);
      }
    }

    hydratedSessions.add(sessionId);

    const activeChildren =
      !isArchivedNow && hasActiveSubagentChildren(sessionId);
    const selfActive =
      !isArchivedNow &&
      (aborting && data.state === "running"
        ? true
        : sess
          ? sess.status === "running" ||
            sess.status === "approval" ||
            sess.status === "question"
          : data.state === "running" ||
            data.state === "approval" ||
            data.state === "question");

    if (isArchivedNow) {
      if (timers.has(sessionId)) stopPolling(sessionId);
    } else if (selfActive) {
      if (timers.has(sessionId)) {
        scheduleTimer(nodeId, sessionId, activePollMs);
      }
    } else if (activeChildren) {
      scheduleTimer(nodeId, sessionId, childWaitPollMs);
    } else if (timers.has(sessionId)) {
      stopPolling(sessionId);
    }

    if (changed) emit();
    return "handled";
  };

  const pollOnceInternal = async (
    nodeId: string,
    sessionId: string,
    forceFullReplay = false,
  ): Promise<void> => {
    const gen = pollGeneration.get(sessionId) ?? 0;
    const sinceSeq = forceFullReplay ? 0 : (lastSeqBySession.get(sessionId) ?? 0);
    const preSess = state.sessions.find((s) => s.id === sessionId);
    const wasBusyBeforePoll = Boolean(
      preSess &&
        !preSess.archived &&
        (preSess.status === "running" ||
          preSess.status === "approval" ||
          preSess.status === "question"),
    );
    if (shouldUseUnifiedRuntimeEvents(nodeId, sessionId, preSess)) {
      const outcome = await pollOnceUnified(
        nodeId,
        sessionId,
        gen,
        sinceSeq,
        wasBusyBeforePoll,
        forceFullReplay,
      );
      if (outcome === "handled") return;
    }
    if (!api.acp?.sessionEvents) return;
    const res = await safeInvoke(() =>
      api.acp?.sessionEvents({ nodeId, sessionId, sinceSeq }),
    );
    if ((pollGeneration.get(sessionId) ?? 0) !== gen) return;
    if (!res?.ok || !isRec(res.data)) return;

    const rawLastSeq = isRec(res.data.session)
      ? num(res.data.session.lastSeq)
      : undefined;
    const serverResetRequired = res.data.resetRequired === true;
    const cursorRegressed =
      !forceFullReplay &&
      sinceSeq > 0 &&
      rawLastSeq !== undefined &&
      rawLastSeq < sinceSeq;

    // If the server's lastSeq regressed without returning a full replay payload,
    // immediately perform one full replay from seq 0 so history stays intact.
    if (cursorRegressed && !serverResetRequired) {
      lastSeqBySession.set(sessionId, 0);
      await pollOnceInternal(nodeId, sessionId, true);
      return;
    }

    let changed = false;
    const events = Array.isArray(res.data.events) ? res.data.events : [];
    const existingList = state.messagesBySession[sessionId];
    const preExistingUserIds = existingList
      ? new Set(
          existingList
            .filter((m) => m.role === "user")
            .map((m) => m.id),
        )
      : undefined;
    const hasOnlyOptimisticBeforeInitialHydrate =
      sinceSeq === 0 &&
      !hydratedSessions.has(sessionId) &&
      Boolean(
        existingList &&
          existingList.length > 0 &&
          existingList.every((m) => m.role === "user" && m.id.startsWith("u-")),
      );
    const needsCleanRebuild =
      serverResetRequired ||
      forceFullReplay ||
      hasOnlyOptimisticBeforeInitialHydrate;
    const isHistoricalReplay =
      (sinceSeq === 0 && !wasBusyBeforePoll) || needsCleanRebuild;
    let deferredOptimistic: MessageItem[] = [];
    if (events.length > 0) {
      deferredOptimistic = extractTrailingOptimisticUsers(existingList);
      if (deferredOptimistic.length > 0 && existingList) {
        state.messagesBySession[sessionId] = existingList.slice(
          0,
          existingList.length - deferredOptimistic.length,
        );
      }
    }
    if (needsCleanRebuild && events.length > 0) {
      lastSeqBySession.set(sessionId, 0);
      turnStartTsBySession.delete(sessionId);
      lastEventTsBySession.delete(sessionId);
      state.messagesBySession[sessionId] = [];
      const rebuildSess = state.sessions.find((s) => s.id === sessionId);
      if (rebuildSess && rebuildSess.activeCompaction != null) {
        rebuildSess.activeCompaction = null;
      }
      changed = true;
    }
    let markedLiveSettledThisPoll = false;
    let sawFreshCompactionStarted = false;
    for (const env of events) {
      if (isRec(env) && isRec(env.event)) {
        const evKind = str(env.event.kind);
        if (evKind === "compaction_update") {
          sawFreshCompactionStarted =
            parseMetisCompactionStatus(env.event.status) === "started";
        } else if (evKind === "state_update") {
          const st = str(env.event.state);
          if (st === "idle" || st === "closed" || st === "error") {
            sawFreshCompactionStarted = false;
          }
        }
      }
      if (
        isRec(env) &&
        applyEventEnvelope(nodeId, sessionId, env, {
          isReplay: isHistoricalReplay,
          onLiveSettled: () => {
            markedLiveSettledThisPoll = true;
          },
        })
      ) {
        changed = true;
      }
    }
    if (deferredOptimistic.length > 0) {
      if (
        restoreUnmatchedOptimisticUsers(
          sessionId,
          deferredOptimistic,
          needsCleanRebuild
            ? undefined
            : { excludeUserIds: preExistingUserIds, preserveSequence: true },
        )
      ) {
        changed = true;
      }
    }
    if (isRec(res.data.engine)) {
      const rawEngine = res.data.engine;
      const engineId = str(rawEngine.id);
      if (engineId) {
        if (
          upsertExternalEngineInState(
            state,
            nodeId,
            rawEngine as unknown as ExternalEngineInfo,
          )
        ) {
          changed = true;
        }
        const quotaFromEngine = convertExternalEngineToProviderQuota(
          rawEngine,
          now(),
        );
        if (
          quotaFromEngine &&
          upsertNodeQuotaSnapshot(state, nodeId, quotaFromEngine, {
            onlyIfNewer: true,
          })
        ) {
          changed = true;
        }
      }
    }
    hydratedSessions.add(sessionId);
    let rawSessState: string | undefined;
    if (isRec(res.data.session)) {
      if (syncPendingPermissions(sessionId, res.data.session)) changed = true;
      if (syncPendingElicitations(sessionId, res.data.session)) changed = true;
      const rawSess = res.data.session;
      if (
        Array.isArray(rawSess.availableCommands) &&
        syncAcpAvailableCommands(nodeId, sessionId, rawSess.availableCommands)
      ) {
        changed = true;
      }
      const sess = state.sessions.find((s) => s.id === sessionId);
      if (sess) {
        const nextTiming = parseSubagentTiming(rawSess.subagentTiming);
        if (
          nextTiming &&
          JSON.stringify(sess.subagentTiming) !== JSON.stringify(nextTiming)
        ) {
          sess.subagentTiming = nextTiming;
          changed = true;
        }
        const nextChildren = parseSubagentCatalog(rawSess.subagentChildren);
        if (
          nextChildren &&
          JSON.stringify(sess.subagentChildren) !== JSON.stringify(nextChildren)
        ) {
          sess.subagentChildren = nextChildren;
          changed = true;
        }
        const nextLabel = str(rawSess.subagentLabel);
        if (nextLabel && sess.subagentLabel !== nextLabel) {
          sess.subagentLabel = nextLabel;
          changed = true;
        }
        const nextName = str(rawSess.subagentName);
        if (nextName && sess.subagentName !== nextName) {
          sess.subagentName = nextName;
          changed = true;
        }
        const nextConfigMeta = extractAcpConfigModelAndEffort(
          rawSess.configOptions,
        );
        if ("plan" in rawSess) {
          const nextPlan = normalizeAcpPlanSnapshot(rawSess.plan) ?? null;
          if (JSON.stringify(sess.plan ?? null) !== JSON.stringify(nextPlan)) {
            sess.plan = nextPlan;
            changed = true;
          }
        }
        const normalizedConfigOpts = normalizeAcpConfigOptions(
          rawSess.configOptions,
        );
        if (
          normalizedConfigOpts !== undefined &&
          JSON.stringify(sess.configOptions ?? null) !==
            JSON.stringify(normalizedConfigOpts)
        ) {
          sess.configOptions = normalizedConfigOpts;
          changed = true;
        }
        if (
          normalizedConfigOpts &&
          normalizedConfigOpts.length > 0 &&
          sess.provider &&
          backfillNodeModelsFromConfigOptions(
            nodeId,
            sess.provider,
            normalizedConfigOpts,
          )
        ) {
          changed = true;
        }
        const nextModel = nextConfigMeta.model ?? str(rawSess.model);
        if (nextModel && sess.model !== nextModel) {
          sess.model = nextModel;
          changed = true;
        }
        const nextEffort = nextConfigMeta.effort ?? str(rawSess.thoughtLevel);
        if (nextEffort && sess.effort !== nextEffort) {
          sess.effort = nextEffort;
          changed = true;
        }
        const nextPermissionPreset =
          normalizePermissionMode(rawSess.permissionMode) ??
          mapAcpConfigOptionsToMode(rawSess.configOptions) ??
          mapAcpModeValue(rawSess.mode);
        if (
          nextPermissionPreset &&
          sess.permissionPreset !== nextPermissionPreset
        ) {
          sess.permissionPreset = nextPermissionPreset;
          changed = true;
        }
      }
      if (sess && isRec(rawSess.lastTelemetry)) {
        if (applyAcpTurnTelemetryToTelemetry(sess.telemetry, rawSess.lastTelemetry)) {
          changed = true;
        }
      }
      if (sess && isRec(rawSess.usage)) {
        if (applyAcpUsageToTelemetry(sess.telemetry, rawSess.usage)) {
          changed = true;
        }
      }
      rawSessState = str(rawSess.state);
      const isArchived = Boolean(sess?.archived || rawSess.archived === true);
      const isSettledState =
        isArchived ||
        rawSessState === "idle" ||
        rawSessState === "closed" ||
        rawSessState === "error";
      const parsedTiming = parseSubagentTiming(rawSess.subagentTiming);
      const effectiveTiming = parsedTiming ?? sess?.subagentTiming;
      const telemetryDurationMs = isRec(rawSess.lastTelemetry)
        ? num(rawSess.lastTelemetry.durationMs)
        : undefined;
      const list = state.messagesBySession[sessionId] ?? [];

      if (isSettledState) {
        turnStartTsBySession.delete(sessionId);
        if (
          sess &&
          sess.activeCompaction != null &&
          (isArchived ||
            rawSessState === "error" ||
            rawSessState === "closed" ||
            (wasBusyBeforePoll && !sawFreshCompactionStarted))
        ) {
          sess.activeCompaction = null;
          changed = true;
        }
        const fallbackEndTs =
          lastEventTsBySession.get(sessionId) ?? num(rawSess.lastActivityMs);
        if (settleStreamingAssistants(list, fallbackEndTs)) {
          changed = true;
        }
        let finalAssistant: MessageItem | undefined;
        for (let i = list.length - 1; i >= 0; i -= 1) {
          const m = list[i];
          if (
            m &&
            m.role === "assistant" &&
            !m.receipt &&
            !m.systemContext &&
            !m.compaction
          ) {
            finalAssistant = m;
            break;
          }
        }
        if (finalAssistant) {
          const validTelemetryDuration =
            telemetryDurationMs !== undefined && telemetryDurationMs > 0
              ? Math.round(telemetryDurationMs)
              : undefined;
          const validSubagentSettledMs =
            effectiveTiming && effectiveTiming.settledMs > 0
              ? Math.round(effectiveTiming.settledMs)
              : undefined;
          const isSubagentSess =
            sess?.origin === "subagent" || rawSess.origin === "subagent";
          const fallbackDuration =
            validTelemetryDuration ??
            (isSubagentSess ? validSubagentSettledMs : undefined);
          if (
            fallbackDuration !== undefined &&
            (finalAssistant.elapsedMs === undefined ||
              finalAssistant.elapsedMs === 0)
          ) {
            finalAssistant.elapsedMs = fallbackDuration;
            changed = true;
          }
        }
      } else if (rawSessState === "running") {
        const activeSince = effectiveTiming?.active?.since;
        if (
          typeof activeSince === "number" &&
          Number.isFinite(activeSince) &&
          activeSince > 0
        ) {
          turnStartTsBySession.set(sessionId, activeSince);
          for (let i = list.length - 1; i >= 0; i -= 1) {
            const m = list[i];
            if (!m || m.receipt) continue;
            if (m.role === "user" || m.systemContext || m.compaction) break;
            if (m.role === "assistant") {
              if (
                (m.streaming || m.elapsedMs === undefined) &&
                m.startedAt !== activeSince
              ) {
                m.startedAt = activeSince;
                changed = true;
              }
              break;
            }
          }
        }
      }

      const rawTelemetryStopReason = isRec(rawSess.lastTelemetry)
        ? str(rawSess.lastTelemetry.stopReason)
        : undefined;
      const settledByCancel = isCancelledStopReason(rawTelemetryStopReason);

      if (sess && isArchived) {
        if (sess.status !== "archived") {
          sess.status = "archived";
          changed = true;
        }
        if (sess.telemetry.backgroundJobs !== 0) {
          sess.telemetry.backgroundJobs = 0;
          changed = true;
        }
      } else if (
        (rawSessState === "idle" ||
          rawSessState === "closed" ||
          rawSessState === "error") &&
        sess?.status === "running"
      ) {
        sess.status = "idle";
        sess.telemetry.backgroundJobs = 0;
        changed = true;
        if (wasBusyBeforePoll && !markedLiveSettledThisPoll) {
          markedLiveSettledThisPoll = true;
          bumpDiffRevision(state, sess.hostId || nodeId, sess.cwd);
          if (sessionId !== state.activeSessionId && !settledByCancel) {
            sess.unread = true;
            const ts =
              lastEventTsBySession.get(sessionId) ??
              num(rawSess.lastActivityMs) ??
              now();
            (sess as { updatedAtMs?: number }).updatedAtMs = ts;
            sess.updatedLabel = formatRelativeTime(ts, ts);
          }
        }
        if (wasBusyBeforePoll && sess.hostId && sess.cwd) {
          onGitRefresh?.(sess.hostId, sess.cwd, sessionId);
        }
      } else if (
        sess &&
        !isArchived &&
        wasBusyBeforePoll &&
        !markedLiveSettledThisPoll &&
        (rawSessState === "idle" ||
          rawSessState === "closed" ||
          rawSessState === "error")
      ) {
        markedLiveSettledThisPoll = true;
        bumpDiffRevision(state, sess.hostId || nodeId, sess.cwd);
        if (sessionId !== state.activeSessionId && !settledByCancel) {
          sess.unread = true;
          const ts =
            lastEventTsBySession.get(sessionId) ??
            num(rawSess.lastActivityMs) ??
            now();
          (sess as { updatedAtMs?: number }).updatedAtMs = ts;
          sess.updatedLabel = formatRelativeTime(ts, ts);
          changed = true;
        }
      } else if (
        rawSessState === "running" &&
        sess &&
        sess.status === "idle" &&
        !isSessionAborting(sessionId)
      ) {
        sess.status = "running";
        sess.telemetry.backgroundJobs = 1;
        changed = true;
      } else if (
        (rawSessState === "requires_action" ||
          rawSessState === "waiting_permission") &&
        sess &&
        sess.status !== "approval"
      ) {
        sess.status = "approval";
        changed = true;
      } else if (
        rawSessState === "waiting_elicitation" &&
        sess &&
        !state.pendingApprovalsBySession[sessionId] &&
        sess.status !== "question"
      ) {
        sess.status = "question";
        changed = true;
      }
    }

    const currentSess = state.sessions.find((s) => s.id === sessionId);
    const isArchivedNow = Boolean(
      currentSess?.archived ||
        (isRec(res.data.session) && res.data.session.archived === true),
    );
    const activeChildren =
      !isArchivedNow && hasActiveSubagentChildren(sessionId);
    const selfActive =
      !isArchivedNow &&
      ((isSessionAborting(sessionId) && rawSessState === "running") ||
        (currentSess
          ? currentSess.status === "running" ||
            currentSess.status === "approval" ||
            currentSess.status === "question"
          : rawSessState === "running" ||
            rawSessState === "requires_action" ||
            rawSessState === "waiting_permission" ||
            rawSessState === "waiting_elicitation"));

    if (isArchivedNow) {
      if (timers.has(sessionId)) stopPolling(sessionId);
    } else if (selfActive) {
      if (timers.has(sessionId)) {
        scheduleTimer(nodeId, sessionId, activePollMs);
      }
    } else if (activeChildren) {
      scheduleTimer(nodeId, sessionId, childWaitPollMs);
    } else if (timers.has(sessionId)) {
      stopPolling(sessionId);
    }

    if (changed) emit();
  };

  const pollOnce = async (nodeId: string, sessionId: string): Promise<void> => {
    const existingFlight = inFlightPolls.get(sessionId);
    if (existingFlight) {
      await existingFlight;
      return;
    }
    const task = pollOnceInternal(nodeId, sessionId, false).finally(() => {
      if (inFlightPolls.get(sessionId) === task) {
        inFlightPolls.delete(sessionId);
      }
    });
    inFlightPolls.set(sessionId, task);
    await task;
  };

  const hydrateIfNeeded = async (
    nodeId: string,
    sessionId: string,
  ): Promise<void> => {
    if (hydratedSessions.has(sessionId)) return;
    await pollOnce(nodeId, sessionId);
  };

  const isHydrated = (sessionId: string): boolean =>
    hydratedSessions.has(sessionId);

  const stopPolling = (sessionId: string): void => {
    pollGeneration.set(sessionId, (pollGeneration.get(sessionId) ?? 0) + 1);
    inFlightPolls.delete(sessionId);
    const t = timers.get(sessionId);
    if (t) {
      clearInterval(t);
      timers.delete(sessionId);
    }
    timerIntervals.delete(sessionId);
  };

  const startPolling = (nodeId: string, sessionId: string): void => {
    const sess = state.sessions.find((s) => s.id === sessionId);
    const selfActive =
      !sess ||
      sess.status === "running" ||
      sess.status === "approval" ||
      sess.status === "question";
    const intervalMs =
      !selfActive && hasActiveSubagentChildren(sessionId)
        ? childWaitPollMs
        : activePollMs;
    scheduleTimer(nodeId, sessionId, intervalMs);
    if (!inFlightPolls.has(sessionId)) {
      void pollOnce(nodeId, sessionId);
    }
  };

  const isPolling = (sessionId: string): boolean => timers.has(sessionId);

  const resolvePermissionOptionId = (
    requestId: string,
    decision: "allow_once" | "allow_session" | "deny",
  ): string | undefined => {
    const opts = permOptionsByRequest.get(requestId) ?? [];
    if (decision === "deny") {
      return opts.find((o) => /reject|deny/i.test(o.kind ?? o.optionId))
        ?.optionId;
    }
    // "Allow for this session" is recorded by Metis Server itself. Always
    // return a one-shot engine option when available so the engine keeps
    // routing future requests through Metis (and mode changes stay effective).
    return (
      opts.find((o) => /allow_once|once/i.test(o.kind ?? o.optionId))
        ?.optionId ??
      opts.find((o) => /allow/i.test(o.kind ?? o.optionId))?.optionId ??
      opts[0]?.optionId ??
      "allow_once"
    );
  };

  const clearPermissionOptions = (requestId: string): void => {
    permOptionsByRequest.delete(requestId);
  };

  return {
    startPolling,
    stopPolling,
    pollOnce,
    hydrateIfNeeded,
    isHydrated,
    isPolling,
    resolvePermissionOptionId,
    clearPermissionOptions,
    dispose() {
      for (const sid of timers.keys()) {
        pollGeneration.set(sid, (pollGeneration.get(sid) ?? 0) + 1);
      }
      for (const t of timers.values()) clearInterval(t);
      timers.clear();
      timerIntervals.clear();
      inFlightPolls.clear();
      hydratedSessions.clear();
      turnStartTsBySession.clear();
      lastEventTsBySession.clear();
      toolStartedAt.clear();
      permOptionsByRequest.clear();
      runtimeEventsUnsupportedNodes.clear();
    },
  };
}
