import type {
  ArtifactRecord,
  BatchState,
  DeliveryRecord,
  DeliveryStatus,
  GitDiffSummary,
  HandoffEntry,
  ItemKind,
  ItemState,
  SearchHit,
  SearchQuery,
  Space,
  VerificationResult,
  VerificationSpec,
  WorkBatch,
  WorkChangeEvent,
  WorkItem,
} from "./types.js";

export interface Clock {
  now(): Date;
  nowIso(): string;
}

export const systemClock: Clock = {
  now: () => new Date(),
  nowIso: () => new Date().toISOString(),
};

export interface PutArtifactFromFileInput {
  id: string;
  itemId: string;
  deliveryId: string | null;
  name: string;
  sourcePath: string;
  mimeType?: string;
  createdAt: string;
}

export interface PutArtifactFromBufferInput {
  id: string;
  itemId: string;
  deliveryId: string | null;
  name: string;
  content: Uint8Array;
  mimeType?: string;
  sourcePath?: string | null;
  createdAt: string;
}

export interface ArtifactStore {
  putFromFile(input: PutArtifactFromFileInput): Promise<ArtifactRecord>;
  putFromBuffer(input: PutArtifactFromBufferInput): Promise<ArtifactRecord>;
  readContent(sha256: string): Promise<Uint8Array>;
  exportToFile(sha256: string, destPath: string): Promise<void>;
  deleteUnreferenced(referencedSha256s: ReadonlySet<string>): Promise<number>;
}

export interface SearchProvider {
  search(query: SearchQuery): SearchHit[];
}

export interface ListItemsFilter {
  spaceId?: string;
  kind?: ItemKind;
  states?: ItemState[];
  parentId?: string | null;
  batchId?: string | null;
  includeArchived?: boolean;
}

export interface ListBatchesFilter {
  spaceId?: string;
  states?: BatchState[];
}

export interface ListArtifactsFilter {
  itemId?: string;
  deliveryId?: string;
}

export interface WorkStore extends SearchProvider {
  transaction<T>(fn: () => T): T;

  // Spaces
  getSpace(spaceId: string): Space | null;
  findSpaceByGitCommonDir(gitCommonDir: string): Space | null;
  findSpaceByRootPath(rootPath: string): Space | null;
  listSpaces(): Space[];
  upsertSpace(space: Space): Space;
  deleteSpace(spaceId: string): boolean;

  // Items
  nextItemId(spaceId: string, kind: ItemKind): string;
  getItem(itemId: string): WorkItem | null;
  listItems(filter?: ListItemsFilter): WorkItem[];
  putItem(item: WorkItem): WorkItem;
  deleteItem(itemId: string): boolean;

  // Batches
  nextBatchId(spaceId: string): string;
  getBatch(batchId: string): WorkBatch | null;
  listBatches(filter?: ListBatchesFilter): WorkBatch[];
  putBatch(batch: WorkBatch): WorkBatch;
  deleteBatch(batchId: string): boolean;

  // Handoffs
  appendHandoff(entry: HandoffEntry): HandoffEntry;
  listHandoffs(itemId: string, limit?: number): HandoffEntry[];
  getLatestHandoff(itemId: string): HandoffEntry | null;

  // Deliveries
  createDelivery(record: DeliveryRecord): DeliveryRecord;
  updateDelivery(record: DeliveryRecord): DeliveryRecord;
  getDelivery(deliveryId: string): DeliveryRecord | null;
  listDeliveries(itemId: string): DeliveryRecord[];
  listDeliveriesByStatus(status: DeliveryStatus): DeliveryRecord[];
  getLatestDelivery(itemId: string): DeliveryRecord | null;

  // Artifacts metadata
  recordArtifact(record: ArtifactRecord): ArtifactRecord;
  getArtifact(artifactId: string): ArtifactRecord | null;
  listArtifacts(filter?: ListArtifactsFilter): ArtifactRecord[];
  listReferencedArtifactSha256s(): Set<string>;
  deleteArtifact(artifactId: string): boolean;

  // Change event stream for work/follow
  appendEvent(event: Omit<WorkChangeEvent, "seq">): WorkChangeEvent;
  listEventsAfter(
    afterSeq: number,
    spaceId?: string,
    limit?: number,
  ): WorkChangeEvent[];
  latestEventSeq(): number;

  close(): void;
}

export interface CommandExecutionInput {
  command: string;
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string>;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}

export interface CommandExecutionOutput {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  combinedOutput: string;
  timedOut: boolean;
  durationMs: number;
}

export interface CommandExecutor {
  execute(input: CommandExecutionInput): Promise<CommandExecutionOutput>;
}

export interface GitRepoInfo {
  rootPath: string;
  gitCommonDir: string;
  defaultBranch: string | null;
  currentBranch: string | null;
  headCommit: string | null;
}

export interface VcsProbe {
  detectGitRepo(dir: string): Promise<GitRepoInfo | null>;
  headCommit(root: string): Promise<string>;
  diffSummary(root: string, baseBranch: string): Promise<GitDiffSummary>;
  dirtyPaths(root: string): Promise<string[]>;
  withIsolatedWorktree<T>(
    root: string,
    commit: string,
    fn: (worktreePath: string) => Promise<T>,
  ): Promise<T>;
}

export interface VerificationInput {
  item: WorkItem;
  space: Space;
  spec: VerificationSpec;
  artifacts: ArtifactRecord[];
  deliveryId: string;
  signal?: AbortSignal;
}

export interface Verifier {
  verify(input: VerificationInput): Promise<VerificationResult>;
}
