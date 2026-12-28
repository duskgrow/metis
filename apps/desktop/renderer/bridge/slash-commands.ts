import {
  HOST_PERMISSION_MODES,
  parseHostPermissionMode,
  type HostPermissionMode,
  type ParsedSlashCommand,
  type SlashCommandDescriptor,
  type SlashCommandSource,
} from "@metis/protocol/runtime";
import { isRoleAllowedForSkill } from "@metis/protocol/skills";
import { serializePromptWithAttachments } from "./context-serialization";
import {
  classifySlashCommandCategory,
  parseSlashCommandInvocation,
} from "./tool-call-classifier";
import type {
  AuditReceipt,
  ComposerAttachment,
  MessageItem,
  PermissionMode,
  SessionItem,
} from "./types";

export { classifySlashCommandCategory, parseSlashCommandInvocation };

export const SLASH_COMMAND_ATTACHMENTS_UNSUPPORTED_ERROR =
  "当前斜杠命令不支持附带上下文附件，请先移除附件后再试";

export type PlatformCommandName =
  | "plan"
  | "permission"
  | "compact"
  | "status"
  | "model"
  | "artifact";

export const FALLBACK_METIS_PLATFORM_COMMANDS: readonly SlashCommandDescriptor[] =
  [
    {
      name: "plan",
      description: "切换只读计划模式，或携带提示词在计划模式下直接规划",
      source: "metis",
      aliases: ["计划"],
      inputHint: "[off | 提示词]",
      executionKind: "action",
    },
    {
      name: "permission",
      description: "查看或切换当前会话的权限模式",
      source: "metis",
      aliases: ["权限", "mode"],
      inputHint: "<plan | default | auto-edit | full-access>",
      executionKind: "action",
    },
    {
      name: "compact",
      description: "压缩当前会话上下文以释放窗口空间",
      source: "metis",
      aliases: ["压缩"],
      executionKind: "action",
    },
    {
      name: "status",
      description: "查看当前会话的引擎、状态、权限模式与模型配置",
      source: "metis",
      aliases: ["状态"],
      executionKind: "action",
    },
    {
      name: "model",
      description: "查看或切换当前会话的模型与推理强度",
      source: "metis",
      aliases: ["模型"],
      inputHint: "[provider/]model [effort]",
      executionKind: "action",
    },
    {
      name: "artifact",
      description: "查看当前会话的产物文档",
      source: "metis",
      aliases: ["文档", "产物", "artifacts"],
      inputHint: "[文档名]",
      executionKind: "action",
    },
  ];

const SHADOWED_PLATFORM_NAMES = new Set(
  FALLBACK_METIS_PLATFORM_COMMANDS.map((cmd) => cmd.name.toLowerCase()),
);

const PLATFORM_ALIAS_MAP: ReadonlyMap<string, PlatformCommandName> = (() => {
  const map = new Map<string, PlatformCommandName>();
  for (const cmd of FALLBACK_METIS_PLATFORM_COMMANDS) {
    const canonical = cmd.name as PlatformCommandName;
    map.set(canonical.toLowerCase(), canonical);
    for (const alias of cmd.aliases ?? []) {
      map.set(alias.toLowerCase(), canonical);
    }
  }
  return map;
})();

const KNOWN_REASONING_EFFORTS: ReadonlySet<string> = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "max",
  "xhigh",
  "on",
  "off",
]);

const PERMISSION_CHINESE_ALIASES: Readonly<Record<string, PermissionMode>> = {
  只读: "plan",
  默认: "default",
  自动编辑: "auto-edit",
  完全访问: "full-access",
};

export function resolvePlatformCommandName(
  nameOrAlias: string,
): PlatformCommandName | undefined {
  return PLATFORM_ALIAS_MAP.get(nameOrAlias.trim().toLowerCase());
}

export interface ParsedModelCommandArgs {
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
}

export interface ParseModelCommandArgsOptions {
  readonly isAcp?: boolean;
  readonly engineId?: string;
}

export function parseModelCommandArgs(
  args: string,
  options?: ParseModelCommandArgsOptions,
): ParsedModelCommandArgs | null {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;

  let provider: string | undefined;
  let model: string | undefined;
  let effort: string | undefined;

  if (
    tokens.length === 1 &&
    KNOWN_REASONING_EFFORTS.has(tokens[0]!.toLowerCase())
  ) {
    effort = tokens[0]!.toLowerCase();
  } else {
    const modelToken = tokens[0]!;
    if (options?.isAcp) {
      const enginePrefix = options.engineId ? `${options.engineId}/` : undefined;
      if (
        enginePrefix &&
        modelToken.startsWith(enginePrefix) &&
        modelToken.length > enginePrefix.length
      ) {
        model = modelToken.slice(enginePrefix.length);
      } else {
        model = modelToken;
      }
    } else {
      const slashIdx = modelToken.indexOf("/");
      if (slashIdx > 0 && slashIdx < modelToken.length - 1) {
        provider = modelToken.slice(0, slashIdx);
        model = modelToken.slice(slashIdx + 1);
      } else {
        model = modelToken;
      }
    }
    if (tokens.length >= 2) {
      effort = tokens[1]!.toLowerCase();
    }
  }

  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

export function formatSessionStatusSummary(
  session: Pick<
    SessionItem,
    | "isDraft"
    | "status"
    | "engineLabel"
    | "provider"
    | "model"
    | "effort"
    | "permissionPreset"
  >,
  fallbackProvider?: string,
): string {
  const provider = session.provider ?? fallbackProvider;
  const isAcp = Boolean(provider?.startsWith("acp:"));
  const engineLabel =
    session.engineLabel ??
    (isAcp ? provider!.slice("acp:".length) : "dsh");
  const protocol = isAcp ? "acp" : "dsh";
  const stateLabel = session.isDraft ? "草稿" : session.status;
  const permLabel = session.permissionPreset ?? "default";
  const modelLabel = session.model
    ? provider && !isAcp
      ? `${provider}/${session.model}`
      : session.model
    : "未设置";
  const effortSuffix = session.effort ? `（推理强度：${session.effort}）` : "";
  return [
    `引擎：${engineLabel}（${protocol}）`,
    `状态：${stateLabel}`,
    `权限模式：${permLabel}`,
    `模型：${modelLabel}${effortSuffix}`,
  ].join("\n");
}

export function formatSessionCurrentModel(
  session: Pick<SessionItem, "provider" | "model" | "effort">,
  fallbackProvider?: string,
): string {
  const provider = session.provider ?? fallbackProvider;
  const modelDisplay = session.model
    ? provider && !provider.startsWith("acp:")
      ? `${provider}/${session.model}`
      : session.model
    : "未设置";
  const effortDisplay = session.effort ? `，推理强度：${session.effort}` : "";
  return `当前模型：${modelDisplay}${effortDisplay}（用法：/model [provider/]model [effort]）`;
}

export function isPlanOffArg(args: string): boolean {
  const trimmed = args.trim();
  if (!trimmed) return false;
  return trimmed.toLowerCase() === "off" || trimmed === "退出";
}

export function parsePermissionModeArg(
  raw: string,
): HostPermissionMode | undefined {
  const canonical = parseHostPermissionMode(raw);
  if (canonical) return canonical;
  return PERMISSION_CHINESE_ALIASES[raw.trim()];
}

export function formatValidPermissionModes(): string {
  return HOST_PERMISSION_MODES.join(" | ");
}

export function effectiveDraftCwd(
  session: Pick<SessionItem, "isDraft" | "cwd" | "draftGit">,
): string {
  if (
    session.isDraft &&
    session.draftGit?.mode === "existing-worktree" &&
    session.draftGit.worktreePath?.trim()
  ) {
    return session.draftGit.worktreePath.trim();
  }
  return session.cwd?.trim() ?? "";
}

export function slashCommandCacheKeyForSession(
  session: Pick<
    SessionItem,
    "id" | "isDraft" | "hostId" | "provider" | "cwd" | "draftGit"
  >,
  fallbackProvider?: string,
): string {
  if (session.isDraft || session.id.startsWith("draft:")) {
    const provider = session.provider ?? fallbackProvider ?? "default";
    const cwd = effectiveDraftCwd(session);
    return `draft:${session.hostId}:${provider}:${cwd}`;
  }
  return session.id;
}

export function findSlashCommandDescriptor(
  commands: readonly SlashCommandDescriptor[] | undefined,
  nameOrAlias: string,
): SlashCommandDescriptor | undefined {
  if (!commands || commands.length === 0) return undefined;
  const target = nameOrAlias.trim().toLowerCase();
  if (!target) return undefined;
  return commands.find(
    (cmd) =>
      cmd.name.toLowerCase() === target ||
      Boolean(cmd.aliases?.some((alias) => alias.toLowerCase() === target)),
  );
}

export function prepareSlashCommandSubmission(
  parsed: ParsedSlashCommand,
  descriptor: SlashCommandDescriptor | undefined,
  attachments: readonly ComposerAttachment[] | undefined,
): { readonly ok: true; readonly line: string } | { readonly ok: false; readonly error: string } {
  if (!attachments || attachments.length === 0) {
    return { ok: true, line: parsed.line };
  }

  const platformName = resolvePlatformCommandName(parsed.name);
  if (platformName === "plan") {
    if (!parsed.args || isPlanOffArg(parsed.args)) {
      return { ok: false, error: SLASH_COMMAND_ATTACHMENTS_UNSUPPORTED_ERROR };
    }
    const serialized = serializePromptWithAttachments(parsed.args, attachments);
    return { ok: true, line: `/${parsed.rawName} ${serialized}` };
  }

  if (
    platformName === "permission" ||
    platformName === "compact" ||
    platformName === "status" ||
    platformName === "model" ||
    platformName === "artifact"
  ) {
    return { ok: false, error: SLASH_COMMAND_ATTACHMENTS_UNSUPPORTED_ERROR };
  }

  if (descriptor?.acceptsAttachments === true) {
    const serialized = serializePromptWithAttachments(parsed.args, attachments);
    return {
      ok: true,
      line: serialized ? `/${parsed.rawName} ${serialized}` : `/${parsed.rawName}`,
    };
  }

  return { ok: false, error: SLASH_COMMAND_ATTACHMENTS_UNSUPPORTED_ERROR };
}

function classifyAcpCommandSource(
  name: string,
  description: string,
  category?: string,
): SlashCommandSource {
  if (category && category.toLowerCase().includes("skill")) return "skill";
  if (name.toLowerCase().startsWith("skill:")) return "skill";
  if (/\bskill\b|技能/i.test(description)) return "skill";
  return "engine";
}

export function normalizeAcpAvailableCommands(
  rawCommands: unknown,
): SlashCommandDescriptor[] {
  if (!Array.isArray(rawCommands)) return [...FALLBACK_METIS_PLATFORM_COMMANDS];
  const seen = new Set<string>(SHADOWED_PLATFORM_NAMES);
  const native: SlashCommandDescriptor[] = [];
  for (const raw of rawCommands) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    const rawName = typeof rec.name === "string" ? rec.name.trim() : "";
    const name = rawName.replace(/^\/+/, "").trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const description =
      typeof rec.description === "string" ? rec.description.trim() : "";
    const inputObj =
      typeof rec.input === "object" && rec.input !== null && !Array.isArray(rec.input)
        ? (rec.input as Record<string, unknown>)
        : undefined;
    const inputHint =
      (typeof rec.inputHint === "string" && rec.inputHint.trim()
        ? rec.inputHint.trim()
        : undefined) ??
      (typeof inputObj?.hint === "string" && inputObj.hint.trim()
        ? inputObj.hint.trim()
        : undefined);
    const category =
      typeof rec.category === "string" && rec.category.trim()
        ? rec.category.trim()
        : undefined;
    native.push({
      name,
      description,
      source: classifyAcpCommandSource(name, description, category),
      ...(inputHint ? { inputHint } : {}),
      executionKind: "prompt",
    });
  }
  return [...FALLBACK_METIS_PLATFORM_COMMANDS, ...native];
}

export function slashCommandsSignature(
  commands: readonly SlashCommandDescriptor[] | undefined,
): string {
  if (!commands || commands.length === 0) return "";
  return commands
    .map(
      (cmd) =>
        `${cmd.name}|${cmd.source}|${cmd.description}|${cmd.inputHint ?? ""}|${(cmd.aliases ?? []).join(",")}|${cmd.acceptsAttachments ? "1" : "0"}|${cmd.executionKind}|${cmd.skillScope ?? ""}|${(cmd.allowedRoles ?? []).join(",")}`,
    )
    .join("\n");
}

export function formatSlashCommandSourceLabel(
  source: SlashCommandSource,
  skillScope?: SlashCommandDescriptor["skillScope"],
): string {
  if (source === "metis") return "平台";
  if (source === "skill") {
    if (skillScope === "workspace") return "工作区技能";
    if (skillScope === "builtin") return "内置技能";
    if (skillScope === "user") return "全局技能";
    return "技能";
  }
  return "引擎";
}

export interface ComposerActiveToken {
  readonly kind: "slash" | "file";
  readonly token: string;
  readonly query: string;
  readonly start: number;
}

export function detectComposerTriggerToken(
  textBeforeCursor: string,
): ComposerActiveToken | null {
  // Leading slash command only (optional leading whitespace).
  // Excludes `//` comments and paths containing a second `/` (e.g. `/usr/bin`).
  const slashMatch = /^\s*(\/[^\s]*)$/.exec(textBeforeCursor);
  if (slashMatch?.[1]) {
    const token = slashMatch[1];
    if (!token.startsWith("//") && !token.slice(1).includes("/")) {
      return {
        kind: "slash",
        token,
        query: token.slice(1),
        start: textBeforeCursor.length - token.length,
      };
    }
    return null;
  }

  // Workspace file reference `@...` at start of input or after whitespace.
  const fileMatch = /(?:^|\s)(@[\w./-]*)$/.exec(textBeforeCursor);
  if (fileMatch?.[1]) {
    const token = fileMatch[1];
    return {
      kind: "file",
      token,
      query: token.slice(1),
      start: textBeforeCursor.length - token.length,
    };
  }

  return null;
}

export function filterSlashCommands(
  commands: readonly SlashCommandDescriptor[],
  rawQuery: string,
  opts?: {
    readonly roleId?: string;
    readonly roleArchetype?: string;
  },
): SlashCommandDescriptor[] {
  const roleFiltered = opts?.roleId
    ? commands.filter((cmd) => {
        if (cmd.source !== "skill" || !cmd.allowedRoles || cmd.allowedRoles.length === 0) {
          return true;
        }
        return isRoleAllowedForSkill(
          opts.roleId!,
          opts.roleArchetype,
          cmd.allowedRoles,
        );
      })
    : commands;
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [...roleFiltered];
  return roleFiltered.filter((cmd) => {
    if (cmd.name.toLowerCase().includes(q)) return true;
    if (cmd.aliases?.some((alias) => alias.toLowerCase().includes(q))) {
      return true;
    }
    if (cmd.description.toLowerCase().includes(q)) return true;
    return false;
  });
}

export function isOptimisticCommandReceipt(
  msg: Pick<MessageItem, "id" | "receipt">,
): boolean {
  return msg.receipt?.kind === "command" && msg.id.startsWith("cmd-opt-");
}

function normalizedCommandReceiptName(msg: MessageItem): string | undefined {
  const raw =
    msg.receipt?.commandName ??
    (msg.receipt?.title?.startsWith("/")
      ? msg.receipt.title.slice(1)
      : undefined);
  const cleaned = raw?.trim().replace(/^\/+/, "").toLowerCase();
  return cleaned || undefined;
}

/**
 * Determine whether two command receipts (typically one local optimistic
 * `cmd-opt-*` receipt and one authoritative DSH `command/done` receipt)
 * represent the same command execution and should be deduplicated.
 */
export function commandReceiptsMatch(
  a: MessageItem,
  b: MessageItem,
): boolean {
  if (a.receipt?.kind !== "command" || b.receipt?.kind !== "command") {
    return false;
  }
  if (a.id === b.id) return true;
  if (
    a.receipt.commandId &&
    b.receipt.commandId &&
    a.receipt.commandId === b.receipt.commandId
  ) {
    return true;
  }
  const aOpt = isOptimisticCommandReceipt(a);
  const bOpt = isOptimisticCommandReceipt(b);
  if (aOpt === bOpt) return false;

  const opt = aOpt ? a : b;
  const auth = aOpt ? b : a;
  if (
    opt.receipt?.status &&
    auth.receipt?.status &&
    opt.receipt.status !== auth.receipt.status
  ) {
    return false;
  }
  if (
    opt.createdAt !== undefined &&
    auth.createdAt !== undefined &&
    Math.abs(auth.createdAt - opt.createdAt) > 15_000
  ) {
    return false;
  }

  const optName = normalizedCommandReceiptName(opt);
  const authName = normalizedCommandReceiptName(auth);
  if (optName && authName) {
    if (optName === authName) return true;
    // `/plan` on DSH internally runs `/permission plan` (or `/permission default`).
    if (optName === "plan" && authName === "permission") return true;
    return false;
  }

  const optDetail = opt.receipt?.detail?.trim();
  const authDetail = auth.receipt?.detail?.trim();
  if (optDetail && authDetail && optDetail === authDetail) return true;
  // Standalone `command/done` without `command/run` name right after an optimistic command.
  return !authName && Boolean(optName);
}

function normalizeCommandReceipt(receipt: AuditReceipt): AuditReceipt {
  if (receipt.kind !== "command") return receipt;
  const parsedLine = receipt.commandLine
    ? parseSlashCommandInvocation(receipt.commandLine, receipt.commandCategory)
    : undefined;
  const rawName =
    receipt.commandName ??
    parsedLine?.commandName ??
    (receipt.title?.startsWith("/") ? receipt.title.slice(1) : undefined);
  const cleanedName = rawName?.trim().replace(/^\/+/, "");
  const commandName = cleanedName ? cleanedName : undefined;
  const rawArgs = receipt.commandArgs ?? parsedLine?.commandArgs;
  const commandArgs = rawArgs?.trim() ? rawArgs.trim() : undefined;
  const commandCategory =
    receipt.commandCategory ??
    (commandName
      ? classifySlashCommandCategory(commandName)
      : parsedLine?.commandCategory ?? "query");
  return {
    ...receipt,
    ...(commandName ? { commandName } : {}),
    ...(commandArgs ? { commandArgs } : {}),
    commandCategory,
  };
}

/**
 * Insert or merge a command receipt message into a session message list while
 * deduplicating optimistic (`cmd-opt-*`) and authoritative (`cmd-*`) receipts.
 */
export function upsertCommandReceiptMessage(
  list: MessageItem[],
  incoming: MessageItem,
): boolean {
  if (incoming.receipt?.kind !== "command") {
    list.push(incoming);
    return true;
  }

  const normalizedIncoming: MessageItem = {
    ...incoming,
    receipt: normalizeCommandReceipt(incoming.receipt),
  };

  const exactIdx = list.findIndex(
    (m) =>
      m.id === normalizedIncoming.id ||
      (Boolean(normalizedIncoming.receipt?.commandId) &&
        m.receipt?.commandId === normalizedIncoming.receipt?.commandId),
  );
  if (exactIdx >= 0) {
    const existing = list[exactIdx]!;
    list[exactIdx] = {
      ...normalizedIncoming,
      renderKey: existing.renderKey ?? existing.id,
      receipt: normalizeCommandReceipt({
        ...normalizedIncoming.receipt!,
        ...(normalizedIncoming.receipt?.commandName
          ? {}
          : existing.receipt?.commandName
            ? { commandName: existing.receipt.commandName }
            : {}),
        ...(normalizedIncoming.receipt?.commandArgs
          ? {}
          : existing.receipt?.commandArgs
            ? { commandArgs: existing.receipt.commandArgs }
            : {}),
        ...(normalizedIncoming.receipt?.commandCategory
          ? { commandCategory: normalizedIncoming.receipt.commandCategory }
          : existing.receipt?.commandCategory
            ? { commandCategory: existing.receipt.commandCategory }
            : {}),
      }),
    };
    return true;
  }

  const incomingIsOpt = isOptimisticCommandReceipt(normalizedIncoming);
  const lookbackStart = Math.max(0, list.length - 6);
  for (let i = list.length - 1; i >= lookbackStart; i -= 1) {
    const existing = list[i];
    if (!existing || !commandReceiptsMatch(existing, normalizedIncoming)) continue;
    if (incomingIsOpt) {
      // Authoritative DSH command/done already arrived first; keep authoritative id
      // while preserving a clearer platform title/detail if `/plan` mapped to `/permission`.
      const optName = normalizedCommandReceiptName(normalizedIncoming);
      const authName = normalizedCommandReceiptName(existing);
      if (optName === "plan" && authName === "permission" && existing.receipt) {
        list[i] = {
          ...existing,
          content: normalizedIncoming.content || existing.content,
          receipt: normalizeCommandReceipt({
            ...existing.receipt,
            title: normalizedIncoming.receipt?.title ?? existing.receipt.title,
            commandName:
              normalizedIncoming.receipt?.commandName ??
              existing.receipt.commandName,
            commandArgs:
              normalizedIncoming.receipt?.commandArgs ??
              existing.receipt.commandArgs,
            commandCategory:
              normalizedIncoming.receipt?.commandCategory ??
              existing.receipt.commandCategory,
            detail: normalizedIncoming.receipt?.detail ?? existing.receipt.detail,
          }),
        };
        return true;
      }
      return false;
    }
    // Authoritative receipt arriving after local optimistic receipt: upgrade in place.
    const optName = normalizedCommandReceiptName(existing);
    const authName = normalizedCommandReceiptName(normalizedIncoming);
    const keepPlanTitle = optName === "plan" && authName === "permission";
    list[i] = {
      ...normalizedIncoming,
      renderKey: existing.renderKey ?? existing.id,
      content: keepPlanTitle ? existing.content : normalizedIncoming.content,
      receipt: normalizeCommandReceipt({
        ...normalizedIncoming.receipt!,
        ...(keepPlanTitle && existing.receipt
          ? {
              title: existing.receipt.title,
              commandName: existing.receipt.commandName,
              commandArgs: existing.receipt.commandArgs,
              commandCategory: existing.receipt.commandCategory,
              detail: existing.receipt.detail,
            }
          : {
              ...(normalizedIncoming.receipt?.commandName
                ? {}
                : existing.receipt?.commandName
                  ? { commandName: existing.receipt.commandName }
                  : {}),
              ...(normalizedIncoming.receipt?.commandArgs
                ? {}
                : existing.receipt?.commandArgs
                  ? { commandArgs: existing.receipt.commandArgs }
                  : {}),
            }),
        hostLabel:
          normalizedIncoming.receipt!.hostLabel ||
          existing.receipt?.hostLabel ||
          "",
        cwd: normalizedIncoming.receipt!.cwd ?? existing.receipt?.cwd,
      }),
    };
    return true;
  }

  list.push(normalizedIncoming);
  return true;
}
