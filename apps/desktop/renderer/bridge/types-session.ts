export type ComposerAttachmentKind =
  | "file"
  | "file_snippet"
  | "paste"
  | "quote"
  | "diff_snippet"
  | "diff_comments";

export interface TurnChangeAnnouncement {
  seq: number;
  turn: number;
}

export interface DiffCommentPayload {
  id: string;
  filePath: string;
  line: number;
  endLine?: number;
  side?: "old" | "new";
  hunkHeader?: string;
  scope?: "working-tree" | "turn";
  baseSha?: string;
  turn?: number;
  body: string;
  codeExcerpt?: string;
}

export interface SessionTelemetry {
  hostName: string;
  branch: string;
  mcpConnected: number;
  backgroundJobs: number;
  tokPerSec: number;
  ttftMs?: number;
  llmMs?: number;
  toolMs?: number;
  cacheHitPct: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  uncachedInputTokens?: number;
  outputTokens?: number;
  contextPct: number;
  contextTokens: string;
  contextUsedTokens?: number;
  contextWindow?: number;
  systemTokens?: number;
  toolsTokens?: number;
  messageTokens?: number;
}

export interface ToolCallItem {
  id: string;
  name: string;
  summary: string;
  status: "done" | "running" | "error";
  durationMs: number;
  inputPreview?: string;
  outputPreview?: string;
  readonly exitCode?: number;
}

export type ToolTrace = ToolCallItem;

export interface TurnDeliverable {
  path: string;
  added: number;
  removed: number;
  status: "modified" | "added" | "deleted";
}

export interface AuditReceipt {
  kind: "approval" | "question";
  decision: string;
  detail?: string;
  hostLabel: string;
  cwd?: string;
}

export interface ComposerAttachment {
  id: string;
  kind: ComposerAttachmentKind;
  label: string;
  /** Short UI preview / tooltip */
  detail?: string;
  count?: number;
  /** Full text content preserved for serialization (quotes, pastes, code snippets) */
  content?: string;
  /** Workspace-relative POSIX file path for file / file_snippet / diff_snippet */
  filePath?: string;
  startLine?: number;
  endLine?: number;
  side?: "old" | "new";
  hunkHeader?: string;
  scope?: "working-tree" | "turn";
  baseSha?: string;
  turn?: number;
  focusText?: string;
  /** Truncation flag when a very large snippet (>400 lines / >32KiB) was capped */
  truncated?: boolean;
  /** Conversation quote provenance */
  sourceMessageId?: string;
  sourceRole?: "user" | "assistant" | "tool";
  sourceTurnIndex?: number;
  /** Structured diff comments carried when kind === 'diff_comments' */
  comments?: DiffCommentPayload[];
}

export type AssistantBlock =
  | { kind: "reasoning"; text: string; reasoningTokens?: number }
  | { kind: "tools"; tools: ToolCallItem[] }
  | { kind: "system_context"; note: SystemContextNote }
  | { kind: "text"; text: string };

export interface SystemContextNote {
  label: string;
  detail: string;
  form?: string;
}

export interface MessageItem {
  id: string;
  renderKey?: string;
  mergedIds?: string[];
  seq: number;
  role: "user" | "assistant";
  content: string;
  thinking?: string;
  blocks?: AssistantBlock[];
  committedBlocks?: AssistantBlock[];
  systemContext?: SystemContextNote;
  timestamp: string;
  createdAt?: number;
  startedAt?: number;
  elapsedMs?: number;
  codeSnippet?: string;
  tools?: ToolTrace[];
  toolCalls?: ToolCallItem[];
  deliverables?: TurnDeliverable[];
  receipt?: AuditReceipt;
  attachments?: ComposerAttachment[];
  streaming?: boolean;
  mode?: "send" | "queue" | "steer";
  turnChangesSeq?: number;
  turnNumber?: number;
}

export interface PendingApproval {
  id: string;
  sessionId: string;
  hostName: string;
  cwd: string;
  toolName: string;
  command: string;
  riskLevel: "destructive" | "write";
  reason: string;
}

export interface PendingQuestion {
  id: string;
  sessionId: string;
  prompt: string;
  options: Array<{ key: string; label: string; detail: string }>;
}

export interface QueuedMessageItem {
  readonly id: string;
  readonly queue: "next-turn" | "next-step";
  readonly text: string;
  readonly createdAt?: number;
}

export interface WorkItemPreview {
  id: string;
  title: string;
  hostName: string;
  project: string;
  state: "running" | "queued" | "done";
  updatedLabel: string;
}

export interface ArchiveSessionResult {
  ok: boolean;
  requiresConfirm?: boolean;
  undoId?: string;
}

export interface ForkSessionOptions {
  atSeq?: number;
  prefillDraft?: string;
}

export interface SendMessageOptions {
  mode?: "send" | "queue" | "steer";
  attachments?: ComposerAttachment[];
  permissionPreset?: string;
  model?: string;
  effort?: string;
}
