import { AlertCircle, RefreshCw } from "lucide-react";
import { formatUserError } from "../bridge/error-messages";

export type TerminalConnectOutcome =
  | { readonly kind: "open"; readonly remoteId: string }
  | { readonly kind: "mock" }
  | { readonly kind: "error"; readonly errorMessage: string };

/**
 * Pure live-vs-mock terminal connection resolver enforcing Guide Principle 6
 * (Zero Mock Fallback in Live Runtime): mock preview shells are allowed ONLY
 * when not in live Electron runtime; any live `open`/`attach` failure MUST
 * transition honestly to `error` with an actionable message.
 */
export function resolveTerminalConnectOutcome(params: {
  readonly isLiveRuntime: boolean;
  readonly operation: "open" | "attach";
  readonly ok: boolean;
  readonly remoteId?: string | null;
  readonly error?: unknown;
}): TerminalConnectOutcome {
  if (!params.isLiveRuntime) {
    return { kind: "mock" };
  }
  if (params.ok && params.remoteId) {
    return { kind: "open", remoteId: params.remoteId };
  }
  const rawErr =
    typeof params.error === "string"
      ? params.error
      : params.error instanceof Error
        ? params.error.message
        : undefined;
  const fallback =
    params.operation === "attach"
      ? "重新连接节点终端失败，请重试连接。"
      : "无法打开节点终端，请检查节点连接状态后重试。";
  return {
    kind: "error",
    errorMessage: rawErr?.trim() ? formatUserError(rawErr) : fallback,
  };
}

export function TerminalErrorOverlay({
  hostName,
  errorMessage,
  onRetry,
}: {
  readonly hostName: string;
  readonly errorMessage?: string;
  readonly onRetry: () => void;
}) {
  return (
    <div
      className="terminal-error-overlay"
      role="alert"
      data-testid="terminal-error-state"
    >
      <div className="terminal-error-card">
        <div className="terminal-error-head">
          <AlertCircle size={15} aria-hidden="true" />
          <span>终端连接失败 · {hostName}</span>
        </div>
        <div className="terminal-error-detail">
          {errorMessage || "无法连接到主机终端，请检查节点连接状态后重试。"}
        </div>
        <button
          type="button"
          className="btn-secondary terminal-retry-btn"
          data-testid="terminal-retry-btn"
          onClick={onRetry}
        >
          <RefreshCw size={12} aria-hidden="true" />
          <span>重试连接</span>
        </button>
      </div>
    </div>
  );
}
