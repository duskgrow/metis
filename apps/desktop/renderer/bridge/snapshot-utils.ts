import type { DesktopSnapshot, MessageItem, SessionItem } from "./types";

export function isDraftSessionId(sessionId?: string | null): boolean {
  return Boolean(sessionId && sessionId.startsWith("draft:"));
}

export function findBorrowableSessionId(
  sessions: readonly SessionItem[],
  draft: Pick<SessionItem, "hostId" | "cwd" | "project"> | null | undefined,
): string | undefined {
  if (!draft) return undefined;
  const normalizePath = (p: string): string => p.replace(/[/\\]+$/, "");
  const targetCwd = draft.cwd ? normalizePath(draft.cwd) : "";
  const candidates = sessions.filter(
    (s) =>
      !s.archived &&
      !s.isDraft &&
      !s.id.startsWith("acp-") &&
      s.hostId === draft.hostId,
  );
  if (targetCwd) {
    const byCwd = candidates.find(
      (s) => s.cwd && normalizePath(s.cwd) === targetCwd,
    );
    if (byCwd) return byCwd.id;
  }
  if (draft.project) {
    const byProject = candidates.find((s) => s.project === draft.project);
    if (byProject) return byProject.id;
  }
  return undefined;
}

export function nextSeqFor(messages: readonly MessageItem[]): number {
  let maxSeq = 0;
  for (const msg of messages) {
    if (msg.seq > maxSeq) maxSeq = msg.seq;
  }
  return maxSeq + 1;
}

export function recomputeHostCounts(state: DesktopSnapshot): void {
  for (const host of state.hosts) {
    host.runningCount = 0;
    host.pendingCount = 0;
  }
  for (const s of state.sessions) {
    if (s.archived) continue;
    const host = state.hosts.find((h) => h.id === s.hostId);
    if (!host || host.lifecycle === "hidden") continue;
    if (s.status === "running") host.runningCount += 1;
    if (s.status === "approval" || s.status === "question")
      host.pendingCount += 1;
  }
}

export function formatSessionMarkdown(
  state: DesktopSnapshot,
  sessionId: string,
): string {
  const session = state.sessions.find((s) => s.id === sessionId);
  if (!session) return "";
  const messages = [...(state.messagesBySession[sessionId] ?? [])].sort(
    (a, b) => a.seq - b.seq,
  );
  const lines: string[] = [
    `# ${session.title}`,
    "",
    `- Host: \`${session.hostName}\` (${session.cwd})`,
    `- Branch: \`${session.branch}\``,
    `- Status: \`${session.status}\``,
    "",
  ];
  for (const msg of messages) {
    lines.push(
      `## #${msg.seq} ${msg.role === "user" ? "User" : "Metis Agent"} (${msg.timestamp})`,
      "",
    );
    if (msg.receipt) {
      const detail = msg.receipt.detail ? ` — ${msg.receipt.detail}` : "";
      lines.push(
        `> [${msg.receipt.kind}] ${msg.receipt.decision}${detail} (${msg.receipt.hostLabel})`,
        "",
      );
    }
    lines.push(msg.content, "");
    const calls = msg.toolCalls ?? msg.tools ?? [];
    for (const tc of calls) {
      lines.push(
        `- Tool \`${tc.name}\`: ${tc.summary} (${tc.status}, ${tc.durationMs}ms)`,
      );
    }
    if (calls.length > 0) lines.push("");
    if (msg.deliverables && msg.deliverables.length > 0) {
      lines.push("### Deliverables", "");
      for (const d of msg.deliverables) {
        lines.push(`- \`${d.path}\` (${d.status}, +${d.added} -${d.removed})`);
      }
      lines.push("");
    }
  }
  return lines.join("\n").trim() + "\n";
}

export async function writeClipboardText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}
