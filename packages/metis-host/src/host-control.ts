/**
 * Metis Host control & restart-recovery service:
 * - Exposes owner-only `metis/hostActivity` and `metis/prepareRestart` RPCs.
 * - Atomically writes and consumes `<stateRoot>/host/restart-recovery.json`.
 * - Resumes captured top-level sessions on startup with a `form: "notice"`
 *   restart notice and restores deduplicated queued prompts.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import { Remote, RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";

import type { WorkService, WorkServiceConfig } from "./work.js";

export const RESTART_RECOVERY_VERSION = 1;
export const DEFAULT_RESTART_RECOVERY_TTL_MS = 10 * 60 * 1_000;
export const NOTICE_SUMMARY_MAX_CHARS = 120;
export const HOST_RESTART_NOTICE_KIND = "metis-host-restart";

declare module "@deepseek-ai/cordis" {
  interface Context {
    metisHostControl: HostControlService;
  }
}

declare module "@deepseek-ai/dsh-typert-protocol" {
  interface RemoteErrorDetailsMap {
    "metis/forbidden": Record<string, unknown>;
  }
}

// ---------------------------------------------------------------------------
// Minimal structural runtime contracts for Cordis / dsh services
// ---------------------------------------------------------------------------

export interface RuntimeContentBlock {
  readonly type: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

export interface RuntimeMessageSource {
  readonly kind: string;
  readonly form?: string;
  readonly summary?: string;
  readonly [key: string]: unknown;
}

export interface RuntimeUserMessage {
  readonly id: string;
  readonly role: "user";
  readonly content: readonly RuntimeContentBlock[];
  readonly source: RuntimeMessageSource;
}

interface RuntimeAgentInbox {
  readonly nextTurn: readonly RuntimeUserMessage[];
  readonly nextStep: readonly RuntimeUserMessage[];
  append(
    target: "next-turn" | "next-step",
    message: RuntimeUserMessage,
  ): void;
}

interface RuntimeSessionHeader {
  readonly id?: string;
  readonly cwd?: string;
  readonly origin?: string;
}

interface RuntimeSession {
  readonly id: string;
  readonly header?: RuntimeSessionHeader;
}

interface RuntimeAgent {
  readonly id: string;
  readonly status: "idle" | "running";
  readonly session?: RuntimeSession;
  readonly inbox: RuntimeAgentInbox;
  followup(message: RuntimeUserMessage): void;
}

interface RuntimeAgentsService {
  list(): readonly RuntimeAgent[];
}

interface RuntimeJobView {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly owner?: string;
  readonly status: string;
  readonly startedAt: number;
}

interface RuntimeJobsService {
  list(caller?: string): readonly RuntimeJobView[];
}

interface RuntimePendingRemoteEvent {
  readonly event: string;
  readonly agentId: string;
}

interface RuntimeTypertGateway {
  getPendingRemoteEvents?(): readonly RuntimePendingRemoteEvent[];
}

type RuntimeResolveAgentResult = { readonly agent: RuntimeAgent } | { readonly error: unknown };

interface RuntimeSessionController {
  resolveAgent(sessionId: string): Promise<RuntimeResolveAgentResult>;
}

type RuntimeHostContext = Context & {
  agents: RuntimeAgentsService;
  jobs: RuntimeJobsService;
  metisWork: WorkService;
  typertGateway: RuntimeTypertGateway;
};

// ---------------------------------------------------------------------------
// Public RPC & recovery snapshot schemas
// ---------------------------------------------------------------------------

export type HostPendingInputKind = "approval" | "question" | "other";

export interface HostPendingInputSummary {
  readonly sessionId: string;
  readonly kind: HostPendingInputKind;
  readonly event: string;
}

export interface HostRunningJobSummary {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly owner: string | null;
  readonly status: "running" | "stopping";
  readonly startedAt: number;
}

export interface HostRunningSessionSummary {
  readonly sessionId: string;
  readonly cwd: string | null;
  readonly status: "running";
  readonly queuedPromptCount: number;
  readonly pendingInputCount: number;
  readonly runningJobCount: number;
}

export interface ActiveVerificationSummary {
  readonly deliveryId: string;
  readonly itemId: string;
}

export interface HostActivityResponse {
  readonly runningSessions: readonly HostRunningSessionSummary[];
  readonly queuedPromptCount: number;
  readonly pendingInputs: readonly HostPendingInputSummary[];
  readonly runningJobs: readonly HostRunningJobSummary[];
  readonly verifyingDeliveries: readonly ActiveVerificationSummary[];
}

export interface PrepareRestartRequest {
  readonly oldBuildSha?: string;
  readonly targetBuildSha?: string;
  readonly reason?: string;
  readonly ttlMs?: number;
}

export interface PrepareRestartResponse {
  readonly path: string;
  readonly token: string;
  readonly sessionCount: number;
  readonly capturedAt: string;
}

export interface CapturedQueuedPrompt {
  readonly id: string;
  readonly target: "next-turn" | "next-step";
  readonly text: string;
  readonly sourceKind: string;
  readonly content: readonly RuntimeContentBlock[];
  readonly source: RuntimeMessageSource;
}

export interface RestartRecoverySession {
  readonly sessionId: string;
  readonly cwd: string | null;
  readonly wasRunning: boolean;
  readonly queuedPrompts: readonly CapturedQueuedPrompt[];
  readonly pendingInputs: readonly HostPendingInputSummary[];
  readonly runningJobs: readonly HostRunningJobSummary[];
}

export interface RestartRecoverySnapshot {
  readonly version: 1;
  readonly token: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly oldBuildSha: string | null;
  readonly targetBuildSha: string | null;
  readonly reason: string | null;
  readonly sessions: readonly RestartRecoverySession[];
}

export interface RestartRecoveryOutcome {
  readonly consumed: boolean;
  readonly recoveredSessionIds: readonly string[];
  readonly failedSessionIds: readonly string[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function restartRecoveryPath(stateRoot: string): string {
  return join(stateRoot, "host", "restart-recovery.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeOptionalString(
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new RemoteError(
      "gateway/bad-request",
      `${field} must be a string`,
      {},
    );
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeOptionalPositiveInt(
  value: unknown,
  field: string,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new RemoteError(
      "gateway/bad-request",
      `${field} must be a positive integer`,
      {},
    );
  }
  return value;
}

function isSubagentSession(agent: RuntimeAgent): boolean {
  return agent.session?.header?.origin === "subagent";
}

function classifyPendingEvent(event: string): HostPendingInputKind {
  if (event === "approval/request") return "approval";
  if (event === "user-questions/request") return "question";
  return "other";
}

function extractMessageText(content: readonly RuntimeContentBlock[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (
      block !== null
      && typeof block === "object"
      && block.type === "text"
      && typeof block.text === "string"
    ) {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

function cloneJsonSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function captureInboxPrompts(agent: RuntimeAgent): CapturedQueuedPrompt[] {
  const captured: CapturedQueuedPrompt[] = [];
  const seenIds = new Set<string>();

  const pushMessages = (
    target: "next-turn" | "next-step",
    messages: readonly RuntimeUserMessage[],
  ): void => {
    for (const msg of messages) {
      if (typeof msg.id !== "string" || msg.id.length === 0) continue;
      if (seenIds.has(msg.id)) continue;
      const sourceKind = typeof msg.source?.kind === "string" ? msg.source.kind : "user";
      if (sourceKind === HOST_RESTART_NOTICE_KIND) continue;
      const content = Array.isArray(msg.content) ? msg.content : [];
      const text = extractMessageText(content);
      seenIds.add(msg.id);
      captured.push({
        id: msg.id,
        target,
        text,
        sourceKind,
        content: cloneJsonSafe(content),
        source: cloneJsonSafe(msg.source),
      });
    }
  };

  pushMessages("next-step", agent.inbox?.nextStep ?? []);
  pushMessages("next-turn", agent.inbox?.nextTurn ?? []);
  return captured;
}

export function boundNoticeSummary(summary: string): string {
  const normalized = summary.replace(/\s+/gu, " ").trim();
  if (normalized.length <= NOTICE_SUMMARY_MAX_CHARS) {
    return normalized;
  }
  return `${normalized.slice(0, NOTICE_SUMMARY_MAX_CHARS - 1)}…`;
}

function formatVersionClause(snapshot: RestartRecoverySnapshot): string | null {
  if (snapshot.oldBuildSha !== null && snapshot.targetBuildSha !== null) {
    return `${snapshot.oldBuildSha} -> ${snapshot.targetBuildSha}`;
  }
  if (snapshot.targetBuildSha !== null) {
    return `-> ${snapshot.targetBuildSha}`;
  }
  if (snapshot.oldBuildSha !== null) {
    return `from ${snapshot.oldBuildSha}`;
  }
  return null;
}

function buildRestartNoticeSummary(
  snapshot: RestartRecoverySnapshot,
  session: RestartRecoverySession,
): string {
  const parts: string[] = ["Metis Host restarted"];
  const versionClause = formatVersionClause(snapshot);
  if (versionClause !== null) {
    parts.push(`(${versionClause})`);
  } else if (snapshot.reason !== null) {
    parts.push(`(${snapshot.reason})`);
  }
  const details: string[] = [];
  if (session.runningJobs.length > 0) {
    details.push(`${session.runningJobs.length} job(s) interrupted`);
  }
  if (session.pendingInputs.length > 0) {
    details.push(
      `${session.pendingInputs.length} pending input(s) cleared`,
    );
  }
  if (session.queuedPrompts.length > 0) {
    details.push(
      `${session.queuedPrompts.length} queued prompt(s) restored`,
    );
  }
  const head = parts.join(" ");
  return boundNoticeSummary(
    details.length > 0
      ? `${head}: ${details.join(", ")}.`
      : `${head}; resume remaining work.`,
  );
}

function buildRestartNoticeBody(
  snapshot: RestartRecoverySnapshot,
  session: RestartRecoverySession,
): string {
  const lines: string[] = [
    "Metis Host restarted and automatically resumed this session.",
  ];

  const versionClause = formatVersionClause(snapshot);
  if (versionClause !== null) {
    lines.push(`Build transition: ${versionClause}`);
  }
  if (snapshot.reason !== null) {
    lines.push(`Restart reason: ${snapshot.reason}`);
  }
  if (session.wasRunning) {
    lines.push(
      "The previous turn was interrupted by the Host restart before completion.",
    );
  }

  if (session.runningJobs.length > 0) {
    lines.push("Interrupted background jobs:");
    for (const job of session.runningJobs) {
      lines.push(
        `- [${job.kind}] ${job.id} (${job.status}): ${job.label}`,
      );
    }
  }

  if (session.pendingInputs.length > 0) {
    lines.push(
      "Interrupted pending user inputs (approval/question requests):",
    );
    for (const pending of session.pendingInputs) {
      lines.push(`- ${pending.kind} (${pending.event})`);
    }
  }

  if (session.queuedPrompts.length > 0) {
    const nextStepCount = session.queuedPrompts.filter(
      (prompt) => prompt.target === "next-step",
    ).length;
    const nextTurnCount = session.queuedPrompts.length - nextStepCount;
    const timingParts: string[] = [];
    if (nextStepCount > 0) {
      timingParts.push(
        `${nextStepCount} queued for the next step of this turn`,
      );
    }
    if (nextTurnCount > 0) {
      timingParts.push(`${nextTurnCount} queued for subsequent turns`);
    }
    lines.push(
      `Restored ${session.queuedPrompts.length} queued prompt(s) to this session inbox (${timingParts.join(", ")}).`,
    );
  }

  lines.push(
    "Inspect the current workspace, tool outputs, and task state first to avoid repeating completed work, then continue any remaining work.",
  );

  return lines.join("\n");
}

function createRestartNoticeMessage(
  snapshot: RestartRecoverySnapshot,
  session: RestartRecoverySession,
): RuntimeUserMessage {
  const summary = buildRestartNoticeSummary(snapshot, session);
  const text = buildRestartNoticeBody(snapshot, session);
  return Object.freeze({
    id: randomUUID(),
    role: "user",
    content: Object.freeze([Object.freeze({ type: "text", text })]),
    source: Object.freeze({
      kind: HOST_RESTART_NOTICE_KIND,
      form: "notice",
      summary,
    }),
  });
}

function collectPendingInputs(
  gateway: RuntimeTypertGateway,
): HostPendingInputSummary[] {
  const raw = gateway.getPendingRemoteEvents?.() ?? [];
  return raw.map((entry) => ({
    sessionId: String(entry.agentId),
    kind: classifyPendingEvent(entry.event),
    event: entry.event,
  }));
}

function collectRunningJobs(
  jobs: RuntimeJobsService,
  liveSessionIds: readonly string[],
): HostRunningJobSummary[] {
  const seen = new Map<string, HostRunningJobSummary>();
  const ingest = (views: readonly RuntimeJobView[]): void => {
    for (const job of views) {
      if (job.status !== "running" && job.status !== "stopping") continue;
      if (seen.has(job.id)) continue;
      seen.set(job.id, {
        id: job.id,
        kind: job.kind,
        label: job.label,
        owner: job.owner ?? null,
        status: job.status,
        startedAt: job.startedAt,
      });
    }
  };

  for (const sessionId of liveSessionIds) {
    ingest(jobs.list(sessionId));
  }
  // Include unowned background jobs as well.
  ingest(jobs.list());

  return [...seen.values()];
}

async function writeSnapshotAtomically(
  targetPath: string,
  snapshot: RestartRecoverySnapshot,
): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(
    dir,
    `.restart-recovery.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
  try {
    await writeFile(tempPath, serialized, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    if (process.platform !== "win32") {
      await chmod(tempPath, 0o600);
    }
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function parseRestartRecoverySnapshot(
  raw: string,
  nowMs: number,
): RestartRecoverySnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    console.warn(
      `[metis] ignoring corrupt restart recovery snapshot: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }

  if (!isRecord(parsed) || parsed.version !== RESTART_RECOVERY_VERSION) {
    console.warn(
      "[metis] ignoring restart recovery snapshot with unsupported version or shape",
    );
    return null;
  }

  if (typeof parsed.expiresAt !== "string") {
    console.warn(
      "[metis] ignoring restart recovery snapshot without expiresAt",
    );
    return null;
  }
  const expiresAtMs = Date.parse(parsed.expiresAt);
  if (!Number.isFinite(expiresAtMs)) {
    console.warn(
      "[metis] ignoring restart recovery snapshot with invalid expiresAt",
    );
    return null;
  }
  if (nowMs > expiresAtMs) {
    console.info(
      `[metis] discarding expired restart recovery snapshot (expired at ${parsed.expiresAt})`,
    );
    return null;
  }

  if (!Array.isArray(parsed.sessions)) {
    console.warn(
      "[metis] ignoring restart recovery snapshot with invalid sessions list",
    );
    return null;
  }

  const sessions: RestartRecoverySession[] = [];
  for (const item of parsed.sessions) {
    if (
      !isRecord(item)
      || typeof item.sessionId !== "string"
      || item.sessionId.trim().length === 0
    ) {
      continue;
    }
    const queuedPrompts: CapturedQueuedPrompt[] = [];
    if (Array.isArray(item.queuedPrompts)) {
      for (const entry of item.queuedPrompts) {
        if (
          !isRecord(entry)
          || typeof entry.id !== "string"
          || entry.id.length === 0
        ) {
          continue;
        }
        const target = entry.target === "next-step" ? "next-step" : "next-turn";
        const text = typeof entry.text === "string" ? entry.text : "";
        const sourceKind = typeof entry.sourceKind === "string"
            && entry.sourceKind.length > 0
          ? entry.sourceKind
          : "user";
        const validContent = Array.isArray(entry.content)
          ? entry.content.filter(
            (block): block is RuntimeContentBlock =>
              isRecord(block)
              && typeof block.type === "string"
              && block.type.length > 0,
          )
          : [];
        const content: RuntimeContentBlock[] = validContent.length > 0
          ? validContent
          : text.length > 0
          ? [{ type: "text", text }]
          : [];
        const source: RuntimeMessageSource = isRecord(entry.source)
            && typeof entry.source.kind === "string"
            && entry.source.kind.length > 0
          ? (entry.source as RuntimeMessageSource)
          : { kind: sourceKind };
        queuedPrompts.push({
          id: entry.id,
          target,
          text,
          sourceKind,
          content,
          source,
        });
      }
    }

    const pendingInputs: HostPendingInputSummary[] = [];
    if (Array.isArray(item.pendingInputs)) {
      for (const entry of item.pendingInputs) {
        if (!isRecord(entry) || typeof entry.event !== "string") {
          continue;
        }
        const kind: HostPendingInputKind = entry.kind === "approval" || entry.kind === "question"
          ? entry.kind
          : "other";
        pendingInputs.push({
          sessionId: typeof entry.sessionId === "string"
            ? entry.sessionId
            : item.sessionId,
          kind,
          event: entry.event,
        });
      }
    }

    const runningJobs: HostRunningJobSummary[] = [];
    if (Array.isArray(item.runningJobs)) {
      for (const entry of item.runningJobs) {
        if (
          !isRecord(entry)
          || typeof entry.id !== "string"
          || typeof entry.kind !== "string"
          || typeof entry.label !== "string"
        ) {
          continue;
        }
        runningJobs.push({
          id: entry.id,
          kind: entry.kind,
          label: entry.label,
          owner: typeof entry.owner === "string" ? entry.owner : null,
          status: entry.status === "stopping" ? "stopping" : "running",
          startedAt: typeof entry.startedAt === "number"
            ? entry.startedAt
            : 0,
        });
      }
    }

    sessions.push({
      sessionId: item.sessionId.trim(),
      cwd: typeof item.cwd === "string" ? item.cwd : null,
      wasRunning: item.wasRunning === true,
      queuedPrompts,
      pendingInputs,
      runningJobs,
    });
  }

  return {
    version: 1,
    token: typeof parsed.token === "string" ? parsed.token : "",
    createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
    expiresAt: parsed.expiresAt,
    oldBuildSha: typeof parsed.oldBuildSha === "string" ? parsed.oldBuildSha : null,
    targetBuildSha: typeof parsed.targetBuildSha === "string"
      ? parsed.targetBuildSha
      : null,
    reason: typeof parsed.reason === "string" ? parsed.reason : null,
    sessions,
  };
}

/**
 * Atomically claim and delete `<stateRoot>/host/restart-recovery.json` before
 * parsing or resuming any session, preventing crash-induced restart loops.
 */
export async function consumeRestartRecoverySnapshot(
  stateRoot: string,
  nowMs: number = Date.now(),
): Promise<RestartRecoverySnapshot | null> {
  const targetPath = restartRecoveryPath(stateRoot);
  const consumingPath = `${targetPath}.consuming.${process.pid}`;
  try {
    await rename(targetPath, consumingPath);
  } catch (error: unknown) {
    const code = error instanceof Error && "code" in error
      ? (error as NodeJS.ErrnoException).code
      : undefined;
    if (code === "ENOENT") {
      return null;
    }
    console.warn(
      `[metis] failed to claim restart recovery snapshot: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }

  let raw: string;
  try {
    raw = await readFile(consumingPath, "utf8");
  } catch (error: unknown) {
    console.warn(
      `[metis] failed to read restart recovery snapshot: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  } finally {
    await rm(consumingPath, { force: true }).catch(() => undefined);
  }

  return parseRestartRecoverySnapshot(raw, nowMs);
}

function collectInboxIds(agent: RuntimeAgent): Set<string> {
  const ids = new Set<string>();
  for (const msg of agent.inbox?.nextTurn ?? []) {
    if (typeof msg.id === "string" && msg.id.length > 0) ids.add(msg.id);
  }
  for (const msg of agent.inbox?.nextStep ?? []) {
    if (typeof msg.id === "string" && msg.id.length > 0) ids.add(msg.id);
  }
  return ids;
}

function restoreQueuedPrompts(
  agent: RuntimeAgent,
  queuedPrompts: readonly CapturedQueuedPrompt[],
  existingIds: Set<string>,
): void {
  for (const prompt of queuedPrompts) {
    if (typeof prompt.id !== "string" || prompt.id.length === 0) continue;
    if (existingIds.has(prompt.id)) continue;
    const content = prompt.content.length > 0
      ? prompt.content
      : prompt.text.length > 0
      ? [{ type: "text", text: prompt.text }]
      : [];
    if (content.length === 0) continue;
    const message: RuntimeUserMessage = Object.freeze({
      id: prompt.id,
      role: "user",
      content: Object.freeze(
        content.map((block) => Object.freeze({ ...block })),
      ),
      source: Object.freeze({ ...prompt.source }),
    });
    try {
      agent.inbox.append(prompt.target, message);
      existingIds.add(prompt.id);
    } catch (error: unknown) {
      console.warn(
        `[metis] failed to restore queued prompt "${prompt.id}" for session "${agent.id}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

/**
 * Replay a previously consumed restart recovery snapshot by resuming each saved
 * session with a `metis-host-restart` notice + restored queued prompts.
 *
 * Designed to run asynchronously after `METIS_READY` so serial `resolveAgent()`
 * calls across multiple sessions cannot block Host startup. Errors are isolated
 * and logged internally so callers can fire-and-forget without unhandled
 * rejections.
 */
export async function replayRestartRecoverySnapshot(
  ctx: Context,
  snapshot: RestartRecoverySnapshot,
  shouldStop?: () => boolean,
): Promise<RestartRecoveryOutcome> {
  let controller: RuntimeSessionController | undefined;
  try {
    controller = ctx.get("sessionController") as RuntimeSessionController | undefined;
  } catch (error: unknown) {
    console.warn(
      `[metis] skipping restart recovery: failed to access sessionController: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return {
      consumed: true,
      recoveredSessionIds: [],
      failedSessionIds: snapshot.sessions.map(
        (session) => session.sessionId,
      ),
    };
  }
  if (
    controller === undefined
    || typeof controller.resolveAgent !== "function"
  ) {
    console.warn(
      "[metis] skipping restart recovery: sessionController is unavailable",
    );
    return {
      consumed: true,
      recoveredSessionIds: [],
      failedSessionIds: snapshot.sessions.map(
        (session) => session.sessionId,
      ),
    };
  }

  const recoveredSessionIds: string[] = [];
  const failedSessionIds: string[] = [];

  for (const session of snapshot.sessions) {
    if (shouldStop?.() === true) break;
    try {
      const resolved = await controller.resolveAgent(session.sessionId);
      if (shouldStop?.() === true) break;
      if ("error" in resolved) {
        const message = resolved.error instanceof Error
          ? resolved.error.message
          : String(resolved.error);
        console.warn(
          `[metis] failed to resume session "${session.sessionId}" after restart: ${message}`,
        );
        failedSessionIds.push(session.sessionId);
        continue;
      }
      const { agent } = resolved;
      // Record inbox IDs before followup() synchronously claims the recovery turn.
      const existingIds = collectInboxIds(agent);
      const notice = createRestartNoticeMessage(snapshot, session);
      agent.followup(notice);
      existingIds.add(notice.id);
      for (const id of collectInboxIds(agent)) {
        existingIds.add(id);
      }
      restoreQueuedPrompts(agent, session.queuedPrompts, existingIds);
      recoveredSessionIds.push(session.sessionId);
    } catch (error: unknown) {
      console.warn(
        `[metis] unexpected error resuming session "${session.sessionId}" after restart: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      failedSessionIds.push(session.sessionId);
    }
  }

  return { consumed: true, recoveredSessionIds, failedSessionIds };
}

/**
 * Consume any pending restart recovery snapshot and replay each saved session
 * with a `metis-host-restart` notice + restored queued prompts.
 */
export async function recoverFromRestartSnapshot(
  ctx: Context,
  stateRoot: string,
  shouldStop?: () => boolean,
): Promise<RestartRecoveryOutcome> {
  const snapshot = await consumeRestartRecoverySnapshot(stateRoot);
  if (snapshot === null) {
    return {
      consumed: false,
      recoveredSessionIds: [],
      failedSessionIds: [],
    };
  }
  return replayRestartRecoverySnapshot(ctx, snapshot, shouldStop);
}

// ---------------------------------------------------------------------------
// HostControlService
// ---------------------------------------------------------------------------

export class HostControlService extends TypertRemoteService {
  static inject = ["typertGateway", "agents", "jobs", "metisWork"];

  // Plain holder keeps HostControlService's own injected context instead of
  // being re-traced to the TypertGateway caller shadow on `@Remote` calls.
  private readonly hostRuntime: { readonly ctx: RuntimeHostContext };
  private readonly stateRoot: string;

  constructor(ctx: Context, config?: WorkServiceConfig) {
    super(ctx, "metisHostControl", { namespace: "metis" });
    const runtimeCtx = ctx as unknown as RuntimeHostContext;
    this.hostRuntime = { ctx: runtimeCtx };
    const configured = typeof config?.stateRoot === "string"
      ? config.stateRoot.trim()
      : "";
    this.stateRoot = configured.length > 0
      ? configured
      : runtimeCtx.metisWork.stateRootPath;
  }

  private runtimeCtx(): RuntimeHostContext {
    return this.hostRuntime.ctx;
  }

  private requireOwner(action: string): void {
    const kind = this.ctx.invocation?.peer.principal.kind;
    if (kind !== "owner") {
      throw new RemoteError(
        "metis/forbidden",
        `Action "${action}" requires the Host owner principal.`,
        { action, principal: kind ?? "unknown" },
      );
    }
  }

  @Remote
  hostActivity(): HostActivityResponse {
    this.requireOwner("metis/hostActivity");

    const rctx = this.runtimeCtx();
    const allAgents = rctx.agents.list();
    const topLevelAgents = allAgents.filter(
      (agent) => !isSubagentSession(agent),
    );
    const pendingInputs = collectPendingInputs(rctx.typertGateway);
    const runningJobs = collectRunningJobs(
      rctx.jobs,
      allAgents.map((agent) => agent.id),
    );

    const pendingBySession = new Map<string, number>();
    for (const pending of pendingInputs) {
      pendingBySession.set(
        pending.sessionId,
        (pendingBySession.get(pending.sessionId) ?? 0) + 1,
      );
    }

    const jobsBySession = new Map<string, number>();
    for (const job of runningJobs) {
      if (job.owner === null) continue;
      jobsBySession.set(
        job.owner,
        (jobsBySession.get(job.owner) ?? 0) + 1,
      );
    }

    let queuedPromptCount = 0;
    const runningSessions: HostRunningSessionSummary[] = [];

    for (const agent of topLevelAgents) {
      const agentQueued = (agent.inbox?.nextTurn?.length ?? 0)
        + (agent.inbox?.nextStep?.length ?? 0);
      queuedPromptCount += agentQueued;

      if (agent.status === "running") {
        runningSessions.push({
          sessionId: agent.id,
          cwd: agent.session?.header?.cwd ?? null,
          status: "running",
          queuedPromptCount: agentQueued,
          pendingInputCount: pendingBySession.get(agent.id) ?? 0,
          runningJobCount: jobsBySession.get(agent.id) ?? 0,
        });
      }
    }

    const verifyingDeliveries = rctx.metisWork.engine.listActiveVerifications();

    return {
      runningSessions,
      queuedPromptCount,
      pendingInputs,
      runningJobs,
      verifyingDeliveries,
    };
  }

  @Remote
  async prepareRestart(
    request?: PrepareRestartRequest,
  ): Promise<PrepareRestartResponse> {
    this.requireOwner("metis/prepareRestart");

    const obj = request === undefined
      ? {}
      : (() => {
        if (!isRecord(request)) {
          throw new RemoteError(
            "gateway/bad-request",
            "metis/prepareRestart requires a request object",
            {},
          );
        }
        return request;
      })();

    const oldBuildSha = normalizeOptionalString(
      obj.oldBuildSha,
      "metis/prepareRestart.oldBuildSha",
    );
    const targetBuildSha = normalizeOptionalString(
      obj.targetBuildSha,
      "metis/prepareRestart.targetBuildSha",
    );
    const reason = normalizeOptionalString(
      obj.reason,
      "metis/prepareRestart.reason",
    );
    const ttlMs = normalizeOptionalPositiveInt(
      obj.ttlMs,
      "metis/prepareRestart.ttlMs",
    ) ?? DEFAULT_RESTART_RECOVERY_TTL_MS;

    const rctx = this.runtimeCtx();
    const allAgents = rctx.agents.list();
    const topLevelAgents = allAgents.filter(
      (agent) => !isSubagentSession(agent),
    );
    const pendingInputs = collectPendingInputs(rctx.typertGateway);
    const runningJobs = collectRunningJobs(
      rctx.jobs,
      allAgents.map((agent) => agent.id),
    );

    const pendingBySession = new Map<string, HostPendingInputSummary[]>();
    for (const pending of pendingInputs) {
      const list = pendingBySession.get(pending.sessionId);
      if (list !== undefined) list.push(pending);
      else pendingBySession.set(pending.sessionId, [pending]);
    }

    const jobsBySession = new Map<string, HostRunningJobSummary[]>();
    for (const job of runningJobs) {
      if (job.owner === null) continue;
      const list = jobsBySession.get(job.owner);
      if (list !== undefined) list.push(job);
      else jobsBySession.set(job.owner, [job]);
    }

    const capturedSessions: RestartRecoverySession[] = [];
    for (const agent of topLevelAgents) {
      const wasRunning = agent.status === "running";
      const queuedPrompts = captureInboxPrompts(agent);
      const sessionPending = pendingBySession.get(agent.id) ?? [];
      const sessionJobs = jobsBySession.get(agent.id) ?? [];

      if (
        !wasRunning
        && queuedPrompts.length === 0
        && sessionPending.length === 0
        && sessionJobs.length === 0
      ) {
        continue;
      }

      capturedSessions.push({
        sessionId: agent.id,
        cwd: agent.session?.header?.cwd ?? null,
        wasRunning,
        queuedPrompts,
        pendingInputs: sessionPending,
        runningJobs: sessionJobs,
      });
    }

    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const token = randomBytes(16).toString("hex");
    const targetPath = restartRecoveryPath(this.stateRoot);

    const snapshot: RestartRecoverySnapshot = {
      version: RESTART_RECOVERY_VERSION,
      token,
      createdAt,
      expiresAt,
      oldBuildSha: oldBuildSha ?? null,
      targetBuildSha: targetBuildSha ?? null,
      reason: reason ?? null,
      sessions: capturedSessions,
    };

    await writeSnapshotAtomically(targetPath, snapshot);

    return {
      path: targetPath,
      token,
      sessionCount: capturedSessions.length,
      capturedAt: createdAt,
    };
  }
}
