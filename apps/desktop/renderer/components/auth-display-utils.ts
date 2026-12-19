import {
  sanitizeExternalElicitationUrl,
  type HostAuthTerminalSnapshot,
  type HostEngineAuthMethod,
  type HostEngineAuthStatus,
} from "@metis/protocol/runtime";
import type { ExternalEngineInfo } from "../bridge/types";

export const OPEN_ENGINE_AUTH_EVENT = "metis:open-engine-auth";

export interface OpenEngineAuthEventDetail {
  readonly nodeId: string;
  readonly engineId: string;
}

export function dispatchOpenEngineAuth(
  nodeId: string,
  engineId: string,
): void {
  if (typeof window === "undefined") return;
  const trimmedNode = nodeId.trim();
  const trimmedEngine = engineId.replace(/^acp:/u, "").trim();
  if (!trimmedNode || !trimmedEngine) return;
  window.dispatchEvent(
    new CustomEvent<OpenEngineAuthEventDetail>(OPEN_ENGINE_AUTH_EVENT, {
      detail: { nodeId: trimmedNode, engineId: trimmedEngine },
    }),
  );
}

// Strip ANSI CSI / OSC sequences before scanning terminal output for links.
const ANSI_ESCAPE_RE =
  /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-?]*[ -/]*[@-~])/g;
const RAW_URL_RE = /https?:\/\/[^\s<>"'`]+/gi;

function quoteArgIfNeeded(arg: string): string {
  if (!arg) return '""';
  if (/[\s"'\\]/u.test(arg)) {
    return `'${arg.replaceAll("'", "'\\''")}'`;
  }
  return arg;
}

/**
 * Build a copyable CLI login command from the engine descriptor and currently
 * selected auth method (falling back to `engine.args` or `agy acp --login`
 * only when the selected method has no explicit `args`).
 */
export function buildDynamicLoginCommand(
  engine: Pick<ExternalEngineInfo, "id" | "command" | "args">,
  selectedMethod?: Pick<HostEngineAuthMethod, "args"> | null,
): string {
  const baseCmd =
    engine.command.trim() || (engine.id === "agy" ? "agy" : engine.id.trim());
  if (!baseCmd) return "";
  if (selectedMethod?.args && selectedMethod.args.length > 0) {
    return [baseCmd, ...selectedMethod.args.map(quoteArgIfNeeded)].join(" ");
  }
  if (engine.id === "agy") {
    return `${baseCmd} acp --login`;
  }
  if (engine.args && engine.args.length > 0) {
    return [baseCmd, ...engine.args.map(quoteArgIfNeeded)].join(" ");
  }
  return baseCmd;
}

function trimTrailingUrlPunctuation(raw: string): string {
  let s = raw;
  while (s.length > 0) {
    const last = s[s.length - 1]!;
    if (last === "." || last === "," || last === ";" || last === ":" || last === "!" || last === "?") {
      s = s.slice(0, -1);
      continue;
    }
    if (last === ")" && (s.match(/\(/g)?.length ?? 0) < (s.match(/\)/g)?.length ?? 0)) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === "]" && (s.match(/\[/g)?.length ?? 0) < (s.match(/\]/g)?.length ?? 0)) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === "}" && (s.match(/\{/g)?.length ?? 0) < (s.match(/\}/g)?.length ?? 0)) {
      s = s.slice(0, -1);
      continue;
    }
    break;
  }
  return s;
}

/**
 * Extract deduplicated safe external OAuth / verification URLs from login
 * terminal output. Only URLs passing `sanitizeExternalElicitationUrl`
 * (`https://` or loopback `http://`) are returned.
 */
export function extractSafeAuthUrls(output: string): string[] {
  if (!output) return [];
  const cleaned = output.replace(ANSI_ESCAPE_RE, "");
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const match of cleaned.matchAll(RAW_URL_RE)) {
    const candidate = trimTrailingUrlPunctuation(match[0]);
    if (!candidate) continue;
    const check = sanitizeExternalElicitationUrl(candidate);
    if (!check.safe || !check.url) continue;
    if (seen.has(check.url)) continue;
    seen.add(check.url);
    urls.push(check.url);
  }
  return urls;
}

/**
 * Merge a `HostAuthTerminalSnapshot` into accumulated renderer terminal output.
 * - Initial snapshot (`!hadCursor`) replaces buffer with `snap.output`.
 * - Truncated poll (`hadCursor && snap.truncated && snap.output.length > 0`)
 *   replaces buffer with the server's retained window.
 * - Normal incremental poll appends `snap.output` delta.
 */
export function mergeAuthTerminalOutput(
  prevOutput: string,
  snap: Pick<HostAuthTerminalSnapshot, "output" | "truncated">,
  hadCursor: boolean,
): string {
  if (!hadCursor) return snap.output;
  if (snap.truncated && snap.output.length > 0) return snap.output;
  if (snap.output.length === 0) return prevOutput;
  return prevOutput + snap.output;
}

/**
 * Format a concise account or plan badge for the collapsed external engine row.
 */
export function formatAuthAccountBadge(
  authStatus?: HostEngineAuthStatus | null,
): string | null {
  if (!authStatus || authStatus.state !== "authenticated") return null;
  const account =
    authStatus.accounts.find((item) => item.active) ?? authStatus.accounts[0];
  if (!account) return null;
  const primary =
    account.email?.trim() || account.label?.trim() || account.plan?.trim();
  return primary || null;
}

export function formatAuthAccountTooltip(
  authStatus?: HostEngineAuthStatus | null,
): string | undefined {
  if (!authStatus || authStatus.state !== "authenticated") return undefined;
  const account =
    authStatus.accounts.find((item) => item.active) ?? authStatus.accounts[0];
  if (!account) return undefined;
  const parts = [
    account.email?.trim() || account.label?.trim(),
    account.plan?.trim() && account.plan.trim() !== account.label?.trim()
      ? account.plan.trim()
      : undefined,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}
