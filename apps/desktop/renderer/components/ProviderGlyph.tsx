import { Gauge } from "lucide-react";

export type ProviderGlyphKind =
  | "agy"
  | "claude"
  | "codex"
  | "gemini"
  | "fallback";

export interface ProviderGlyphProps {
  engineId?: string;
  providerId?: string;
  sourceKey?: string;
  size?: number;
  className?: string;
}

function matchProviderKind(raw?: string): ProviderGlyphKind | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/^(?:acp|provider|engine):/, "");
  const tokens = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  if (
    normalized === "agy" ||
    tokens.includes("agy") ||
    normalized.includes("antigravity")
  ) {
    return "agy";
  }
  if (normalized.includes("claude") || normalized.includes("anthropic")) {
    return "claude";
  }
  if (normalized.includes("codex") || normalized.includes("openai")) {
    return "codex";
  }
  if (normalized.includes("gemini") || normalized.includes("google")) {
    return "gemini";
  }
  return null;
}

export function resolveProviderGlyphKind(input: {
  engineId?: string;
  providerId?: string;
  sourceKey?: string;
}): ProviderGlyphKind {
  return (
    matchProviderKind(input.engineId) ??
    matchProviderKind(input.providerId) ??
    matchProviderKind(input.sourceKey) ??
    "fallback"
  );
}

export function ProviderGlyph({
  engineId,
  providerId,
  sourceKey,
  size = 12,
  className,
}: ProviderGlyphProps) {
  const kind = resolveProviderGlyphKind({ engineId, providerId, sourceKey });
  const mergedClass = className
    ? `provider-glyph ${className}`
    : "provider-glyph";

  if (kind === "fallback") {
    return (
      <Gauge
        size={size}
        strokeWidth={1.75}
        className={mergedClass}
        aria-hidden="true"
        data-provider-glyph="fallback"
      />
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={mergedClass}
      data-provider-glyph={kind}
    >
      {kind === "agy" && (
        <>
          <path d="M3 13L8 3L13 13" />
          <path d="M4.6 10.2Q8 8.1 11.4 10.2" />
        </>
      )}
      {kind === "claude" && (
        <>
          <path d="M8 2.4V13.6" />
          <path d="M3.15 5.2L12.85 10.8" />
          <path d="M12.85 5.2L3.15 10.8" />
        </>
      )}
      {kind === "codex" && (
        <>
          <path d="M8 2.3L12.9 5.15V10.85L8 13.7L3.1 10.85V5.15Z" />
          <circle cx="8" cy="8" r="2.1" />
        </>
      )}
      {kind === "gemini" && (
        <path d="M8 2.2C8.55 5.65 10.35 7.45 13.8 8C10.35 8.55 8.55 10.35 8 13.8C7.45 10.35 5.65 8.55 2.2 8C5.65 7.45 7.45 5.65 8 2.2Z" />
      )}
    </svg>
  );
}
