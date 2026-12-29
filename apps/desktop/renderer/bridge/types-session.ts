import type {
  HostElicitationFormSchema,
  MetisCommandCategory,
  MetisElicitationAction,
  MetisMcpSemanticKind,
  MetisNoticeSeverity,
  MetisPromptContentPart,
  MetisPromptResourceLink,
  MetisQuestionMode,
  MetisSessionArtifact,
  MetisToolDiffPreview,
  MetisToolKind,
  MetisToolLocation,
  MetisToolViewPayload,
} from "@metis/protocol/runtime";
import type { MetisOnAskPolicy } from "@metis/protocol";

export type ComposerAttachmentKind =
  | "file"
  | "file_snippet"
  | "paste"
  | "quote"
  | "diff_snippet"
  | "diff_comments"
  | "image"
  | "uploaded_file";

export interface MessageMediaAttachment {
  id: string;
  kind: "image" | "file";
  mediaType?: string;
  name?: string;
  bytes?: number;
  width?: number;
  height?: number;
  originalDimensions?: { width: number; height: number };
  attachmentId?: string;
  dataUrl?: string;
}

export interface SessionImageLimits {
  readonly maxImageBytes?: number;
  readonly maxImagesPerMessage?: number;
  readonly maxMessageImageBytes?: number;
  readonly maxImagePixels?: number;
  readonly maxImageDimension?: number;
  readonly mediaTypes?: readonly string[];
}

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
  totalMs?: number;
  thinkingMs?: number;
  cacheHitPct: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  uncachedInputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  costUsd?: number;
  costCurrency?: string;
  contextPct: number;
  contextTokens: string;
  contextUsedTokens?: number;
  contextWindow?: number;
  systemTokens?: number;
  toolsTokens?: number;
  messageTokens?: number;
}

export interface SubagentStepPreview {
  id: string;
  name: string;
  toolKind: MetisToolKind;
  summary: string;
  status: "running" | "done" | "error";
  durationMs?: number;
  mcpServer?: string;
  mcpTool?: string;
}

export interface SubagentProgressSummary {
  activeAction?: string;
  completedSteps: number;
  runningSteps: number;
  failedSteps: number;
  totalSteps: number;
  latestSummary?: string;
  lastUpdatedMs?: number;
  recentSteps: readonly SubagentStepPreview[];
}

export interface ToolCallItem {
  id: string;
  name: string;
  summary: string;
  brief?: string;
  startedAtMs?: number;
  status: "done" | "running" | "error";
  durationMs: number;
  inputPreview?: string;
  outputPreview?: string;
  outputTail?: string;
  streaming?: boolean;
  viewPayload?: MetisToolViewPayload;
  readonly exitCode?: number;
  toolKind?: MetisToolKind;
  locations?: readonly MetisToolLocation[];
  diff?: MetisToolDiffPreview;
  command?: string;
  mcpServer?: string;
  mcpTool?: string;
  mcpSemanticKind?: MetisMcpSemanticKind;
  parentToolCallId?: string;
  subagentSessionId?: string;
  delegatedChildSessionId?: string;
  originChildSessionId?: string;
  subagentProgress?: SubagentProgressSummary;
  nestedToolCalls?: readonly ToolCallItem[];
}

export type ToolTrace = ToolCallItem;

export interface TurnDeliverable {
  path: string;
  added: number;
  removed: number;
  status: "modified" | "added" | "deleted";
}

export interface AuditReceipt {
  kind: "approval" | "question" | "command";
  decision: string;
  title?: string;
  detail?: string;
  hostLabel: string;
  cwd?: string;
  commandId?: string;
  commandName?: string;
  commandArgs?: string;
  commandCategory?: MetisCommandCategory;
  commandLine?: string;
  status?: "success" | "error";
}

export type MessageReceipt = AuditReceipt;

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
  /** Multimodal fields for kind === 'image' | 'uploaded_file' */
  mediaType?: string;
  dataBase64?: string;
  previewUrl?: string;
  bytes?: number;
  width?: number;
  height?: number;
  fileName?: string;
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
  severity?: MetisNoticeSeverity;
  title?: string;
  code?: string;
  actionUrl?: string;
  retryCommand?: string;
}

export interface ActiveCompactionState {
  readonly compactionId?: string;
  readonly beforeTokens?: number;
  readonly startedAtMs?: number;
}

export interface CompactionRecord {
  readonly compactionId?: string;
  readonly beforeTokens?: number;
  readonly afterTokens?: number;
  readonly summary?: string;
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
  compaction?: CompactionRecord;
  timestamp: string;
  createdAt?: number;
  startedAt?: number;
  elapsedMs?: number;
  codeSnippet?: string;
  tools?: ToolTrace[];
  toolCalls?: ToolCallItem[];
  deliverables?: TurnDeliverable[];
  artifacts?: readonly MetisSessionArtifact[];
  receipt?: AuditReceipt;
  attachments?: ComposerAttachment[];
  mediaAttachments?: MessageMediaAttachment[];
  contentParts?: readonly MetisPromptContentPart[];
  streaming?: boolean;
  mode?: "send" | "queue" | "steer";
  turnChangesSeq?: number;
  turnNumber?: number;
  cursorId?: string;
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
  strict?: boolean;
  capability?: string;
  diffPreview?: string;
  receivedAtMs?: number;
}

export interface PendingQuestionOption {
  key: string;
  label: string;
  detail: string;
}

export interface PendingQuestionItem {
  id: string;
  question: string;
  header?: string;
  detail?: string;
  options: PendingQuestionOption[];
  multiSelect?: boolean;
  intent?: string;
}

export interface AcpElicitationFieldMapping {
  readonly questionId: string;
  readonly choiceField: string;
  readonly otherField?: string;
  readonly isMultiSelect: boolean;
  /** Original synthetic `"Other"` / `"其他"` enum entry stripped from options, if present. */
  readonly otherEnumValue?: string;
  /** Original schema enum values before stripping synthetic Other. */
  readonly rawEnumValues: readonly string[];
}

export interface PendingQuestion {
  id: string;
  sessionId: string;
  prompt: string;
  options: PendingQuestionOption[];
  questions?: PendingQuestionItem[];
  header?: string;
  detail?: string;
  multiSelect?: boolean;
  mode?: MetisQuestionMode;
  title?: string;
  message?: string;
  schema?: HostElicitationFormSchema;
  /** Field mapping preserved when an ACP form schema was lifted into structured `mode: "choice"`. */
  acpFieldMap?: readonly AcpElicitationFieldMapping[];
  url?: string;
  source?: "dsh" | "acp";
  awaitingExternal?: boolean;
  receivedAtMs?: number;
}

export interface ElicitationReplyPayload {
  readonly action: MetisElicitationAction;
  readonly content?: Readonly<Record<string, unknown>>;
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

export interface DeleteSessionOptions {
  readonly force?: boolean;
  /** Skip the 5-second undo window and commit backend deletion immediately. */
  readonly immediate?: boolean;
}

export interface DeleteSessionResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly error?: string;
  readonly requiresConfirm?: boolean;
  readonly undoId?: string;
}

export interface PendingDeleteSession {
  readonly undoId: string;
  readonly sessionId: string;
  readonly hostId: string;
  readonly title: string;
  readonly affectedSessionIds: readonly string[];
  readonly force?: boolean;
  readonly expiresAtMs: number;
  readonly wasActive?: boolean;
  readonly previousActiveSessionId?: string | null;
}

export interface LastUndoArchive {
  readonly undoId: string;
  readonly sessionId: string;
  readonly title: string;
  readonly wasActive?: boolean;
  readonly previousActiveSessionId?: string | null;
}

export interface SendMessageResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface ForkSessionOptions {
  atSeq?: number;
  cursorId?: string;
  title?: string;
  prefillDraft?: string;
}

export interface RewindSessionOptions {
  cursorId?: string;
  messageId?: string;
}

export interface SendMessageOptions {
  mode?: "send" | "queue" | "steer";
  attachments?: ComposerAttachment[];
  contentParts?: readonly MetisPromptContentPart[];
  resourceLinks?: readonly MetisPromptResourceLink[];
  permissionPreset?: string;
  roleId?: string;
  onAsk?: MetisOnAskPolicy;
  provider?: string;
  model?: string;
  effort?: string;
}

export interface WorkspaceEntry {
  readonly id: string;
  readonly project: string;
  readonly cwd: string;
  readonly pathExists?: boolean;
  readonly isGitRepo?: boolean;
  readonly isWorktree?: boolean;
  readonly mainRepoRoot?: string;
  readonly isManagedWorktree?: boolean;
  readonly branch?: string;
}

export interface WorkspaceGitBranchInfo {
  readonly name: string;
  readonly current: boolean;
  readonly isRemote?: boolean;
  readonly headSha?: string;
}

export interface WorkspaceGitStatus {
  readonly cwd: string;
  readonly pathExists: boolean;
  readonly isGitRepo: boolean;
  readonly repoRoot?: string;
  readonly mainRepoRoot?: string;
  readonly commonDir?: string;
  readonly isWorktree: boolean;
  readonly branch: string;
  readonly detached: boolean;
  readonly headSha?: string;
  readonly mergeState?: "merge" | "rebase" | "cherry-pick" | "revert" | null;
  readonly dirtyCount?: number;
  readonly stagedCount?: number;
  readonly unstagedCount?: number;
  readonly untrackedCount?: number;
  readonly ahead?: number;
  readonly behind?: number;
  readonly upstream?: string | null;
  readonly branches?: readonly WorkspaceGitBranchInfo[];
  readonly refreshedAt: number;
}

export interface BranchDriftInfo {
  readonly from: string;
  readonly to: string;
  readonly duringRun: boolean;
  readonly detectedAt: number;
}

export interface DraftGitConfig {
  readonly mode: "local" | "worktree" | "existing-worktree";
  /** Used when mode === "worktree" (create new) */
  readonly baseBranch?: string;
  readonly branchName?: string;
  /** Used when mode === "existing-worktree" (reuse an existing linked worktree) */
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
  readonly isManagedWorktree?: boolean;
}

export interface WorkspaceGitWorktreeEntry {
  readonly path: string;
  readonly branch: string;
  readonly headSha?: string;
  readonly detached: boolean;
  readonly isMain: boolean;
  readonly isManaged: boolean;
  readonly pathExists: boolean;
  readonly dirtyCount?: number;
  readonly prunable?: boolean;
}

export interface WorkspaceGitWorktreesResult {
  readonly repoRoot: string;
  readonly managedRoot: string;
  readonly worktrees: readonly WorkspaceGitWorktreeEntry[];
  readonly refreshedAt: number;
}

export interface ListWorkspaceWorktreesOptions {
  readonly includeStatus?: boolean;
  readonly refresh?: boolean;
}

export interface CreateWorkspaceWorktreeOptions {
  readonly baseRef?: string;
  readonly branchName?: string;
  readonly existingBranch?: string;
}

export interface CreateWorkspaceWorktreeResult {
  readonly ok: boolean;
  readonly worktreePath?: string;
  readonly branch?: string;
  readonly baseRef?: string;
  readonly repoRoot?: string;
  readonly code?: string;
  readonly error?: string;
}

export interface RemoveWorkspaceWorktreeOptions {
  readonly cwd?: string;
  readonly force?: boolean;
  readonly deleteBranch?: boolean;
  readonly archiveSessions?: boolean;
  readonly allowExternal?: boolean;
}

export interface RemoveWorktreeResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly code?: string;
  readonly dirtyCount?: number;
  readonly removedPath?: string;
  readonly branch?: string;
  readonly branchDeleted?: boolean;
  readonly branchDeleteError?: string;
  readonly archivedSessionIds?: readonly string[];
}
