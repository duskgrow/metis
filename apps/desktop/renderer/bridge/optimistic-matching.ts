import { parseSerializedPromptContext } from "./context-serialization";
import type { ComposerAttachment, MessageItem } from "./types";

export interface AuthoritativeUserCandidate {
  readonly content: string;
  readonly attachments?: readonly ComposerAttachment[];
}

function attachmentSignature(
  attachments: readonly ComposerAttachment[] | undefined,
): string {
  if (!attachments || attachments.length === 0) return "";
  return attachments
    .map((att) =>
      [
        att.kind,
        att.label,
        att.filePath ?? "",
        att.count ?? "",
        att.startLine ?? "",
        att.endLine ?? "",
        att.content?.length ?? 0,
      ].join(":"),
    )
    .join("|");
}

export function isOptimisticUserMessage(
  msg: Pick<MessageItem, "id" | "role">,
): boolean {
  return msg.role === "user" && msg.id.startsWith("u-");
}

/**
 * Match an optimistic (client-only) user bubble against an authoritative user
 * message. Handles repeated text by requiring actual identity, and supports
 * attachment-only prompts whose clean text is empty but whose serialized
 * `<metis_context>` payload carries ComposerAttachment data.
 */
export function optimisticMatchesAuthoritative(
  optimistic: MessageItem,
  candidate: AuthoritativeUserCandidate,
): boolean {
  const optText = optimistic.content.trim();
  const optAttachments = optimistic.attachments ?? [];
  if (!optText) {
    if (optAttachments.length === 0) return false;
    const parsed = parseSerializedPromptContext(candidate.content);
    const candText = parsed.text.trim();
    if (candText.length > 0) return false;
    const candAttachments =
      candidate.attachments && candidate.attachments.length > 0
        ? candidate.attachments
        : parsed.attachments;
    if (candAttachments.length === 0) return false;
    const optSig = attachmentSignature(optAttachments);
    const candSig = attachmentSignature(candAttachments);
    return (
      optSig === candSig ||
      (candAttachments.length === optAttachments.length &&
        candAttachments.every((cand, index) => cand.kind === optAttachments[index]?.kind))
    );
  }

  const parsed = parseSerializedPromptContext(candidate.content);
  const candText = parsed.text.trim();
  if (candText === optText) return true;
  const planMatch = /^\/(?:plan|计划)[\t \r\n]+([\s\S]+)$/iu.exec(optText);
  if (planMatch?.[1]) {
    const planArgs = planMatch[1].trim();
    if (candText === planArgs) return true;
    if (
      optAttachments.length > 0 &&
      candText.length > 0 &&
      candText.includes(planArgs)
    ) {
      return true;
    }
  }
  if (
    optAttachments.length > 0 &&
    candText.length > 0 &&
    candText.includes(optText)
  ) {
    return true;
  }
  return false;
}
