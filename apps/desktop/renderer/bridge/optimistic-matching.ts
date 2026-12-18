import { parseSerializedPromptContext } from "./context-serialization";
import type {
  ComposerAttachment,
  MessageItem,
  MessageMediaAttachment,
} from "./types";

export interface AuthoritativeUserCandidate {
  readonly content: string;
  readonly attachments?: readonly ComposerAttachment[];
  readonly mediaAttachments?: readonly MessageMediaAttachment[];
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

export function mergeOptimisticMediaAttachments(
  optimisticMedia: readonly MessageMediaAttachment[] | undefined,
  authoritativeMedia: readonly MessageMediaAttachment[] | undefined,
): MessageMediaAttachment[] | undefined {
  if (!authoritativeMedia || authoritativeMedia.length === 0) {
    return optimisticMedia && optimisticMedia.length > 0
      ? optimisticMedia.map((m) => ({ ...m }))
      : undefined;
  }
  if (!optimisticMedia || optimisticMedia.length === 0) {
    return authoritativeMedia.map((m) => ({ ...m }));
  }
  return authoritativeMedia.map((auth, idx) => {
    if (auth.dataUrl) return { ...auth };
    const opt = optimisticMedia[idx];
    if (opt && opt.kind === auth.kind && opt.dataUrl) {
      return { ...auth, dataUrl: opt.dataUrl };
    }
    return { ...auth };
  });
}

/**
 * Match an optimistic (client-only) user bubble against an authoritative user
 * message. Handles repeated text by requiring actual identity, and supports
 * attachment-only prompts whose clean text is empty but whose serialized
 * `<metis_context>` payload or multimodal `mediaAttachments` carry attachment data.
 */
export function optimisticMatchesAuthoritative(
  optimistic: MessageItem,
  candidate: AuthoritativeUserCandidate,
): boolean {
  const optText = optimistic.content.trim();
  const optAttachments = optimistic.attachments ?? [];
  const optMedia = optimistic.mediaAttachments ?? [];
  if (!optText) {
    if (optAttachments.length === 0 && optMedia.length === 0) return false;
    const parsed = parseSerializedPromptContext(candidate.content);
    const candText = parsed.text.trim();
    if (candText.length > 0) return false;
    const candAttachments =
      candidate.attachments && candidate.attachments.length > 0
        ? candidate.attachments
        : parsed.attachments;
    const candMedia = candidate.mediaAttachments ?? [];
    if (optAttachments.length > 0) {
      if (candAttachments.length === 0) return false;
      const optSig = attachmentSignature(optAttachments);
      const candSig = attachmentSignature(candAttachments);
      const ctxMatch =
        optSig === candSig ||
        (candAttachments.length === optAttachments.length &&
          candAttachments.every(
            (cand, index) => cand.kind === optAttachments[index]?.kind,
          ));
      if (!ctxMatch) return false;
    }
    if (optMedia.length > 0) {
      if (candMedia.length !== optMedia.length) return false;
      return candMedia.every(
        (cand, index) => cand.kind === optMedia[index]?.kind,
      );
    }
    return true;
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
