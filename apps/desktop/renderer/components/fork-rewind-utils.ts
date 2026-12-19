import { isAcpProvider, isAcpSessionId } from "../bridge/electron-acp";
import {
  resolveSessionRuntimeCapabilities,
  type SessionRuntimeCapabilities,
} from "../bridge/session-runtime";
import type {
  DesktopSnapshot,
  MessageItem,
  SessionItem,
} from "../bridge/types";

export const SESSION_REWIND_OPEN_EVENT = "metis:session-rewind-open";

export interface SessionRewindOpenDetail {
  readonly sessionId: string;
  readonly cursorId: string;
  readonly messageId: string;
}

export interface RewindPreviewInfo {
  readonly removedTurnCount: number;
  readonly removedMessageCount: number;
  readonly firstRemovedSnippet?: string;
}

export interface RewindTargetInfo {
  readonly cursorId: string;
  readonly messageId: string;
  readonly preview: RewindPreviewInfo;
}

export function isAcpSessionLike(session: SessionItem | null | undefined): boolean {
  if (!session) return false;
  return (
    isAcpSessionId(session.id) ||
    session.id.startsWith("acp:") ||
    isAcpProvider(session.provider)
  );
}

export function resolveSessionCapabilities(
  session: SessionItem | null | undefined,
  snapshot?: Pick<
    DesktopSnapshot,
    "externalEnginesByNode" | "runtimeEnginesByNode"
  > | null,
): SessionRuntimeCapabilities {
  if (!session) return resolveSessionRuntimeCapabilities(null);
  return resolveSessionRuntimeCapabilities(
    session,
    snapshot?.externalEnginesByNode?.[session.hostId],
    snapshot?.runtimeEnginesByNode?.[session.hostId],
  );
}

/**
 * Resolve the fork parent session ID for a non-subagent forked session.
 * Supports both unified `forkedFromSessionId` and legacy DSH `parentSessionId`.
 */
export function resolveForkParentSessionId(
  session: SessionItem | null | undefined,
): string | undefined {
  if (!session || session.isDraft || session.origin === "subagent") {
    return undefined;
  }
  const explicit = session.forkedFromSessionId?.trim();
  if (explicit) return explicit;
  const legacy = session.parentSessionId?.trim();
  return legacy || undefined;
}

export function isSessionBusyStatus(
  status: SessionItem["status"] | undefined,
): boolean {
  return status === "running" || status === "approval" || status === "question";
}

export function getForkDisabledReason(
  session: SessionItem,
  caps: SessionRuntimeCapabilities,
  hasCompletedTurn: boolean,
): string | undefined {
  if (!caps.canFork) return "当前引擎不支持分叉";
  if (isSessionBusyStatus(session.status)) {
    return "会话运行中，停止或完成后可 Fork";
  }
  if (!hasCompletedTurn) return "完成首轮对话后可 Fork";
  return undefined;
}

export function canEditAndForkMessage(
  session: SessionItem,
  msg: MessageItem,
  caps: SessionRuntimeCapabilities,
  canSessionMutate: boolean,
): boolean {
  if (!canSessionMutate || msg.id.startsWith("u-")) return false;
  if (!caps.canFork) return false;
  if (!isAcpSessionLike(session)) return true;
  return Boolean(caps.canCursorFork && msg.cursorId);
}

export function canForkFromAssistantMessage(
  session: SessionItem,
  msg: MessageItem,
  isLatestCompletedTurn: boolean,
  caps: SessionRuntimeCapabilities,
  canSessionMutate: boolean,
): boolean {
  if (!canSessionMutate || !caps.canFork) return false;
  if (!isAcpSessionLike(session)) return true;
  return caps.canCursorFork ? Boolean(msg.cursorId) : isLatestCompletedTurn;
}

export function canRewindToMessage(
  _session: SessionItem,
  msg: MessageItem,
  caps: SessionRuntimeCapabilities,
  canSessionMutate: boolean,
): boolean {
  return Boolean(
    canSessionMutate &&
      caps.canRewind &&
      msg.cursorId &&
      !msg.id.startsWith("u-"),
  );
}

function truncateSingleLine(raw: string, maxChars = 72): string {
  const single = raw.replace(/\s+/gu, " ").trim();
  if (!single) return "";
  const chars = Array.from(single);
  if (chars.length <= maxChars) return single;
  return `${chars.slice(0, maxChars).join("")}…`;
}

function isConversationalMessage(msg: MessageItem): boolean {
  return !msg.receipt && !msg.systemContext && !msg.compaction;
}

export function computeRewindPreview(
  messages: readonly MessageItem[],
  targetMessageId: string,
): RewindPreviewInfo {
  const targetIdx = messages.findIndex((m) => m.id === targetMessageId);
  if (targetIdx < 0) {
    return { removedTurnCount: 0, removedMessageCount: 0 };
  }
  const trailing = messages
    .slice(targetIdx + 1)
    .filter(isConversationalMessage);
  const removedUserCount = trailing.filter((m) => m.role === "user").length;
  const removedAssistantCount = trailing.filter(
    (m) => m.role === "assistant",
  ).length;
  const removedTurnCount =
    removedUserCount > 0
      ? removedUserCount
      : removedAssistantCount > 0
        ? 1
        : 0;
  const firstUser = trailing.find(
    (m) => m.role === "user" && m.content.trim().length > 0,
  );
  const firstAny =
    firstUser ?? trailing.find((m) => m.content.trim().length > 0);
  const snippet = firstAny ? truncateSingleLine(firstAny.content) : undefined;
  return {
    removedTurnCount,
    removedMessageCount: trailing.length,
    ...(snippet ? { firstRemovedSnippet: snippet } : {}),
  };
}

/**
 * Find the natural checkpoint for `Mod+K` "回退上一轮…".
 * Prefers the most recent cursor strictly before the last user turn so the last
 * turn is rewound; falls back to the latest rewindable cursor with trailing
 * messages, or the latest message with a `cursorId`.
 */
export function findPreviousRewindTarget(
  messages: readonly MessageItem[],
): RewindTargetInfo | null {
  const conversational = messages.filter(isConversationalMessage);
  if (conversational.length === 0) return null;

  const userIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (isConversationalMessage(m) && m.role === "user") {
      userIndices.push(i);
    }
  }

  let chosen: MessageItem | undefined;
  if (userIndices.length >= 2) {
    const lastUserIdx = userIndices[userIndices.length - 1]!;
    for (let i = lastUserIdx - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (isConversationalMessage(m) && m.cursorId && !m.id.startsWith("u-")) {
        chosen = m;
        break;
      }
    }
  }

  if (!chosen) {
    for (let i = messages.length - 2; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (isConversationalMessage(m) && m.cursorId && !m.id.startsWith("u-")) {
        chosen = m;
        break;
      }
    }
  }

  if (!chosen) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (isConversationalMessage(m) && m.cursorId && !m.id.startsWith("u-")) {
        chosen = m;
        break;
      }
    }
  }

  if (!chosen?.cursorId) return null;
  return {
    cursorId: chosen.cursorId,
    messageId: chosen.id,
    preview: computeRewindPreview(messages, chosen.id),
  };
}
