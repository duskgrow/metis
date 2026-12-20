import { parseSerializedPromptContext } from "./context-serialization";
import type {
  ComposerAttachment,
  MessageItem,
  MessageMediaAttachment,
  MetisPromptContentPart,
} from "./types";

export interface AuthoritativeUserCandidate {
  readonly content: string;
  readonly attachments?: readonly ComposerAttachment[];
  readonly mediaAttachments?: readonly MessageMediaAttachment[];
  readonly contentParts?: readonly MetisPromptContentPart[];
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

export function mergeOptimisticContentParts(
  optimisticParts: readonly MetisPromptContentPart[] | undefined,
  authoritativeParts: readonly MetisPromptContentPart[] | undefined,
): MetisPromptContentPart[] | undefined {
  if (!authoritativeParts || authoritativeParts.length === 0) {
    return optimisticParts && optimisticParts.length > 0
      ? optimisticParts.map((p) => ({ ...p }))
      : undefined;
  }
  if (!optimisticParts || optimisticParts.length === 0) {
    return authoritativeParts.map((p) => ({ ...p }));
  }
  const optImages = optimisticParts.filter(
    (p): p is Extract<MetisPromptContentPart, { type: "image" }> =>
      p.type === "image",
  );
  let imgCursor = 0;
  return authoritativeParts.map((part) => {
    if (part.type !== "image") return { ...part };
    const matchedOpt = optImages[imgCursor];
    imgCursor += 1;
    if (!part.previewUrl && !part.dataBase64 && matchedOpt) {
      return {
        ...part,
        ...(matchedOpt.previewUrl ? { previewUrl: matchedOpt.previewUrl } : {}),
        ...(matchedOpt.width !== undefined && part.width === undefined
          ? { width: matchedOpt.width }
          : {}),
        ...(matchedOpt.height !== undefined && part.height === undefined
          ? { height: matchedOpt.height }
          : {}),
        ...(matchedOpt.sizeBytes !== undefined && part.sizeBytes === undefined
          ? { sizeBytes: matchedOpt.sizeBytes }
          : {}),
      };
    }
    return { ...part };
  });
}

function extractTextFragmentsFromParts(
  parts: readonly MetisPromptContentPart[] | undefined,
): string[] {
  if (!parts || parts.length === 0) return [];
  return parts
    .filter((p): p is Extract<MetisPromptContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text.trim())
    .filter((t) => t.length > 0);
}

/**
 * Match an optimistic (client-only) user bubble against an authoritative user
 * message. Handles repeated text by requiring actual identity, and supports
 * attachment-only prompts whose clean text is empty as well as ordered
 * `contentParts` prompts whose server echo may serialize inline creases as XML.
 */
export function optimisticMatchesAuthoritative(
  optimistic: MessageItem,
  candidate: AuthoritativeUserCandidate,
): boolean {
  const optParts = optimistic.contentParts;
  if (optParts && optParts.length > 0) {
    const optTexts = extractTextFragmentsFromParts(optParts);
    const optImagesCount = optParts.filter((p) => p.type === "image").length;
    const candParts = candidate.contentParts;
    if (candParts && candParts.length > 0) {
      const candImagesCount = candParts.filter((p) => p.type === "image").length;
      if (optImagesCount !== candImagesCount) return false;
      const candJoinedText = candParts
        .map((p) =>
          p.type === "text" || p.type === "pasted_text" || p.type === "quote"
            ? p.text
            : p.type === "file_ref"
              ? `${p.path} ${p.snippet ?? ""}`
              : "",
        )
        .join("\n");
      if (optTexts.every((frag) => candJoinedText.includes(frag))) {
        const optStructured = optParts.filter(
          (p) =>
            p.type === "pasted_text" ||
            p.type === "file_ref" ||
            p.type === "quote",
        );
        if (
          optStructured.every((sp) => {
            if (sp.type === "file_ref") return candJoinedText.includes(sp.path);
            return candJoinedText.includes(sp.text.trim().slice(0, 64));
          })
        ) {
          return true;
        }
      }
    }
    const candRaw = candidate.content ?? "";
    const candMediaImages = (candidate.mediaAttachments ?? []).filter(
      (m) => m.kind === "image",
    ).length;
    if (
      optImagesCount === candMediaImages &&
      optTexts.every((frag) => candRaw.includes(frag))
    ) {
      if (optTexts.length > 0 || optImagesCount > 0) return true;
      const firstStructured = optParts.find(
        (p) =>
          p.type === "pasted_text" ||
          p.type === "file_ref" ||
          p.type === "quote",
      );
      if (firstStructured) {
        const needle =
          firstStructured.type === "file_ref"
            ? firstStructured.path
            : firstStructured.text.trim().slice(0, 64);
        if (needle && candRaw.includes(needle)) return true;
      }
    }
  }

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
