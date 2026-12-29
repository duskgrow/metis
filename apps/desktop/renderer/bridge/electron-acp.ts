import {
  extractConfigModelAndEffort,
  normalizeSubagentMode as normalizeProtocolSubagentMode,
  parseHostSessionConfigOptionType,
  parseHostSessionState,
  parseHostSessionSubagentSource,
  parseMetisPlanEntryPriority,
  parseMetisPlanEntryStatus,
  parseMetisQuestionMode,
  sanitizeExternalElicitationUrl,
  type HostElicitationFieldSchema,
  type HostElicitationFormSchema,
  type HostRuntimeCapabilities,
  type HostSessionConfigChoice,
  type HostSessionConfigOption,
  type HostSessionState,
  type HostSessionSummary,
  type MetisPlanEntry,
  type MetisPlanSnapshot,
} from "@metis/protocol/runtime";
import {
  buildAcpElicitationChoiceContent,
  tryExtractChoiceQuestionsFromElicitationSchema,
  type ExtractedElicitationChoiceQuestions,
} from "./ask-question-semantics";
import {
  formatRelativeTime,
  parseSubagentCatalog,
  parseSubagentTiming,
} from "./dsh-normalizers";
import {
  normalizeQuestionItems,
  normalizeQuestionOptions,
} from "./dsh-telemetry";
import { safeInvoke, type ElectronDesktopApi } from "./electron-ipc-types";
import { formatUserError } from "./error-messages";
import {
  isInternalMetisSidecarCwd,
  isLikelyManagedWorktreePath,
  pathBaseName,
  resolveMainRepoRootFromGit,
  sameWorkspacePath,
} from "./path-utils";
import {
  findAcpModeConfigOption,
  mapAcpModeValue,
  normalizePermissionMode,
} from "./permission-modes";
import {
  applyHostTelemetryToTelemetry,
  applyHostUsageToTelemetry,
  applyMetisSessionEventsToDesktopState,
  resetAppliedSessionEventState,
  seedAppliedSessionEventSeq,
} from "./runtime-events";
import {
  clearSessionErrorsOnState,
  recordScopedErrorOnState,
} from "./scoped-error-store";
import {
  buildSessionHistoryCacheEntry,
  extractCommittedMessagesForCache,
  shouldInvalidateCachedHistory,
  type SessionHistoryCacheAdapter,
  type SessionHistoryCacheEntry,
} from "./session-history-cache";
import type {
  DesktopSnapshot,
  ExternalEngineInfo,
  HostNode,
  HostStatus,
  ModelCatalogEntry,
  PendingQuestion,
  SessionItem,
  SessionTelemetry,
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

const DEFAULT_ACTIVE_POLL_INTERVAL_MS = 16;
const DEFAULT_CHILD_WAIT_POLL_INTERVAL_MS = 1000;
const DEFAULT_LONG_POLL_WAIT_MS = 20_000;
const DEFAULT_CHILD_WAKEUP_GRACE_MS = 5_000;
const DEFAULT_IDLE_WATCH_MIN_INTERVAL_MS = 1_000;
const DEFAULT_IDLE_WATCH_FOLLOWUP_DELAY_MS = 50;
const ACTIVE_SUBAGENT_CHILD_STATES = new Set([
  "running",
  "approval",
  "question",
  "in_progress",
  "waiting_permission",
  "waiting_elicitation",
]);
const TERMINAL_SUBAGENT_CHILD_STATES = new Set([
  "idle",
  "completed",
  "done",
  "error",
  "failed",
  "cancelled",
  "canceled",
]);
const DEFAULT_ERROR_BACKOFF_SCHEDULE_MS: readonly number[] = [
  500, 1_000, 2_000, 4_000, 8_000, 15_000,
];
const PERMANENT_SESSION_ERROR_CODES = new Set([
  "SESSION_NOT_FOUND",
  "NOT_FOUND",
  "ERR_NOT_FOUND",
  "UNSUPPORTED_METHOD",
  "INVALID_SESSION",
]);

function isPermanentSessionError(
  res: { readonly ok?: boolean; readonly code?: string } | undefined,
): boolean {
  if (!res || res.ok) return false;
  if (typeof res.code !== "string") return false;
  return PERMANENT_SESSION_ERROR_CODES.has(res.code.trim().toUpperCase());
}

function normalizeAcpSubagentMode(
  raw: unknown,
): "one-shot" | "continuable" | "unknown" | undefined {
  const mode = normalizeProtocolSubagentMode(raw);
  return mode && mode !== "external" ? mode : undefined;
}

function mapAcpStateToHostState(
  rawState?: string,
  hasPendingPerms?: boolean,
  archived?: boolean,
  hasPendingElicitations?: boolean,
): HostSessionState {
  if (archived) return "archived";
  if (hasPendingPerms) return "approval";
  if (hasPendingElicitations) return "question";
  const lower = rawState?.trim().toLowerCase();
  if (lower === "error" || lower === "failed") return "error";
  const parsed = parseHostSessionState(rawState);
  if (parsed) return parsed;
  if (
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
  if (lower === "waiting_elicitation") {
    return "question";
  }
  return "idle";
}

function mapAcpStateToSessionStatus(
  rawState?: string,
  hasPendingPerms?: boolean,
  archived?: boolean,
  hasPendingElicitations?: boolean,
): SessionItem["status"] {
  const hostState = mapAcpStateToHostState(
    rawState,
    hasPendingPerms,
    archived,
    hasPendingElicitations,
  );
  return hostState === "error" ? "idle" : hostState;
}

function applyRawLegacyUsage(
  telemetry: SessionTelemetry,
  rawUsage: unknown,
): boolean {
  if (!isRec(rawUsage)) return false;
  return applyHostUsageToTelemetry(telemetry, {
    contextUsedTokens: num(rawUsage.contextUsedTokens),
    contextWindowTokens: num(rawUsage.contextWindowTokens),
    inputTokens: num(rawUsage.inputTokens) ?? num(rawUsage.uncachedInputTokens),
    outputTokens: num(rawUsage.outputTokens),
    cacheReadTokens:
      num(rawUsage.cacheReadTokens) ?? num(rawUsage.cachedReadTokens),
    cacheWriteTokens:
      num(rawUsage.cacheWriteTokens) ?? num(rawUsage.cachedWriteTokens),
    thoughtTokens: num(rawUsage.thoughtTokens) ?? num(rawUsage.reasoningTokens),
    costUsd: num(rawUsage.costUsd),
    costCurrency: str(rawUsage.costCurrency),
    cacheHitPct: num(rawUsage.cacheHitPct),
    systemTokens: num(rawUsage.systemTokens),
    toolsTokens: num(rawUsage.toolsTokens),
    messageTokens: num(rawUsage.messageTokens),
  });
}

function applyRawLegacyTelemetry(
  telemetry: SessionTelemetry,
  rawTelemetry: unknown,
): boolean {
  if (!isRec(rawTelemetry)) return false;
  let changed = applyHostTelemetryToTelemetry(telemetry, {
    tokPerSec:
      num(rawTelemetry.tokPerSec) ?? num(rawTelemetry.estimatedTokPerSec),
    ttftMs: num(rawTelemetry.ttftMs),
    llmMs: num(rawTelemetry.llmMs),
    toolMs: num(rawTelemetry.toolMs) ?? num(rawTelemetry.toolDurationMs),
    durationMs: num(rawTelemetry.durationMs) ?? num(rawTelemetry.totalMs),
    stopReason: str(rawTelemetry.stopReason),
  });
  if (isRec(rawTelemetry.usage)) {
    if (applyRawLegacyUsage(telemetry, rawTelemetry.usage)) {
      changed = true;
    }
  }
  return changed;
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

function extractAcpTitledEnumFromBranches(
  rawBranches: unknown,
): { readonly enum: string[]; readonly enumNames?: string[] } | undefined {
  if (!Array.isArray(rawBranches) || rawBranches.length === 0) return undefined;
  const values: string[] = [];
  const names: string[] = [];
  let hasLabel = false;
  for (const branch of rawBranches) {
    if (!isRec(branch)) return undefined;
    let val: string | undefined;
    if (typeof branch.const === "string") {
      val = branch.const;
    } else if (
      Array.isArray(branch.enum) &&
      branch.enum.length === 1 &&
      typeof branch.enum[0] === "string"
    ) {
      val = branch.enum[0];
    }
    if (val === undefined) return undefined;
    const label = str(branch.title) ?? str(branch.description);
    if (label) hasLabel = true;
    values.push(val);
    names.push(label ?? val);
  }
  return values.length > 0
    ? { enum: values, ...(hasLabel ? { enumNames: names } : {}) }
    : undefined;
}

function normalizeAcpElicitationFieldSchema(
  raw: unknown,
): HostElicitationFieldSchema | undefined {
  if (!isRec(raw)) return undefined;
  const rawType = str(raw.type)?.toLowerCase();
  const titledEnum =
    extractAcpTitledEnumFromBranches(raw.oneOf) ??
    extractAcpTitledEnumFromBranches(raw.anyOf);
  let fieldType: HostElicitationFieldSchema["type"] | undefined;
  if (
    rawType === "string" ||
    rawType === "number" ||
    rawType === "integer" ||
    rawType === "boolean" ||
    rawType === "array"
  ) {
    fieldType = rawType;
  } else if (Array.isArray(raw.enum) || titledEnum !== undefined) {
    fieldType = "string";
  } else if (isRec(raw.items)) {
    fieldType = "array";
  }
  if (!fieldType) {
    return undefined;
  }
  const title = str(raw.title);
  const description = str(raw.description);
  const format = str(raw.format);
  const directEnum = Array.isArray(raw.enum)
    ? raw.enum.filter((v): v is string => typeof v === "string")
    : undefined;
  const directEnumNames = Array.isArray(raw.enumNames)
    ? raw.enumNames.filter((v): v is string => typeof v === "string")
    : undefined;
  const enumVals =
    directEnum && directEnum.length > 0 ? directEnum : titledEnum?.enum;
  const enumNames =
    directEnum && directEnum.length > 0
      ? directEnumNames
      : (directEnumNames ?? titledEnum?.enumNames);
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
    const directItemEnum = Array.isArray(raw.items.enum)
      ? raw.items.enum.filter((v): v is string => typeof v === "string")
      : undefined;
    const directItemEnumNames = Array.isArray(raw.items.enumNames)
      ? raw.items.enumNames.filter((v): v is string => typeof v === "string")
      : undefined;
    const titledItemEnum =
      extractAcpTitledEnumFromBranches(raw.items.anyOf) ??
      extractAcpTitledEnumFromBranches(raw.items.oneOf);
    const itemEnum =
      directItemEnum && directItemEnum.length > 0
        ? directItemEnum
        : titledItemEnum?.enum;
    const itemEnumNames =
      directItemEnum && directItemEnum.length > 0
        ? directItemEnumNames
        : (directItemEnumNames ?? titledItemEnum?.enumNames);
    items = {
      ...(raw.items.type === "string" || (itemEnum && itemEnum.length > 0)
        ? { type: "string" as const }
        : {}),
      ...(itemEnum && itemEnum.length > 0 ? { enum: itemEnum } : {}),
      ...(itemEnumNames && itemEnumNames.length > 0
        ? { enumNames: itemEnumNames }
        : {}),
    };
  }
  return {
    type: fieldType,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(format ? { format } : {}),
    ...(enumVals && enumVals.length > 0 ? { enum: enumVals } : {}),
    ...(enumNames && enumNames.length > 0 ? { enumNames } : {}),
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

export {
  buildAcpElicitationChoiceContent,
  tryExtractChoiceQuestionsFromElicitationSchema,
  type ExtractedElicitationChoiceQuestions,
};

export function normalizeAcpPendingElicitation(
  raw: unknown,
  sessionId: string,
): PendingQuestion | null {
  if (!isRec(raw)) return null;
  const requestId = str(raw.requestId) ?? str(raw.elicitationId) ?? str(raw.id);
  if (!requestId) return null;
  let questions = normalizeQuestionItems(raw.questions, requestId);
  let topOptions = normalizeQuestionOptions(raw.options ?? raw.choices);
  const schema = normalizeAcpElicitationFormSchema(raw.schema);
  const message = typeof raw.message === "string" ? raw.message : undefined;
  let mode =
    parseMetisQuestionMode(raw.mode) ??
    (str(raw.url)
      ? "url"
      : schema
        ? "form"
        : topOptions.length > 0 || questions.length > 0
          ? "choice"
          : "form");
  let acpFieldMap: PendingQuestion["acpFieldMap"];
  if (
    mode === "form" &&
    schema &&
    questions.length === 0 &&
    topOptions.length === 0
  ) {
    const extracted = tryExtractChoiceQuestionsFromElicitationSchema(
      schema,
      message ?? str(raw.prompt) ?? str(raw.title),
    );
    if (extracted) {
      questions = extracted.questions;
      acpFieldMap = extracted.acpFieldMap;
      mode = "choice";
    }
  }
  const firstQuestion = questions[0];
  const options =
    topOptions.length > 0 ? topOptions : (firstQuestion?.options ?? []);
  const title = str(raw.title);
  const header = str(raw.header) ?? firstQuestion?.header;
  const detail = str(raw.detail) ?? firstQuestion?.detail;
  const multiSelect = Boolean(
    raw.multiSelect ?? raw.multi_select ?? firstQuestion?.multiSelect,
  );
  const prompt =
    (typeof raw.prompt === "string" && raw.prompt) ||
    firstQuestion?.question ||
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
  const awaitingExternal =
    typeof raw.awaitingExternal === "boolean"
      ? raw.awaitingExternal
      : mode === "url"
        ? true
        : undefined;
  const source =
    raw.source === "dsh" || raw.source === "acp" ? raw.source : "acp";
  return {
    id: requestId,
    sessionId,
    prompt,
    options,
    ...(questions.length > 0 ? { questions } : {}),
    ...(header ? { header } : {}),
    ...(detail ? { detail } : {}),
    ...(multiSelect ? { multiSelect: true } : {}),
    mode,
    ...(title ? { title } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(schema ? { schema } : {}),
    ...(acpFieldMap && acpFieldMap.length > 0 ? { acpFieldMap } : {}),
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

  const currentModelLower =
    typeof modelOpt.currentValue === "string"
      ? modelOpt.currentValue.trim().toLowerCase()
      : undefined;
  const models: ExternalEngineModelInfo[] = [];
  const seen = new Set<string>();
  for (const choice of modelOpt.options) {
    const id = choice.value.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const attachEfforts =
      currentModelLower !== undefined
        ? id.toLowerCase() === currentModelLower
        : modelOpt.options.length === 1;
    models.push({
      id,
      displayName: choice.name.trim() || id,
      ...(attachEfforts && efforts && efforts.length > 0 ? { efforts } : {}),
      ...(attachEfforts && defaultEffort ? { defaultEffort } : {}),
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

export function normalizeAcpSessionSummary(
  raw: unknown,
  host: HostNode,
): SessionItem | null {
  if (!isRec(raw)) return null;
  const id = str(raw.sessionId);
  const driverId =
    str(raw.driverId) ?? str(raw.engineId)?.replace(/^acp:/u, "").trim();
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
      ? mainHostWs?.project ||
        pathBaseName(mainRepoRoot) ||
        pathBaseName(cwd) ||
        cwd ||
        "workspace"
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
  const lastSeq = num(raw.lastSeq);
  const engineLabel =
    str(raw.driverName) ?? str(raw.engineDisplayName) ?? driverId;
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
  const hostState = mapAcpStateToHostState(
    rawState,
    pendingPerms.length > 0,
    archived,
    pendingElicitations.length > 0,
  );
  const status = mapAcpStateToSessionStatus(
    rawState,
    pendingPerms.length > 0,
    archived,
    pendingElicitations.length > 0,
  );
  const lastTurnError = str(raw.errorMessage) ?? str(raw.lastError);

  const parentSessionId = str(raw.parentSessionId);
  const origin: SessionItem["origin"] =
    raw.origin === "subagent"
      ? "subagent"
      : raw.origin === "sidecar" ||
          (!parentSessionId && isInternalMetisSidecarCwd(cwd))
        ? "sidecar"
        : undefined;
  const forkedFromSessionId = str(raw.forkedFromSessionId);
  const forkedAtSeq = num(raw.forkedAtSeq);
  const forkedAtCursorId = str(raw.forkedAtCursorId);
  const latestCursorId = str(raw.latestCursorId);
  const subagentMode =
    normalizeAcpSubagentMode(raw.subagentMode) ??
    (origin === "subagent" ? "one-shot" : undefined);
  const subagentSource = parseHostSessionSubagentSource(raw.subagentSource);
  const subagentLabel = str(raw.subagentLabel);
  const subagentName = str(raw.subagentName);
  const subagentCanCancel =
    typeof raw.subagentCanCancel === "boolean"
      ? raw.subagentCanCancel
      : undefined;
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
  const capabilities = isRec(raw.capabilities)
    ? ({ ...(raw.capabilities as unknown as HostRuntimeCapabilities) })
    : undefined;
  const configMeta = extractConfigModelAndEffort(
    normalizedConfigOptions ??
      (configOptions as readonly HostSessionConfigOption[]),
  );
  const modeOpt = findAcpModeConfigOption(configOptions);
  const permissionPreset =
    normalizePermissionMode(raw.permissionMode) ??
    mapAcpModeValue(
      (modeOpt ? str(modeOpt.currentValue) : undefined) ?? str(raw.mode),
    );
  const model = configMeta.model ?? str(raw.model);
  const effort = configMeta.effort ?? str(raw.effort) ?? str(raw.thoughtLevel);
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
  applyRawLegacyTelemetry(telemetry, raw.lastTelemetry);
  applyRawLegacyUsage(telemetry, raw.usage);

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
    ...(forkedFromSessionId ? { forkedFromSessionId } : {}),
    ...(forkedAtSeq !== undefined ? { forkedAtSeq } : {}),
    ...(forkedAtCursorId ? { forkedAtCursorId } : {}),
    ...(latestCursorId ? { latestCursorId } : {}),
    ...(subagentMode ? { subagentMode } : {}),
    ...(subagentSource ? { subagentSource } : {}),
    ...(subagentLabel ? { subagentLabel } : {}),
    ...(subagentName ? { subagentName } : {}),
    ...(subagentCanCancel !== undefined ? { subagentCanCancel } : {}),
    ...(subagentTiming ? { subagentTiming } : {}),
    ...(subagentChildren ? { subagentChildren } : {}),
    status,
    hostState,
    ...(lastTurnError ? { lastTurnError } : {}),
    unread: false,
    pinned: false,
    archived,
    updatedLabel: formatRelativeTime(updatedAtMs ?? Date.now()),
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    ...(lastSeq !== undefined ? { lastSeq } : {}),
    ...(typeof raw.queuedCount === "number" &&
    Number.isFinite(raw.queuedCount) &&
    raw.queuedCount >= 0
      ? { queuedCount: Math.floor(raw.queuedCount) }
      : Array.isArray(raw.queuedMessages)
        ? { queuedCount: raw.queuedMessages.length }
        : {}),
    ...(typeof raw.queuePaused === "boolean"
      ? { queuePaused: raw.queuePaused }
      : {}),
    ...(raw.queuePausedReason === "host_restart" ||
    raw.queuePausedReason === "recovery_failed"
      ? { queuePausedReason: raw.queuePausedReason }
      : {}),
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
    ...(capabilities ? { capabilities } : {}),
    telemetry,
  };
}

export interface AcpPollerDeps {
  readonly api: ElectronDesktopApi;
  readonly state: DesktopSnapshot;
  readonly emit: () => void;
  readonly sessionHistoryCache?: SessionHistoryCacheAdapter;
  readonly cacheWriteDebounceMs?: number;
  readonly onSessionRunning?: (nodeId: string, sessionId: string) => void;
  readonly onSessionSettled?: (nodeId: string, sessionId: string) => void;
  readonly onGitRefresh?: (
    hostId: string,
    cwd: string,
    sessionId?: string,
  ) => void;
  readonly onCommandsChanged?: (nodeId: string, sessionId: string) => void;
  readonly onMessagesMutated?: (sessionId: string) => void;
  readonly onEventsApplied?: (nodeId: string, sessionId: string) => void;
  readonly onMissingSubagentChildren?: (
    nodeId: string,
    sessionId: string,
    missingChildIds: readonly string[],
  ) => void;
  readonly onMissingSessionSummary?: (
    nodeId: string,
    summary: HostSessionSummary,
  ) => boolean;
  readonly activePollIntervalMs?: number;
  readonly childWaitPollIntervalMs?: number;
  readonly longPollWaitMs?: number;
  readonly childWakeupGraceMs?: number;
  readonly idleWatchMinIntervalMs?: number;
  readonly idleWatchFollowupDelayMs?: number;
  readonly isDocumentHidden?: () => boolean;
  readonly errorBackoffScheduleMs?: readonly number[];
  readonly now?: () => number;
  /** Sessions currently being cancelled: suppress stale `running` snapshots until settled. */
  readonly abortingSessions?: ReadonlyMap<string, number>;
}

export interface AcpSessionPoller {
  startPolling(
    nodeId: string,
    sessionId: string,
    options?: { readonly deferMs?: number },
  ): void;
  stopPolling(sessionId: string): void;
  releaseFocus?(sessionId: string): void;
  onVisibilityChanged?(hidden: boolean): void;
  pollOnce(nodeId: string, sessionId: string): Promise<void>;
  seedFromCache?(sessionId: string, entry: SessionHistoryCacheEntry): void;
  resetSession?(sessionId: string): void;
  hydrateIfNeeded?(nodeId: string, sessionId: string): Promise<void>;
  isHydrated?(sessionId: string): boolean;
  isPolling?(sessionId: string): boolean;
  onHostStatusChanged?(nodeId: string, status: HostStatus): void;
  resolvePermissionOptionId(
    requestId: string,
    decision: "allow_once" | "allow_session" | "deny",
  ): string | undefined;
  clearPermissionOptions?(requestId: string): void;
  dispose(): void;
}

/**
 * Unified session event feed poller backed by `api.runtime.sessionEvents`
 * (`GET /api/metis/sessions/events`) and `applyMetisSessionEventsToDesktopState`.
 *
 * Uses Server Long-Polling (`waitMs` + `includeMeta: false` + `metaVersion`) on
 * active incremental polls, pauses cleanly while a host is offline/reconnecting,
 * applies exponential backoff on transient failures, and surfaces initial load
 * failures honestly via `historyStatusBySession` + `sessionErrorsBySession`.
 */
export function createAcpSessionPoller(deps: AcpPollerDeps): AcpSessionPoller {
  const {
    api,
    state,
    emit,
    sessionHistoryCache,
    onSessionRunning,
    onSessionSettled,
    onGitRefresh,
    onCommandsChanged,
    onMessagesMutated,
    onEventsApplied,
    onMissingSubagentChildren,
    onMissingSessionSummary,
  } = deps;
  const now = deps.now ?? (() => Date.now());
  const isSessionAborting = (sessionId: string): boolean => {
    const abortingUntil = deps.abortingSessions?.get(sessionId);
    return abortingUntil !== undefined && abortingUntil > now();
  };
  const cacheWriteDebounceMs = deps.cacheWriteDebounceMs ?? 1_000;
  const activePollMs =
    deps.activePollIntervalMs ?? DEFAULT_ACTIVE_POLL_INTERVAL_MS;
  const childWaitPollMs =
    deps.childWaitPollIntervalMs ?? DEFAULT_CHILD_WAIT_POLL_INTERVAL_MS;
  const longPollWaitMs = deps.longPollWaitMs ?? DEFAULT_LONG_POLL_WAIT_MS;
  const childWakeupGraceMs = Math.max(
    0,
    deps.childWakeupGraceMs ?? DEFAULT_CHILD_WAKEUP_GRACE_MS,
  );
  const idleWatchMinIntervalMs = Math.max(
    0,
    deps.idleWatchMinIntervalMs ?? DEFAULT_IDLE_WATCH_MIN_INTERVAL_MS,
  );
  const idleWatchFollowupDelayMs = Math.max(
    0,
    deps.idleWatchFollowupDelayMs ?? DEFAULT_IDLE_WATCH_FOLLOWUP_DELAY_MS,
  );
  const isDocumentHidden = (): boolean => {
    if (deps.isDocumentHidden) return deps.isDocumentHidden();
    return (
      typeof document !== "undefined" && document.visibilityState === "hidden"
    );
  };
  const errorBackoffScheduleMs =
    deps.errorBackoffScheduleMs && deps.errorBackoffScheduleMs.length > 0
      ? deps.errorBackoffScheduleMs
      : DEFAULT_ERROR_BACKOFF_SCHEDULE_MS;
  const lastSeqBySession = new Map<string, number>();
  const lastCommittedServerSeqBySession = new Map<string, number>();
  const metaVersionBySession = new Map<string, string>();
  const hydratedSessions = new Set<string>();
  const seededCacheBySession = new Map<string, SessionHistoryCacheEntry>();
  const cacheWriteTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pollingSessions = new Map<string, string>();
  const pausedSessions = new Map<string, string>();
  const hiddenPausedResidentSessions = new Map<string, string>();
  const hadActiveChildrenBySession = new Set<string>();
  const pendingChildWakeupBySession = new Set<string>();
  const childWakeupGraceUntilBySession = new Map<string, number>();
  const settledIdleResidentNotified = new Set<string>();
  const consecutiveErrorsBySession = new Map<string, number>();
  const inFlightPolls = new Map<string, Promise<void>>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const pollGeneration = new Map<string, number>();
  const permOptionsByRequest = new Map<
    string,
    ReadonlyArray<{ readonly optionId: string; readonly kind?: string }>
  >();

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
    const realExisting = existingForProvider.filter(
      (e) => e.id.trim().toLowerCase() !== "default",
    );
    const driverId = isAcpProvider(provider)
      ? acpDriverIdFromProvider(provider)
      : provider;
    const engineMeta = (state.externalEnginesByNode?.[nodeId] ?? []).find(
      (e) => e.id === driverId,
    );
    const providerName =
      engineMeta?.displayName ?? existingForProvider[0]?.providerName ?? driverId;

    const toCatalogEntry = (m: ExternalEngineModelInfo): ModelCatalogEntry => {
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
    };

    if (realExisting.length === 0) {
      const nextEntries = derived.map(toCatalogEntry);
      state.modelCatalogByNode[nodeId] = [
        ...existingCatalog.filter((e) => e.provider !== provider),
        ...nextEntries,
      ];
      return true;
    }

    const derivedById = new Map(derived.map((m) => [m.id.toLowerCase(), m]));
    const existingIds = new Set(realExisting.map((e) => e.id.toLowerCase()));
    let changed = realExisting.length !== existingForProvider.length;

    const mergedProviderEntries: ModelCatalogEntry[] = realExisting.map(
      (entry) => {
        if (entry.reasoning.kind !== "none") {
          return entry;
        }
        const incoming = derivedById.get(entry.id.toLowerCase());
        const incomingEfforts = incoming?.efforts ?? [];
        if (incomingEfforts.length > 1) {
          changed = true;
          return {
            ...entry,
            reasoning: {
              kind: "levels",
              levels: incomingEfforts.map((e) => ({
                id: e.id,
                label: e.label,
              })),
              ...(incoming?.defaultEffort
                ? { defaultLevel: incoming.defaultEffort }
                : {}),
            },
          };
        }
        return entry;
      },
    );

    for (const incoming of derived) {
      const key = incoming.id.toLowerCase();
      if (!key || key === "default" || existingIds.has(key)) continue;
      existingIds.add(key);
      mergedProviderEntries.push(toCatalogEntry(incoming));
      changed = true;
    }

    if (!changed) return false;
    state.modelCatalogByNode[nodeId] = [
      ...existingCatalog.filter((e) => e.provider !== provider),
      ...mergedProviderEntries,
    ];
    return true;
  };

  const clearCacheWriteTimer = (sessionId: string): void => {
    const existing = cacheWriteTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      cacheWriteTimers.delete(sessionId);
    }
  };

  const cacheProtocolForSession = (sessionId: string): "acp" | "dsh" => {
    const sess = state.sessions.find((s) => s.id === sessionId);
    return isAcpSessionId(sessionId) ||
      sessionId.startsWith("acp:") ||
      isAcpProvider(sess?.provider)
      ? "acp"
      : "dsh";
  };

  const persistSessionCacheNow = (
    nodeId: string,
    sessionId: string,
    lastSeq: number,
  ): void => {
    clearCacheWriteTimer(sessionId);
    if (!sessionHistoryCache || sessionHistoryCache.isNoop) return;
    const msgs = state.messagesBySession[sessionId];
    if (!msgs) return;
    const committedMsgs = extractCommittedMessagesForCache(msgs);
    const wasStripped = committedMsgs.length < msgs.length;
    if (!wasStripped) {
      lastCommittedServerSeqBySession.set(sessionId, lastSeq);
    }
    const committedLastSeq = lastCommittedServerSeqBySession.get(sessionId);
    if (wasStripped && committedLastSeq === undefined) {
      // Nothing committed on server yet (e.g. Turn 1 still streaming): skip
      // mid-turn cache write rather than recording a local message ordinal as server seq.
      return;
    }
    const sess = state.sessions.find((s) => s.id === sessionId);
    const protocol = cacheProtocolForSession(sessionId);
    const entry = buildSessionHistoryCacheEntry({
      hostId: nodeId,
      sessionId,
      protocol,
      messages: msgs,
      ...(protocol === "acp"
        ? {
            lastSeq,
            ...(committedLastSeq !== undefined ? { committedLastSeq } : {}),
          }
        : {
            asOfSeq: lastSeq,
          }),
      updatedAtMs: sess?.updatedAtMs,
      now,
    });
    void sessionHistoryCache.set(entry);
  };

  const scheduleDebouncedCacheWrite = (
    nodeId: string,
    sessionId: string,
    lastSeq: number,
  ): void => {
    if (!sessionHistoryCache || sessionHistoryCache.isNoop) return;
    clearCacheWriteTimer(sessionId);
    const timer = setTimeout(() => {
      cacheWriteTimers.delete(sessionId);
      persistSessionCacheNow(nodeId, sessionId, lastSeq);
    }, Math.max(0, cacheWriteDebounceMs));
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      (timer as { unref?: () => void }).unref?.();
    }
    cacheWriteTimers.set(sessionId, timer);
  };

  const seedFromCache = (
    sessionId: string,
    entry: SessionHistoryCacheEntry,
  ): void => {
    seededCacheBySession.set(sessionId, entry);
    const cachedSeq = entry.watermark.lastSeq;
    if (
      typeof cachedSeq === "number" &&
      Number.isFinite(cachedSeq) &&
      cachedSeq > 0
    ) {
      const prev = lastSeqBySession.get(sessionId) ?? 0;
      if (cachedSeq > prev) {
        lastSeqBySession.set(sessionId, cachedSeq);
      }
      const prevCommitted = lastCommittedServerSeqBySession.get(sessionId) ?? 0;
      if (cachedSeq > prevCommitted) {
        lastCommittedServerSeqBySession.set(sessionId, cachedSeq);
      }
      hydratedSessions.add(sessionId);
      seedAppliedSessionEventSeq(state, sessionId, cachedSeq);
    }
  };

  const isHostUnavailableForPolling = (nodeId: string): boolean => {
    const host = state.hosts.find((h) => h.id === nodeId);
    return Boolean(
      host &&
        (host.status === "offline" ||
          host.status === "reconnecting" ||
          host.status === "connecting" ||
          host.status === "starting"),
    );
  };

  const hasActiveSubagentChildren = (parentId: string): boolean => {
    if (
      state.sessions.some(
        (child) =>
          child.parentSessionId === parentId &&
          !child.archived &&
          (child.status === "running" ||
            child.status === "approval" ||
            child.status === "question"),
      )
    ) {
      return true;
    }
    const currentSess = state.sessions.find((s) => s.id === parentId);
    if (!currentSess?.subagentChildren?.length) return false;
    for (const child of currentSess.subagentChildren) {
      const childSession = state.sessions.find((s) => s.id === child.id);
      if (
        childSession &&
        !childSession.archived &&
        (childSession.status === "running" ||
          childSession.status === "approval" ||
          childSession.status === "question")
      ) {
        return true;
      }
      const childRec = child as {
        readonly state?: unknown;
        readonly status?: unknown;
      };
      const rawState =
        typeof childRec.state === "string"
          ? childRec.state.trim().toLowerCase()
          : typeof childRec.status === "string"
            ? childRec.status.trim().toLowerCase()
            : undefined;
      if (rawState && ACTIVE_SUBAGENT_CHILD_STATES.has(rawState)) {
        return true;
      }
    }
    return false;
  };

  const isInChildWakeupGrace = (sessionId: string): boolean => {
    const until = childWakeupGraceUntilBySession.get(sessionId);
    if (until === undefined) return false;
    if (now() >= until) {
      childWakeupGraceUntilBySession.delete(sessionId);
      return false;
    }
    return true;
  };

  const isSelfActiveNow = (sessionId: string): boolean => {
    const sess = state.sessions.find((s) => s.id === sessionId);
    if (!sess || sess.archived) return false;
    const hasQueued =
      (state.queuedMessagesBySession?.[sessionId]?.length ?? 0) > 0;
    return (
      hasQueued ||
      sess.status === "running" ||
      sess.status === "approval" ||
      sess.status === "question"
    );
  };

  const isFocusedResident = (sessionId: string): boolean => {
    const sess = state.sessions.find((s) => s.id === sessionId);
    return (
      !sess?.archived &&
      state.activeSessionId === sessionId &&
      !isDocumentHidden()
    );
  };

  const clearTimer = (sessionId: string): void => {
    const existing = timers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      timers.delete(sessionId);
    }
  };

  const scheduleNextPoll = (
    nodeId: string,
    sessionId: string,
    delayMs: number,
    expectedGen: number,
  ): void => {
    clearTimer(sessionId);
    if ((pollGeneration.get(sessionId) ?? 0) !== expectedGen) return;
    if (
      !pollingSessions.has(sessionId) ||
      pausedSessions.has(sessionId) ||
      hiddenPausedResidentSessions.has(sessionId)
    ) {
      return;
    }
    const timer = setTimeout(() => {
      timers.delete(sessionId);
      if ((pollGeneration.get(sessionId) ?? 0) !== expectedGen) return;
      if (
        !pollingSessions.has(sessionId) ||
        pausedSessions.has(sessionId) ||
        hiddenPausedResidentSessions.has(sessionId)
      ) {
        return;
      }
      void pollOnceWithMode(nodeId, sessionId, true);
    }, Math.max(0, delayMs));
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      (timer as { unref?: () => void }).unref?.();
    }
    timers.set(sessionId, timer);
  };

  const pauseSession = (nodeId: string, sessionId: string): void => {
    clearTimer(sessionId);
    pausedSessions.set(sessionId, nodeId);
  };

  const pauseHiddenResidentSession = (nodeId: string, sessionId: string): void => {
    clearTimer(sessionId);
    hiddenPausedResidentSessions.set(sessionId, nodeId);
  };

  const pollOnceInternal = async (
    nodeId: string,
    sessionId: string,
    forceFullReplay = false,
    fromActiveLoop = false,
  ): Promise<void> => {
    if (!api.runtime?.sessionEvents) return;
    const isActiveLoop = fromActiveLoop || pollingSessions.has(sessionId);
    if (isActiveLoop && isHostUnavailableForPolling(nodeId)) {
      pauseSession(nodeId, sessionId);
      return;
    }

    const gen = pollGeneration.get(sessionId) ?? 0;
    const pollStartedAtMs = now();
    const sinceSeq = forceFullReplay ? 0 : (lastSeqBySession.get(sessionId) ?? 0);
    const hasSessionSummary = state.sessions.some((s) => s.id === sessionId);
    const isIncremental =
      !forceFullReplay && hydratedSessions.has(sessionId) && hasSessionSummary;
    const waitMs = isActiveLoop && isIncremental ? longPollWaitMs : 0;
    const lastMetaVersion = isIncremental
      ? metaVersionBySession.get(sessionId)
      : undefined;

    const res = await safeInvoke(() =>
      api.runtime?.sessionEvents({
        nodeId,
        sessionId,
        sinceSeq,
        waitMs,
        ...(isIncremental
          ? {
              includeMeta: false,
              ...(lastMetaVersion ? { metaVersion: lastMetaVersion } : {}),
            }
          : {}),
      }),
    );
    if ((pollGeneration.get(sessionId) ?? 0) !== gen) return;

    if (!res?.ok || !res.data) {
      const nextErrors = (consecutiveErrorsBySession.get(sessionId) ?? 0) + 1;
      consecutiveErrorsBySession.set(sessionId, nextErrors);

      const hasCachedMessages = Boolean(
        state.messagesBySession[sessionId] &&
          state.messagesBySession[sessionId]!.length > 0,
      );
      const isMissingSession = !state.sessions.some((s) => s.id === sessionId);
      if (
        (!hydratedSessions.has(sessionId) && !hasCachedMessages) ||
        isMissingSession
      ) {
        if (!state.historyStatusBySession) state.historyStatusBySession = {};
        state.historyStatusBySession[sessionId] = "error";
        const errRaw = res?.error?.trim() || res?.code?.trim();
        recordScopedErrorOnState(state, {
          scope: "session",
          hostId: nodeId,
          sessionId,
          code: res?.code,
          rawError: res?.error ?? res?.code,
          message: errRaw ? formatUserError(errRaw) : "加载会话历史失败",
        });
        emit();
      }

      if (pollingSessions.has(sessionId)) {
        if (
          isPermanentSessionError(res) ||
          (isMissingSession && state.activeSessionId !== sessionId)
        ) {
          stopPolling(sessionId);
        } else if (isHostUnavailableForPolling(nodeId)) {
          pauseSession(nodeId, sessionId);
        } else {
          const backoffIdx = Math.min(
            nextErrors - 1,
            errorBackoffScheduleMs.length - 1,
          );
          const backoffMs = errorBackoffScheduleMs[backoffIdx] ?? 15_000;
          scheduleNextPoll(nodeId, sessionId, backoffMs, gen);
        }
      }
      return;
    }

    consecutiveErrorsBySession.delete(sessionId);

    const response = res.data;
    const serverLastSeq =
      typeof response.lastSeq === "number" && Number.isFinite(response.lastSeq)
        ? response.lastSeq
        : typeof response.session?.lastSeq === "number" &&
            Number.isFinite(response.session.lastSeq)
          ? response.session.lastSeq
          : undefined;
    const serverTruncated = response.truncated === true;
    const serverResetRequired =
      (response as { readonly resetRequired?: unknown }).resetRequired === true;
    const cursorRegressed =
      !forceFullReplay &&
      sinceSeq > 0 &&
      serverLastSeq !== undefined &&
      serverLastSeq < sinceSeq;
    const cachedEntry =
      seededCacheBySession.get(sessionId) ??
      sessionHistoryCache?.getSync(nodeId, sessionId) ??
      null;
    const cacheInvalidated = Boolean(
      cachedEntry &&
        shouldInvalidateCachedHistory({
          protocol: "acp",
          cached: cachedEntry,
          truncated: serverTruncated,
          resetRequired: serverResetRequired,
          serverLastSeq,
        }),
    );

    if (cacheInvalidated) {
      seededCacheBySession.delete(sessionId);
      clearCacheWriteTimer(sessionId);
      void sessionHistoryCache?.delete(nodeId, sessionId);
    }

    // If the server's lastSeq regressed or resetRequired without signaling
    // truncation, immediately perform one clean full replay from seq 0 so
    // history stays authoritative and fails closed.
    if (
      !forceFullReplay &&
      (cursorRegressed || serverResetRequired) &&
      !serverTruncated
    ) {
      lastSeqBySession.set(sessionId, 0);
      lastCommittedServerSeqBySession.delete(sessionId);
      metaVersionBySession.delete(sessionId);
      hydratedSessions.delete(sessionId);
      if (cacheInvalidated) {
        state.messagesBySession[sessionId] = [];
      }
      resetAppliedSessionEventState(state, sessionId);
      await pollOnceInternal(nodeId, sessionId, true, fromActiveLoop);
      return;
    }

    if (serverTruncated || forceFullReplay) {
      metaVersionBySession.delete(sessionId);
      if (cacheInvalidated && response.events.length === 0) {
        state.messagesBySession[sessionId] = [];
        resetAppliedSessionEventState(state, sessionId);
      }
    }
    if (
      typeof response.metaVersion === "string" &&
      response.metaVersion.trim().length > 0
    ) {
      metaVersionBySession.set(sessionId, response.metaVersion.trim());
    }

    const existingList = state.messagesBySession[sessionId];
    const hasOnlyOptimisticBeforeInitialHydrate =
      sinceSeq === 0 &&
      !hydratedSessions.has(sessionId) &&
      Boolean(
        existingList &&
          existingList.length > 0 &&
          existingList.every((m) => m.role === "user" && m.id.startsWith("u-")),
      );
    const forceCleanRebuild =
      forceFullReplay || hasOnlyOptimisticBeforeInitialHydrate;
    const aborting = isSessionAborting(sessionId);

    let hydratedMissingSummary = false;
    if (
      !state.sessions.some((s) => s.id === sessionId) &&
      response.session &&
      response.session.sessionId === sessionId &&
      onMissingSessionSummary
    ) {
      hydratedMissingSummary = onMissingSessionSummary(nodeId, response.session);
    }

    const clearedError = clearSessionErrorsOnState(state, sessionId);
    const applied = applyMetisSessionEventsToDesktopState(
      state,
      nodeId,
      response,
      {
        now,
        onGitRefresh,
        onCommandsChanged,
        forceCleanRebuild,
        suppressRunningState: aborting,
        onPermissionOptions: (requestId, options) => {
          permOptionsByRequest.set(
            requestId,
            options.map((o) => ({
              optionId: o.optionId,
              ...(o.kind ? { kind: o.kind } : {}),
            })),
          );
        },
        onPermissionCleared: (requestId) => {
          permOptionsByRequest.delete(requestId);
        },
        ...(onMissingSubagentChildren ? { onMissingSubagentChildren } : {}),
      },
    );
    if (applied.appliedEvents > 0 || cacheInvalidated || forceCleanRebuild) {
      onMessagesMutated?.(sessionId);
    }

    const maxEventSeq = response.events.reduce(
      (max, ev) => (ev.seq > max ? ev.seq : max),
      0,
    );
    const nextSeq = serverTruncated
      ? Math.max(applied.lastSeq, maxEventSeq)
      : Math.max(
          lastSeqBySession.get(sessionId) ?? 0,
          applied.lastSeq,
          maxEventSeq,
        );
    lastSeqBySession.set(sessionId, nextSeq);
    hydratedSessions.add(sessionId);
    seededCacheBySession.delete(sessionId);
    const currentMsgs = state.messagesBySession[sessionId];
    if (
      currentMsgs &&
      extractCommittedMessagesForCache(currentMsgs).length ===
        currentMsgs.length
    ) {
      lastCommittedServerSeqBySession.set(sessionId, nextSeq);
    }

    if (!state.historyStatusBySession) state.historyStatusBySession = {};
    const historyStatusChanged =
      state.historyStatusBySession[sessionId] !== "ready";
    state.historyStatusBySession[sessionId] = "ready";

    const currentSess = state.sessions.find((s) => s.id === sessionId);
    const backfilledModels = Boolean(
      currentSess?.configOptions?.length &&
        currentSess.provider &&
        backfillNodeModelsFromConfigOptions(
          nodeId,
          currentSess.provider,
          currentSess.configOptions,
        ),
    );

    const isArchivedNow = Boolean(
      currentSess?.archived || response.session?.archived === true,
    );
    const effectiveState = response.state ?? response.session?.state;
    const activeChildren =
      !isArchivedNow && hasActiveSubagentChildren(sessionId);
    const hasQueuedItems =
      !isArchivedNow &&
      ((state.queuedMessagesBySession?.[sessionId]?.length ?? 0) > 0 ||
        (response.queuedMessages?.length ?? 0) > 0 ||
        (response.queuedCount ?? response.session?.queuedCount ?? 0) > 0);
    const selfActive =
      !isArchivedNow &&
      (hasQueuedItems ||
        (aborting && effectiveState === "running") ||
        (currentSess
          ? currentSess.status === "running" ||
            currentSess.status === "approval" ||
            currentSess.status === "question"
          : effectiveState === "running" ||
            effectiveState === "approval" ||
            effectiveState === "question"));

    const needsPaginationDrain =
      response.hasMore === true &&
      response.events.length > 0 &&
      nextSeq > sinceSeq;

    let sawActiveSubagentEvent = false;
    let sawLiveTerminalSubagent = false;
    let sawNewTurnStartAfterTerminalSubagent = false;
    let sawWakeupTurnCompleteAfterTerminalSubagent = false;
    let sawParentTurnActivity = false;
    for (const ev of response.events) {
      if (
        ev.kind === "user_message" ||
        (ev.kind === "state_change" &&
          (ev.state === "running" ||
            ev.state === "approval" ||
            ev.state === "question"))
      ) {
        sawParentTurnActivity = true;
        if (sawLiveTerminalSubagent) {
          sawNewTurnStartAfterTerminalSubagent = true;
        }
      } else if (
        ev.kind === "turn_complete" ||
        ev.kind === "assistant_delta" ||
        ev.kind === "assistant_message"
      ) {
        sawParentTurnActivity = true;
        if (ev.kind === "turn_complete" && sawNewTurnStartAfterTerminalSubagent) {
          sawWakeupTurnCompleteAfterTerminalSubagent = true;
        }
      }
      if (ev.kind !== "subagent") continue;
      const evState =
        typeof ev.state === "string" ? ev.state.trim().toLowerCase() : "";
      if (ACTIVE_SUBAGENT_CHILD_STATES.has(evState)) {
        sawActiveSubagentEvent = true;
      } else if (sinceSeq > 0 && TERMINAL_SUBAGENT_CHILD_STATES.has(evState)) {
        sawLiveTerminalSubagent = true;
        sawNewTurnStartAfterTerminalSubagent = false;
        sawWakeupTurnCompleteAfterTerminalSubagent = false;
      }
    }
    const sawUnconsumedTerminalSubagent =
      sawLiveTerminalSubagent && !sawWakeupTurnCompleteAfterTerminalSubagent;
    const activeChildrenDropped =
      sinceSeq > 0 && hadActiveChildrenBySession.has(sessionId) && !activeChildren;

    if (isArchivedNow) {
      hadActiveChildrenBySession.delete(sessionId);
      pendingChildWakeupBySession.delete(sessionId);
      childWakeupGraceUntilBySession.delete(sessionId);
      settledIdleResidentNotified.delete(sessionId);
    } else if (selfActive) {
      childWakeupGraceUntilBySession.delete(sessionId);
      settledIdleResidentNotified.delete(sessionId);
      if (activeChildren || sawActiveSubagentEvent) {
        hadActiveChildrenBySession.add(sessionId);
      }
      if (sawUnconsumedTerminalSubagent || activeChildrenDropped) {
        // A child settled while the parent's current turn is still running;
        // server queues a busy-retry wakeup (~2s) until this turn finishes.
        if (!activeChildren) {
          hadActiveChildrenBySession.delete(sessionId);
        }
        if (childWakeupGraceMs > 0) {
          pendingChildWakeupBySession.add(sessionId);
        }
      } else if (sawNewTurnStartAfterTerminalSubagent) {
        pendingChildWakeupBySession.delete(sessionId);
      }
    } else if (activeChildren) {
      hadActiveChildrenBySession.add(sessionId);
      pendingChildWakeupBySession.delete(sessionId);
      childWakeupGraceUntilBySession.delete(sessionId);
      settledIdleResidentNotified.delete(sessionId);
    } else {
      const hadPendingWakeup = pendingChildWakeupBySession.delete(sessionId);
      const shouldArmGrace =
        childWakeupGraceMs > 0 &&
        (sawUnconsumedTerminalSubagent ||
          hadPendingWakeup ||
          (hadActiveChildrenBySession.has(sessionId) &&
            !sawParentTurnActivity));
      hadActiveChildrenBySession.delete(sessionId);
      if (shouldArmGrace) {
        childWakeupGraceUntilBySession.set(
          sessionId,
          now() + childWakeupGraceMs,
        );
      } else if (sawParentTurnActivity) {
        // The expected parent wakeup turn arrived and settled within the same batch.
        childWakeupGraceUntilBySession.delete(sessionId);
      }
    }

    const inChildWakeupGrace =
      !isArchivedNow && !selfActive && !activeChildren && isInChildWakeupGrace(sessionId);

    if (isArchivedNow) {
      if (needsPaginationDrain) {
        if (!isHostUnavailableForPolling(nodeId)) {
          scheduleNextPoll(nodeId, sessionId, 0, gen);
        }
      } else {
        if (pollingSessions.has(sessionId)) stopPolling(sessionId);
        const alreadyFreshInCache =
          applied.appliedEvents === 0 &&
          !cacheInvalidated &&
          cachedEntry !== null &&
          cachedEntry.watermark.lastSeq === nextSeq;
        if (!alreadyFreshInCache) {
          persistSessionCacheNow(nodeId, sessionId, nextSeq);
        }
      }
    } else if (selfActive) {
      onSessionRunning?.(nodeId, sessionId);
      if (applied.appliedEvents > 0 || cacheInvalidated) {
        scheduleDebouncedCacheWrite(nodeId, sessionId, nextSeq);
      }
      if (pollingSessions.has(sessionId)) {
        hiddenPausedResidentSessions.delete(sessionId);
        if (isHostUnavailableForPolling(nodeId)) {
          pauseSession(nodeId, sessionId);
        } else {
          scheduleNextPoll(
            nodeId,
            sessionId,
            response.hasMore ? 0 : activePollMs,
            gen,
          );
        }
      }
    } else if (activeChildren || inChildWakeupGrace) {
      if (applied.appliedEvents > 0 || cacheInvalidated) {
        persistSessionCacheNow(nodeId, sessionId, nextSeq);
      }
      hiddenPausedResidentSessions.delete(sessionId);
      if (!pollingSessions.has(sessionId)) {
        pollingSessions.set(sessionId, nodeId);
      }
      if (isHostUnavailableForPolling(nodeId)) {
        pauseSession(nodeId, sessionId);
      } else {
        const nextDelay = needsPaginationDrain
          ? 0
          : activeChildren
            ? childWaitPollMs
            : (() => {
                const pollElapsedMs = Math.max(0, now() - pollStartedAtMs);
                if (
                  applied.appliedEvents === 0 &&
                  pollElapsedMs < idleWatchMinIntervalMs
                ) {
                  const remainingMs = Math.max(
                    0,
                    (childWakeupGraceUntilBySession.get(sessionId) ?? now()) -
                      now(),
                  );
                  return Math.min(
                    childWaitPollMs,
                    Math.max(idleWatchFollowupDelayMs, remainingMs),
                  );
                }
                return idleWatchFollowupDelayMs;
              })();
        scheduleNextPoll(nodeId, sessionId, nextDelay, gen);
      }
    } else {
      if (needsPaginationDrain) {
        if (!isHostUnavailableForPolling(nodeId)) {
          scheduleNextPoll(nodeId, sessionId, 0, gen);
        }
      } else if (pollingSessions.has(sessionId) && isFocusedResident(sessionId)) {
        const alreadyFreshInCache =
          applied.appliedEvents === 0 &&
          !cacheInvalidated &&
          cachedEntry !== null &&
          cachedEntry.watermark.lastSeq === nextSeq;
        if (!settledIdleResidentNotified.has(sessionId)) {
          settledIdleResidentNotified.add(sessionId);
          if (!alreadyFreshInCache) {
            persistSessionCacheNow(nodeId, sessionId, nextSeq);
          }
          onSessionSettled?.(nodeId, sessionId);
        } else if (
          !alreadyFreshInCache &&
          (applied.appliedEvents > 0 || cacheInvalidated)
        ) {
          persistSessionCacheNow(nodeId, sessionId, nextSeq);
        }
        if (isHostUnavailableForPolling(nodeId)) {
          pauseSession(nodeId, sessionId);
        } else {
          const pollElapsedMs = Math.max(0, now() - pollStartedAtMs);
          const nextDelay =
            applied.appliedEvents === 0 &&
            pollElapsedMs < idleWatchMinIntervalMs
              ? idleWatchMinIntervalMs - pollElapsedMs
              : idleWatchFollowupDelayMs;
          scheduleNextPoll(nodeId, sessionId, nextDelay, gen);
        }
      } else if (
        pollingSessions.has(sessionId) &&
        state.activeSessionId === sessionId &&
        isDocumentHidden()
      ) {
        const alreadyFreshInCache =
          applied.appliedEvents === 0 &&
          !cacheInvalidated &&
          cachedEntry !== null &&
          cachedEntry.watermark.lastSeq === nextSeq;
        if (!settledIdleResidentNotified.has(sessionId)) {
          settledIdleResidentNotified.add(sessionId);
          if (!alreadyFreshInCache) {
            persistSessionCacheNow(nodeId, sessionId, nextSeq);
          }
          onSessionSettled?.(nodeId, sessionId);
        }
        pauseHiddenResidentSession(nodeId, sessionId);
      } else {
        if (pollingSessions.has(sessionId)) {
          stopPolling(sessionId);
        }
        const alreadyFreshInCache =
          applied.appliedEvents === 0 &&
          !cacheInvalidated &&
          cachedEntry !== null &&
          cachedEntry.watermark.lastSeq === nextSeq;
        if (!alreadyFreshInCache) {
          persistSessionCacheNow(nodeId, sessionId, nextSeq);
        }
        onSessionSettled?.(nodeId, sessionId);
      }
    }

    if (
      applied.changed ||
      hydratedMissingSummary ||
      historyStatusChanged ||
      clearedError ||
      cacheInvalidated ||
      backfilledModels
    ) {
      emit();
    }
    if (applied.changed || applied.appliedEvents > 0 || historyStatusChanged) {
      onEventsApplied?.(nodeId, sessionId);
    }
  };

  const pollOnceWithMode = async (
    nodeId: string,
    sessionId: string,
    fromActiveLoop: boolean,
  ): Promise<void> => {
    const existingFlight = inFlightPolls.get(sessionId);
    if (existingFlight) {
      await existingFlight;
      return;
    }
    const task = pollOnceInternal(
      nodeId,
      sessionId,
      false,
      fromActiveLoop,
    ).finally(() => {
      if (inFlightPolls.get(sessionId) === task) {
        inFlightPolls.delete(sessionId);
      }
    });
    inFlightPolls.set(sessionId, task);
    await task;
  };

  const pollOnce = async (nodeId: string, sessionId: string): Promise<void> =>
    pollOnceWithMode(nodeId, sessionId, false);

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
    pollingSessions.delete(sessionId);
    pausedSessions.delete(sessionId);
    hiddenPausedResidentSessions.delete(sessionId);
    consecutiveErrorsBySession.delete(sessionId);
    hadActiveChildrenBySession.delete(sessionId);
    pendingChildWakeupBySession.delete(sessionId);
    childWakeupGraceUntilBySession.delete(sessionId);
    settledIdleResidentNotified.delete(sessionId);
    clearTimer(sessionId);
  };

  const releaseFocus = (sessionId: string): void => {
    hiddenPausedResidentSessions.delete(sessionId);
    if (!pollingSessions.has(sessionId)) return;
    const sess = state.sessions.find((s) => s.id === sessionId);
    if (
      !sess ||
      sess.archived ||
      (!isSelfActiveNow(sessionId) &&
        !hasActiveSubagentChildren(sessionId) &&
        !pendingChildWakeupBySession.has(sessionId) &&
        !isInChildWakeupGrace(sessionId))
    ) {
      stopPolling(sessionId);
    }
  };

  const startPolling = (
    nodeId: string,
    sessionId: string,
    options?: { readonly deferMs?: number },
  ): void => {
    pollingSessions.set(sessionId, nodeId);
    if (isHostUnavailableForPolling(nodeId)) {
      hiddenPausedResidentSessions.delete(sessionId);
      pauseSession(nodeId, sessionId);
      return;
    }
    const pureIdleHidden =
      isDocumentHidden() &&
      !isSelfActiveNow(sessionId) &&
      !hasActiveSubagentChildren(sessionId) &&
      !pendingChildWakeupBySession.has(sessionId) &&
      !isInChildWakeupGrace(sessionId);
    if (pureIdleHidden) {
      pausedSessions.delete(sessionId);
      pauseHiddenResidentSession(nodeId, sessionId);
      return;
    }
    pausedSessions.delete(sessionId);
    hiddenPausedResidentSessions.delete(sessionId);
    clearTimer(sessionId);
    if (!inFlightPolls.has(sessionId)) {
      const deferMs = options?.deferMs;
      if (typeof deferMs === "number" && Number.isFinite(deferMs) && deferMs > 0) {
        const gen = pollGeneration.get(sessionId) ?? 0;
        scheduleNextPoll(nodeId, sessionId, deferMs, gen);
      } else {
        void pollOnceWithMode(nodeId, sessionId, true);
      }
    }
  };

  const onVisibilityChanged = (hidden: boolean): void => {
    if (hidden) {
      for (const [sid, pollNodeId] of pollingSessions.entries()) {
        if (pausedSessions.has(sid)) continue;
        if (
          isSelfActiveNow(sid) ||
          hasActiveSubagentChildren(sid) ||
          pendingChildWakeupBySession.has(sid) ||
          isInChildWakeupGrace(sid)
        ) {
          continue;
        }
        pollGeneration.set(sid, (pollGeneration.get(sid) ?? 0) + 1);
        inFlightPolls.delete(sid);
        pauseHiddenResidentSession(pollNodeId, sid);
      }
      return;
    }

    const toResume: Array<{ readonly sid: string; readonly nodeId: string }> = [];
    for (const [sid, pausedNodeId] of [...hiddenPausedResidentSessions.entries()]) {
      hiddenPausedResidentSessions.delete(sid);
      const sess = state.sessions.find((s) => s.id === sid);
      if (
        !sess ||
        sess.archived ||
        (state.activeSessionId !== sid &&
          !isSelfActiveNow(sid) &&
          !hasActiveSubagentChildren(sid) &&
          !pendingChildWakeupBySession.has(sid) &&
          !isInChildWakeupGrace(sid))
      ) {
        stopPolling(sid);
        continue;
      }
      toResume.push({ sid, nodeId: pausedNodeId });
    }
    for (const entry of toResume) {
      if (pollingSessions.has(entry.sid)) {
        startPolling(entry.nodeId, entry.sid);
      }
    }

    const activeId = state.activeSessionId;
    if (activeId && isAcpSessionId(activeId) && !isPolling(activeId)) {
      const activeSess = state.sessions.find((s) => s.id === activeId);
      if (
        activeSess &&
        !activeSess.archived &&
        activeSess.hostId &&
        !isHostUnavailableForPolling(activeSess.hostId)
      ) {
        startPolling(activeSess.hostId, activeId);
      }
    }
  };

  const onHostStatusChanged = (nodeId: string, status: HostStatus): void => {
    if (
      status === "offline" ||
      status === "reconnecting" ||
      status === "connecting" ||
      status === "starting"
    ) {
      for (const [sid, pollNodeId] of pollingSessions.entries()) {
        if (pollNodeId !== nodeId) continue;
        pollGeneration.set(sid, (pollGeneration.get(sid) ?? 0) + 1);
        inFlightPolls.delete(sid);
        pauseSession(nodeId, sid);
      }
      return;
    }
    if (status === "online") {
      const toResume: string[] = [];
      for (const [sid, pausedNodeId] of pausedSessions.entries()) {
        if (pausedNodeId === nodeId) {
          toResume.push(sid);
        }
      }
      for (const sid of toResume) {
        pausedSessions.delete(sid);
        consecutiveErrorsBySession.delete(sid);
        const sess = state.sessions.find((s) => s.id === sid);
        if (sess?.archived) {
          stopPolling(sid);
          continue;
        }
        if (pollingSessions.has(sid)) {
          startPolling(nodeId, sid);
        }
      }
    }
  };

  const isPolling = (sessionId: string): boolean =>
    pollingSessions.has(sessionId) &&
    !pausedSessions.has(sessionId) &&
    !hiddenPausedResidentSessions.has(sessionId);

  const resetSession = (sessionId: string): void => {
    stopPolling(sessionId);
    clearCacheWriteTimer(sessionId);
    lastSeqBySession.delete(sessionId);
    lastCommittedServerSeqBySession.delete(sessionId);
    metaVersionBySession.delete(sessionId);
    hydratedSessions.delete(sessionId);
    seededCacheBySession.delete(sessionId);
    resetAppliedSessionEventState(state, sessionId);
  };

  const resolvePermissionOptionId = (
    requestId: string,
    decision: "allow_once" | "allow_session" | "deny",
  ): string | undefined => {
    const opts = permOptionsByRequest.get(requestId);
    if (!opts || opts.length === 0) return undefined;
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
      opts[0]?.optionId
    );
  };

  const clearPermissionOptions = (requestId: string): void => {
    permOptionsByRequest.delete(requestId);
  };

  return {
    startPolling,
    stopPolling,
    releaseFocus,
    onVisibilityChanged,
    pollOnce,
    seedFromCache,
    resetSession,
    hydrateIfNeeded,
    isHydrated,
    isPolling,
    onHostStatusChanged,
    resolvePermissionOptionId,
    clearPermissionOptions,
    dispose() {
      for (const sid of pollingSessions.keys()) {
        pollGeneration.set(sid, (pollGeneration.get(sid) ?? 0) + 1);
      }
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      for (const t of cacheWriteTimers.values()) clearTimeout(t);
      cacheWriteTimers.clear();
      seededCacheBySession.clear();
      pollingSessions.clear();
      pausedSessions.clear();
      hiddenPausedResidentSessions.clear();
      hadActiveChildrenBySession.clear();
      pendingChildWakeupBySession.clear();
      childWakeupGraceUntilBySession.clear();
      settledIdleResidentNotified.clear();
      consecutiveErrorsBySession.clear();
      inFlightPolls.clear();
      hydratedSessions.clear();
      lastCommittedServerSeqBySession.clear();
      metaVersionBySession.clear();
      permOptionsByRequest.clear();
    },
  };
}
