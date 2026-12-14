import { GitBranch, Server } from "lucide-react";
import type { MessageItem, SessionItem, SessionStatus } from "../bridge/types";

export interface PeekState {
  session: SessionItem;
  top: number;
  left: number;
  source: "hover" | "keyboard";
  holdMode?: boolean;
}

interface SessionPeekCardProps {
  peek: PeekState;
  messages: MessageItem[];
}

const STATUS_META: Record<SessionStatus, { label: string; dot: string }> = {
  idle: { label: "空闲", dot: "dot-online" },
  running: { label: "运行中", dot: "dot-working" },
  approval: { label: "待审批", dot: "dot-approval" },
  question: { label: "待回复", dot: "dot-approval" },
  archived: { label: "已归档", dot: "dot-offline" },
};

function renderPeekDiffStat(diffStat: string) {
  const trimmed = diffStat.trim();
  const both = /^(\+\d+)\s+(-\d+)$/.exec(trimmed);
  if (both?.[1] && both[2]) {
    return (
      <span className="peek-diff mono">
        <span className="diff-add">{both[1]}</span>{" "}
        <span className="diff-del">{both[2]}</span>
      </span>
    );
  }
  if (/^\+\d+$/.test(trimmed)) {
    return <span className="peek-diff mono diff-add">{trimmed}</span>;
  }
  if (/^-\d+$/.test(trimmed)) {
    return <span className="peek-diff mono diff-del">{trimmed}</span>;
  }
  return <span className="peek-diff mono">{diffStat}</span>;
}

function summarizeMessage(msg: MessageItem | undefined): string {
  if (!msg) return "暂无对话消息";
  const clean = msg.content
    .replace(/```[\s\S]*?```/g, "[代码块]")
    .replace(/[`#>*|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "暂无对话消息";
  const prefix = msg.role === "user" ? "你：" : "Agent：";
  return `${prefix}${clean}`;
}

export function SessionPeekCard({ peek, messages }: SessionPeekCardProps) {
  const { session } = peek;
  const meta = STATUS_META[session.status];
  const latest =
    messages.length > 0 ? messages[messages.length - 1] : undefined;
  const snippet = summarizeMessage(latest);

  const clampedTop = Math.min(
    Math.max(12, peek.top),
    Math.max(12, window.innerHeight - 196),
  );
  const clampedLeft = Math.min(
    peek.left,
    Math.max(12, window.innerWidth - 296),
  );

  return (
    <div
      className="session-peek-card"
      role="tooltip"
      data-testid="session-peek-card"
      data-status={session.status}
      data-peek-source={peek.source}
      data-hold-mode={peek.holdMode ? "true" : undefined}
      style={{ top: clampedTop, left: clampedLeft }}
    >
      <div className="peek-header">
        <span className="peek-status">
          <span className={`status-dot ${meta.dot}`} />
          <span>{meta.label}</span>
          {session.elapsed && (
            <span className="mono peek-elapsed">{session.elapsed}</span>
          )}
        </span>
        <span className="mono peek-time">{session.updatedLabel}</span>
      </div>

      <div className="peek-body">
        <div className="peek-title">{session.title}</div>

        <div className="peek-meta">
          <span className="peek-meta-chip">
            <Server size={11} />
            <span>{session.hostName}</span>
          </span>
          <span className="peek-meta-chip mono">
            <span>{session.project}</span>
          </span>
          <span className="peek-meta-chip mono">
            <GitBranch size={11} />
            <span>{session.branch}</span>
          </span>
        </div>

        <p className="peek-snippet">{snippet}</p>

        <div className="peek-footer">
          {session.diffStat ? (
            renderPeekDiffStat(session.diffStat)
          ) : (
            <span>
              {messages.length > 0
                ? `共 ${messages.length} 条消息`
                : "空白会话"}
            </span>
          )}
          <span className="peek-hint">
            {peek.source === "keyboard" ? (
              peek.holdMode ? (
                <>
                  <span>松开</span>
                  <kbd className="kbd mono">Space</kbd>
                  <span>关闭</span>
                </>
              ) : (
                <>
                  <kbd className="kbd mono">Enter</kbd>
                  <span>打开</span>
                  <span className="peek-hint-sep" aria-hidden="true">
                    ·
                  </span>
                  <kbd className="kbd mono">Space</kbd>
                  <span>关闭</span>
                </>
              )
            ) : (
              <span>点击打开</span>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}
