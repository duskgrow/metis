import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { isWorkError, WorkError } from "./errors.js";
import type { ListArtifactsFilter, ListBatchesFilter, ListItemsFilter, WorkStore } from "./interfaces.js";
import { compareItemIds, computeBlockedBy } from "./rules.js";
import type {
  ArtifactRecord,
  BatchState,
  ChildSummary,
  DeliveryRecord,
  DeliveryStatus,
  HandoffEntry,
  HandoffKind,
  ItemIntent,
  ItemKind,
  ItemPriority,
  ItemRef,
  ItemState,
  ReviewPolicy,
  SearchHit,
  SearchMatchField,
  SearchQuery,
  Space,
  SpaceKind,
  VerificationResult,
  VerificationSpec,
  WorkBatch,
  WorkChangeEvent,
  WorkItem,
  WorkLease,
  WorkPlan,
} from "./types.js";

export interface SqliteWorkStoreOptions {
  busyTimeoutMs?: number;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const DEFAULT_SEARCH_LIMIT = 50;
export const SCHEMA_VERSION = 2;
const ARCHIVED_ITEM_STATES: readonly ItemState[] = ["deferred", "dropped"];

interface SpaceRow {
  id: string;
  kind: string;
  name: string;
  root_path: string | null;
  git_common_dir: string | null;
  integration_branch: string | null;
  created_at: string;
  updated_at: string;
}

interface BatchRow {
  id: string;
  space_id: string;
  title: string;
  rationale: string;
  shared_approach: string;
  state: string;
  suggested_item_ids_json: string | null;
  proposed_by: string;
  created_at: string;
  updated_at: string;
}

interface ItemRow {
  id: string;
  space_id: string;
  kind: string;
  parent_id: string | null;
  batch_id: string | null;
  state: string;
  title: string;
  why: string;
  goal: string;
  review_policy: string;
  priority: string | null;
  refs_json: string;
  tags_json: string;
  verification_json: string;
  depends_on_json: string;
  related_to_json: string;
  plan_json: string | null;
  lease_json: string | null;
  state_reason: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface HandoffRow {
  id: string;
  item_id: string;
  kind: string;
  actor: string;
  session_id: string | null;
  summary: string;
  decisions_json: string;
  pitfalls_json: string;
  next_step: string | null;
  changed_paths_json: string;
  created_at: string;
}

interface DeliveryRow {
  id: string;
  item_id: string;
  attempt: number;
  actor: string;
  session_id: string | null;
  summary: string;
  how_to_experience: string;
  artifact_ids_json: string;
  verification_json: string | null;
  status: string;
  review_note: string | null;
  reviewed_by: string | null;
  created_at: string;
  finalized_at: string | null;
}

interface ArtifactRow {
  id: string;
  item_id: string;
  delivery_id: string | null;
  name: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  source_path: string | null;
  created_at: string;
}

interface EventRow {
  seq: number;
  space_id: string;
  type: string;
  item_id: string | null;
  batch_id: string | null;
  at: string;
}

interface FtsDocRow {
  item_id: string;
  title: string;
  why: string;
  goal: string;
  tags: string;
  handoff_text: string;
  delivery_text: string;
}

function wrapStorageError(operation: string, error: unknown): WorkError {
  if (isWorkError(error)) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  return new WorkError(
    "work/storage-error",
    `SQLite ${operation} failed: ${message}`,
    { operation },
    error instanceof Error ? { cause: error } : undefined,
  );
}

function parseJson<T>(raw: string, field: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw wrapStorageError(`JSON parse (${field})`, error);
  }
}

function rowToSpace(row: SpaceRow): Space {
  return {
    id: row.id,
    kind: row.kind as SpaceKind,
    name: row.name,
    rootPath: row.root_path,
    gitCommonDir: row.git_common_dir,
    integrationBranch: row.integration_branch,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToBatch(row: BatchRow): WorkBatch {
  const batch: WorkBatch = {
    id: row.id,
    spaceId: row.space_id,
    title: row.title,
    rationale: row.rationale,
    sharedApproach: row.shared_approach,
    state: row.state as BatchState,
    proposedBy: row.proposed_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.suggested_item_ids_json !== null) {
    batch.suggestedItemIds = parseJson<string[]>(
      row.suggested_item_ids_json,
      "batches.suggested_item_ids_json",
    );
  }
  return batch;
}

function rowToItem(row: ItemRow): WorkItem {
  const intent: ItemIntent = {
    title: row.title,
    why: row.why,
    goal: row.goal,
    reviewPolicy: row.review_policy as ReviewPolicy,
    refs: parseJson<ItemRef[]>(row.refs_json, "items.refs_json"),
    tags: parseJson<string[]>(row.tags_json, "items.tags_json"),
  };
  if (row.priority !== null) {
    intent.priority = row.priority as ItemPriority;
  }

  return {
    id: row.id,
    spaceId: row.space_id,
    kind: row.kind as ItemKind,
    parentId: row.parent_id,
    batchId: row.batch_id,
    state: row.state as ItemState,
    intent,
    verification: parseJson<VerificationSpec>(
      row.verification_json,
      "items.verification_json",
    ),
    dependsOn: parseJson<string[]>(
      row.depends_on_json,
      "items.depends_on_json",
    ),
    relatedTo: parseJson<string[]>(
      row.related_to_json,
      "items.related_to_json",
    ),
    plan: row.plan_json === null
      ? null
      : parseJson<WorkPlan>(row.plan_json, "items.plan_json"),
    lease: row.lease_json === null
      ? null
      : parseJson<WorkLease>(row.lease_json, "items.lease_json"),
    stateReason: row.state_reason,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function rowToHandoff(row: HandoffRow): HandoffEntry {
  return {
    id: row.id,
    itemId: row.item_id,
    kind: row.kind as HandoffKind,
    actor: row.actor,
    sessionId: row.session_id,
    summary: row.summary,
    decisions: parseJson<string[]>(
      row.decisions_json,
      "handoffs.decisions_json",
    ),
    pitfalls: parseJson<string[]>(
      row.pitfalls_json,
      "handoffs.pitfalls_json",
    ),
    nextStep: row.next_step,
    changedPaths: parseJson<string[]>(
      row.changed_paths_json,
      "handoffs.changed_paths_json",
    ),
    createdAt: row.created_at,
  };
}

function rowToDelivery(row: DeliveryRow): DeliveryRecord {
  return {
    id: row.id,
    itemId: row.item_id,
    attempt: row.attempt,
    actor: row.actor,
    sessionId: row.session_id,
    summary: row.summary,
    howToExperience: row.how_to_experience,
    artifactIds: parseJson<string[]>(
      row.artifact_ids_json,
      "deliveries.artifact_ids_json",
    ),
    verification: row.verification_json === null
      ? null
      : parseJson<VerificationResult>(
        row.verification_json,
        "deliveries.verification_json",
      ),
    status: row.status as DeliveryStatus,
    reviewNote: row.review_note,
    reviewedBy: row.reviewed_by,
    createdAt: row.created_at,
    finalizedAt: row.finalized_at,
  };
}

function rowToArtifact(row: ArtifactRow): ArtifactRecord {
  return {
    id: row.id,
    itemId: row.item_id,
    deliveryId: row.delivery_id,
    name: row.name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    sourcePath: row.source_path,
    createdAt: row.created_at,
  };
}

function rowToEvent(row: EventRow): WorkChangeEvent {
  const event: WorkChangeEvent = {
    seq: row.seq,
    spaceId: row.space_id,
    type: row.type,
    at: row.at,
  };
  if (row.item_id !== null) {
    event.itemId = row.item_id;
  }
  if (row.batch_id !== null) {
    event.batchId = row.batch_id;
  }
  return event;
}

function escapeLikePattern(term: string): string {
  return term
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_");
}

function buildFtsMatchExpression(trimmedQuery: string): string {
  const tokens = trimmedQuery
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) {
    return "\"\"";
  }
  return tokens
    .map((token) => `"${token.replaceAll("\"", "\"\"")}"`)
    .join(" AND ");
}

function formatPlanText(plan: WorkPlan | null): string {
  if (plan === null) {
    return "";
  }
  const parts: string[] = [];
  if (plan.summary.trim().length > 0) {
    parts.push(plan.summary);
  }
  for (const step of plan.steps) {
    if (step.text.trim().length > 0) {
      parts.push(step.text);
    }
  }
  if (plan.expectedScope.length > 0) {
    parts.push(plan.expectedScope.join(" "));
  }
  return parts.join("\n");
}

function extractSnippet(text: string, needle: string, maxLen = 180): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) {
    return "";
  }
  const lowerText = collapsed.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  const idx = lowerNeedle.length > 0 ? lowerText.indexOf(lowerNeedle) : -1;
  if (idx === -1) {
    return collapsed.length <= maxLen
      ? collapsed
      : `${collapsed.slice(0, maxLen - 1)}…`;
  }
  const half = Math.floor((maxLen - needle.length) / 2);
  const start = Math.max(0, idx - Math.max(20, half));
  const end = Math.min(collapsed.length, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < collapsed.length ? "…" : "";
  return `${prefix}${collapsed.slice(start, end)}${suffix}`;
}

function formatHandoffsText(handoffs: readonly HandoffEntry[]): string {
  const parts: string[] = [];
  for (const h of handoffs) {
    parts.push(h.summary);
    if (h.decisions.length > 0) {
      parts.push(h.decisions.join(" "));
    }
    if (h.pitfalls.length > 0) {
      parts.push(h.pitfalls.join(" "));
    }
    if (h.nextStep !== null && h.nextStep.length > 0) {
      parts.push(h.nextStep);
    }
  }
  return parts.join("\n");
}

function collectMatchFieldsAndSnippet(
  item: WorkItem,
  handoffText: string,
  deliveryText: string,
  trimmedQuery: string,
): { matchedIn: SearchMatchField[]; snippet: string } {
  const tokens = trimmedQuery
    .split(/\s+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);
  const fullLower = trimmedQuery.toLowerCase();
  const planText = formatPlanText(item.plan);

  const candidates: Array<{ field: SearchMatchField; text: string }> = [
    { field: "title", text: item.intent.title },
    { field: "why", text: item.intent.why },
    { field: "goal", text: item.intent.goal },
    { field: "tags", text: item.intent.tags.join(" ") },
    { field: "plan", text: planText },
    { field: "handoff", text: handoffText },
    { field: "delivery", text: deliveryText },
  ];

  const matchedIn: SearchMatchField[] = [];
  let snippet = "";

  for (const candidate of candidates) {
    if (candidate.text.length === 0) {
      continue;
    }
    const lower = candidate.text.toLowerCase();
    const matchedToken = lower.includes(fullLower)
      ? trimmedQuery
      : tokens.find((token) => lower.includes(token));
    if (matchedToken !== undefined) {
      matchedIn.push(candidate.field);
      if (snippet.length === 0) {
        snippet = extractSnippet(candidate.text, matchedToken);
      }
    }
  }

  if (matchedIn.length === 0) {
    matchedIn.push("title");
  }
  if (snippet.length === 0) {
    snippet = extractSnippet(item.intent.title, trimmedQuery);
  }
  return { matchedIn, snippet };
}

function isPositiveLimit(limit: number | undefined): limit is number {
  return limit !== undefined && Number.isFinite(limit) && limit >= 0;
}

const MIGRATION_V1_SQL = `
CREATE TABLE IF NOT EXISTS spaces (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  root_path TEXT,
  git_common_dir TEXT,
  integration_branch TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_git_common_dir
  ON spaces(git_common_dir)
  WHERE git_common_dir IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_root_path
  ON spaces(root_path)
  WHERE root_path IS NOT NULL;

CREATE TABLE IF NOT EXISTS id_counters (
  prefix TEXT PRIMARY KEY,
  next_value INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  rationale TEXT NOT NULL,
  shared_approach TEXT NOT NULL,
  state TEXT NOT NULL,
  suggested_item_ids_json TEXT,
  proposed_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_batches_space_state
  ON batches(space_id, state);

CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  parent_id TEXT REFERENCES items(id) ON DELETE SET NULL,
  batch_id TEXT REFERENCES batches(id) ON DELETE SET NULL,
  state TEXT NOT NULL,
  title TEXT NOT NULL,
  why TEXT NOT NULL,
  goal TEXT NOT NULL,
  review_policy TEXT NOT NULL,
  priority TEXT,
  refs_json TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  verification_json TEXT NOT NULL,
  depends_on_json TEXT NOT NULL,
  related_to_json TEXT NOT NULL,
  plan_json TEXT,
  lease_json TEXT,
  state_reason TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_items_space_state
  ON items(space_id, state);

CREATE INDEX IF NOT EXISTS idx_items_parent_id
  ON items(parent_id);

CREATE INDEX IF NOT EXISTS idx_items_batch_id
  ON items(batch_id);

CREATE TABLE IF NOT EXISTS handoffs (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  actor TEXT NOT NULL,
  session_id TEXT,
  summary TEXT NOT NULL,
  decisions_json TEXT NOT NULL,
  pitfalls_json TEXT NOT NULL,
  next_step TEXT,
  changed_paths_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_handoffs_item_created
  ON handoffs(item_id, created_at DESC);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  actor TEXT NOT NULL,
  session_id TEXT,
  summary TEXT NOT NULL,
  how_to_experience TEXT NOT NULL,
  artifact_ids_json TEXT NOT NULL,
  verification_json TEXT,
  status TEXT NOT NULL,
  review_note TEXT,
  reviewed_by TEXT,
  created_at TEXT NOT NULL,
  finalized_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_deliveries_item_attempt
  ON deliveries(item_id, attempt DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  delivery_id TEXT REFERENCES deliveries(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  source_path TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_artifacts_item_id
  ON artifacts(item_id);

CREATE INDEX IF NOT EXISTS idx_artifacts_delivery_id
  ON artifacts(delivery_id);

CREATE INDEX IF NOT EXISTS idx_artifacts_sha256
  ON artifacts(sha256);

CREATE TABLE IF NOT EXISTS change_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id TEXT NOT NULL,
  type TEXT NOT NULL,
  item_id TEXT,
  batch_id TEXT,
  at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_change_events_space_seq
  ON change_events(space_id, seq);

CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  item_id UNINDEXED,
  space_id UNINDEXED,
  title,
  why,
  goal,
  tags,
  handoff_text,
  delivery_text,
  tokenize='trigram'
);
`;

export class SqliteWorkStore implements WorkStore {
  private readonly db: DatabaseSync;
  private txDepth = 0;
  private savepointSeq = 0;

  constructor(dbPath: string, options: SqliteWorkStoreOptions = {}) {
    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
    if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new WorkError(
        "work/invalid-input",
        `busyTimeoutMs must be a non-negative integer (got ${busyTimeoutMs})`,
        { busyTimeoutMs },
      );
    }

    let db: DatabaseSync | null = null;
    try {
      const isMemory = dbPath === ":memory:";
      if (!isMemory) {
        if (existsSync(dbPath)) {
          this.preflightExistingSchemaVersion(dbPath, busyTimeoutMs);
        } else {
          mkdirSync(dirname(dbPath), { recursive: true });
        }
      }
      db = new DatabaseSync(dbPath);
      this.db = db;
      this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
      this.db.exec("PRAGMA foreign_keys = ON;");
      if (!isMemory) {
        this.db.exec("PRAGMA journal_mode = WAL;");
        this.db.exec("PRAGMA synchronous = NORMAL;");
      }
      this.runMigrations();
    } catch (error) {
      if (db !== null) {
        try {
          db.close();
        } catch {
          // Preserve the original open/migration error instead of masking it.
        }
      }
      throw wrapStorageError("open", error);
    }
  }

  private preflightExistingSchemaVersion(
    dbPath: string,
    busyTimeoutMs: number,
  ): void {
    // Probe existing databases read-only first so a future WAL-mode DB is rejected
    // before read-write open can run WAL recovery or checkpoint frames.
    const roDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      roDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
      const existingVersion = this.readSchemaVersionIfPresent(roDb);
      if (existingVersion !== null) {
        this.assertSupportedSchemaVersion(existingVersion);
      }
    } finally {
      roDb.close();
    }
  }

  private readSchemaVersionIfPresent(db: DatabaseSync): number | null {
    const table = db
      .prepare(
        "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
      )
      .get() as { present: number } | undefined;
    if (!table) {
      return null;
    }
    const row = db
      .prepare("SELECT MAX(version) AS version FROM schema_migrations")
      .get() as { version: number | null } | undefined;
    return row?.version ?? 0;
  }

  private assertSupportedSchemaVersion(currentVersion: number): void {
    if (currentVersion > SCHEMA_VERSION) {
      throw new WorkError(
        "work/storage-error",
        `Work ledger database schema version ${currentVersion} is newer than supported version ${SCHEMA_VERSION}. Refusing to downgrade or open the database; upgrade Metis or restore a backup.`,
        {
          currentVersion,
          supportedVersion: SCHEMA_VERSION,
        },
      );
    }
  }

  private runMigrations(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);

    const row = this.db
      .prepare("SELECT MAX(version) AS version FROM schema_migrations")
      .get() as { version: number | null } | undefined;
    const currentVersion = row?.version ?? 0;

    this.assertSupportedSchemaVersion(currentVersion);

    if (currentVersion < SCHEMA_VERSION) {
      this.transaction(() => {
        if (currentVersion < 1) {
          this.db.exec(MIGRATION_V1_SQL);
        }
        if (currentVersion === 1) {
          const columns = this.db
            .prepare("PRAGMA table_info(batches)")
            .all() as unknown as Array<{ name: string }>;
          if (
            !columns.some(
              (col) => col.name === "suggested_item_ids_json",
            )
          ) {
            this.db.exec(
              "ALTER TABLE batches ADD COLUMN suggested_item_ids_json TEXT;",
            );
          }
        }
        this.db
          .prepare(
            "INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?, ?)",
          )
          .run(SCHEMA_VERSION, new Date().toISOString());
      });
    }
  }

  transaction<T>(fn: () => T): T {
    const isOuter = this.txDepth === 0;
    const savepointName = isOuter ? null : `sp_work_${++this.savepointSeq}`;

    try {
      if (isOuter) {
        this.db.exec("BEGIN IMMEDIATE");
      } else {
        this.db.exec(`SAVEPOINT ${savepointName}`);
      }
      this.txDepth += 1;
    } catch (error) {
      throw wrapStorageError("begin transaction", error);
    }

    try {
      const result = fn();
      if (isOuter) {
        this.db.exec("COMMIT");
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${savepointName}`);
      }
      this.txDepth -= 1;
      return result;
    } catch (error) {
      this.txDepth -= 1;
      try {
        if (isOuter) {
          this.db.exec("ROLLBACK");
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
          this.db.exec(`RELEASE SAVEPOINT ${savepointName}`);
        }
      } catch {
        // Preserve original failure instead of masking it with rollback noise.
      }
      throw wrapStorageError("transaction", error);
    }
  }

  // ---------------------------------------------------------------------------
  // Spaces
  // ---------------------------------------------------------------------------

  getSpace(spaceId: string): Space | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM spaces WHERE id = ?")
        .get(spaceId) as SpaceRow | undefined;
      return row ? rowToSpace(row) : null;
    } catch (error) {
      throw wrapStorageError("getSpace", error);
    }
  }

  findSpaceByGitCommonDir(gitCommonDir: string): Space | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM spaces WHERE git_common_dir = ?")
        .get(gitCommonDir) as SpaceRow | undefined;
      return row ? rowToSpace(row) : null;
    } catch (error) {
      throw wrapStorageError("findSpaceByGitCommonDir", error);
    }
  }

  findSpaceByRootPath(rootPath: string): Space | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM spaces WHERE root_path = ?")
        .get(rootPath) as SpaceRow | undefined;
      return row ? rowToSpace(row) : null;
    } catch (error) {
      throw wrapStorageError("findSpaceByRootPath", error);
    }
  }

  listSpaces(): Space[] {
    try {
      const rows = this.db
        .prepare("SELECT * FROM spaces ORDER BY created_at ASC, id ASC")
        .all() as unknown as SpaceRow[];
      return rows.map(rowToSpace);
    } catch (error) {
      throw wrapStorageError("listSpaces", error);
    }
  }

  upsertSpace(space: Space): Space {
    try {
      this.db
        .prepare(
          `INSERT INTO spaces (
            id, kind, name, root_path, git_common_dir, integration_branch, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            kind = excluded.kind,
            name = excluded.name,
            root_path = excluded.root_path,
            git_common_dir = excluded.git_common_dir,
            integration_branch = excluded.integration_branch,
            updated_at = excluded.updated_at`,
        )
        .run(
          space.id,
          space.kind,
          space.name,
          space.rootPath,
          space.gitCommonDir,
          space.integrationBranch,
          space.createdAt,
          space.updatedAt,
        );
      return space;
    } catch (error) {
      throw wrapStorageError("upsertSpace", error);
    }
  }

  deleteSpace(spaceId: string): boolean {
    return this.transaction(() => {
      this.db
        .prepare("DELETE FROM items_fts WHERE space_id = ?")
        .run(spaceId);
      const result = this.db
        .prepare("DELETE FROM spaces WHERE id = ?")
        .run(spaceId);
      return Number(result.changes) > 0;
    });
  }

  // ---------------------------------------------------------------------------
  // ID Counters
  // ---------------------------------------------------------------------------

  private nextPrefixedId(prefix: string): string {
    return this.transaction(() => {
      const row = this.db
        .prepare(
          `INSERT INTO id_counters (prefix, next_value)
          VALUES (?, 1)
          ON CONFLICT(prefix) DO UPDATE SET next_value = next_value + 1
          RETURNING next_value`,
        )
        .get(prefix) as { next_value: number } | undefined;
      if (!row) {
        throw new WorkError(
          "work/storage-error",
          `Failed to allocate counter for prefix ${prefix}`,
          { prefix },
        );
      }
      return `${prefix}-${row.next_value}`;
    });
  }

  // ---------------------------------------------------------------------------
  // Items
  // ---------------------------------------------------------------------------

  nextItemId(_spaceId: string, kind: ItemKind): string {
    const prefix = kind === "goal" ? "G" : "T";
    return this.nextPrefixedId(prefix);
  }

  getItem(itemId: string): WorkItem | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM items WHERE id = ?")
        .get(itemId) as ItemRow | undefined;
      return row ? rowToItem(row) : null;
    } catch (error) {
      throw wrapStorageError("getItem", error);
    }
  }

  listItems(filter: ListItemsFilter = {}): WorkItem[] {
    try {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];

      if (filter.spaceId !== undefined) {
        clauses.push("space_id = ?");
        params.push(filter.spaceId);
      }
      if (filter.kind !== undefined) {
        clauses.push("kind = ?");
        params.push(filter.kind);
      }
      if (filter.states !== undefined) {
        if (filter.states.length === 0) {
          return [];
        }
        clauses.push(
          `state IN (${filter.states.map(() => "?").join(", ")})`,
        );
        params.push(...filter.states);
      } else if (filter.includeArchived === false) {
        clauses.push(
          `state NOT IN (${ARCHIVED_ITEM_STATES.map(() => "?").join(", ")})`,
        );
        params.push(...ARCHIVED_ITEM_STATES);
      }
      if (filter.parentId !== undefined) {
        if (filter.parentId === null) {
          clauses.push("parent_id IS NULL");
        } else {
          clauses.push("parent_id = ?");
          params.push(filter.parentId);
        }
      }
      if (filter.batchId !== undefined) {
        if (filter.batchId === null) {
          clauses.push("batch_id IS NULL");
        } else {
          clauses.push("batch_id = ?");
          params.push(filter.batchId);
        }
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.db
        .prepare(`SELECT * FROM items ${where}`)
        .all(...params) as unknown as ItemRow[];

      const items = rows.map(rowToItem);
      items.sort((a, b) => compareItemIds(a.id, b.id));
      return items;
    } catch (error) {
      throw wrapStorageError("listItems", error);
    }
  }

  putItem(item: WorkItem): WorkItem {
    return this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO items (
            id, space_id, kind, parent_id, batch_id, state,
            title, why, goal, review_policy, priority,
            refs_json, tags_json, verification_json, depends_on_json, related_to_json,
            plan_json, lease_json, state_reason,
            created_by, created_at, updated_at, completed_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?, ?
          )
          ON CONFLICT(id) DO UPDATE SET
            space_id = excluded.space_id,
            kind = excluded.kind,
            parent_id = excluded.parent_id,
            batch_id = excluded.batch_id,
            state = excluded.state,
            title = excluded.title,
            why = excluded.why,
            goal = excluded.goal,
            review_policy = excluded.review_policy,
            priority = excluded.priority,
            refs_json = excluded.refs_json,
            tags_json = excluded.tags_json,
            verification_json = excluded.verification_json,
            depends_on_json = excluded.depends_on_json,
            related_to_json = excluded.related_to_json,
            plan_json = excluded.plan_json,
            lease_json = excluded.lease_json,
            state_reason = excluded.state_reason,
            created_by = excluded.created_by,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            completed_at = excluded.completed_at`,
        )
        .run(
          item.id,
          item.spaceId,
          item.kind,
          item.parentId,
          item.batchId,
          item.state,
          item.intent.title,
          item.intent.why,
          item.intent.goal,
          item.intent.reviewPolicy,
          item.intent.priority ?? null,
          JSON.stringify(item.intent.refs),
          JSON.stringify(item.intent.tags),
          JSON.stringify(item.verification),
          JSON.stringify(item.dependsOn),
          JSON.stringify(item.relatedTo),
          item.plan === null ? null : JSON.stringify(item.plan),
          item.lease === null ? null : JSON.stringify(item.lease),
          item.stateReason,
          item.createdBy,
          item.createdAt,
          item.updatedAt,
          item.completedAt,
        );
      this.refreshFtsIndex(item.id);
      return item;
    });
  }

  deleteItem(itemId: string): boolean {
    return this.transaction(() => {
      this.db
        .prepare("DELETE FROM items_fts WHERE item_id = ?")
        .run(itemId);
      const result = this.db
        .prepare("DELETE FROM items WHERE id = ?")
        .run(itemId);
      return Number(result.changes) > 0;
    });
  }

  // ---------------------------------------------------------------------------
  // Batches
  // ---------------------------------------------------------------------------

  nextBatchId(_spaceId: string): string {
    return this.nextPrefixedId("B");
  }

  getBatch(batchId: string): WorkBatch | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM batches WHERE id = ?")
        .get(batchId) as BatchRow | undefined;
      return row ? rowToBatch(row) : null;
    } catch (error) {
      throw wrapStorageError("getBatch", error);
    }
  }

  listBatches(filter: ListBatchesFilter = {}): WorkBatch[] {
    try {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];

      if (filter.spaceId !== undefined) {
        clauses.push("space_id = ?");
        params.push(filter.spaceId);
      }
      if (filter.states !== undefined) {
        if (filter.states.length === 0) {
          return [];
        }
        clauses.push(
          `state IN (${filter.states.map(() => "?").join(", ")})`,
        );
        params.push(...filter.states);
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.db
        .prepare(`SELECT * FROM batches ${where}`)
        .all(...params) as unknown as BatchRow[];

      const batches = rows.map(rowToBatch);
      batches.sort((a, b) => compareItemIds(a.id, b.id));
      return batches;
    } catch (error) {
      throw wrapStorageError("listBatches", error);
    }
  }

  putBatch(batch: WorkBatch): WorkBatch {
    try {
      const suggestedItemIdsJson = batch.suggestedItemIds !== undefined
          && batch.suggestedItemIds.length > 0
        ? JSON.stringify(batch.suggestedItemIds)
        : null;
      this.db
        .prepare(
          `INSERT INTO batches (
            id, space_id, title, rationale, shared_approach, state, suggested_item_ids_json, proposed_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            space_id = excluded.space_id,
            title = excluded.title,
            rationale = excluded.rationale,
            shared_approach = excluded.shared_approach,
            state = excluded.state,
            suggested_item_ids_json = excluded.suggested_item_ids_json,
            proposed_by = excluded.proposed_by,
            updated_at = excluded.updated_at`,
        )
        .run(
          batch.id,
          batch.spaceId,
          batch.title,
          batch.rationale,
          batch.sharedApproach,
          batch.state,
          suggestedItemIdsJson,
          batch.proposedBy,
          batch.createdAt,
          batch.updatedAt,
        );
      return batch;
    } catch (error) {
      throw wrapStorageError("putBatch", error);
    }
  }

  deleteBatch(batchId: string): boolean {
    try {
      const result = this.db
        .prepare("DELETE FROM batches WHERE id = ?")
        .run(batchId);
      return Number(result.changes) > 0;
    } catch (error) {
      throw wrapStorageError("deleteBatch", error);
    }
  }

  // ---------------------------------------------------------------------------
  // Handoffs
  // ---------------------------------------------------------------------------

  appendHandoff(entry: HandoffEntry): HandoffEntry {
    return this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO handoffs (
            id, item_id, kind, actor, session_id, summary,
            decisions_json, pitfalls_json, next_step, changed_paths_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          entry.id,
          entry.itemId,
          entry.kind,
          entry.actor,
          entry.sessionId,
          entry.summary,
          JSON.stringify(entry.decisions),
          JSON.stringify(entry.pitfalls),
          entry.nextStep,
          JSON.stringify(entry.changedPaths),
          entry.createdAt,
        );
      this.refreshFtsIndex(entry.itemId);
      return entry;
    });
  }

  listHandoffs(itemId: string, limit?: number): HandoffEntry[] {
    try {
      const sql = isPositiveLimit(limit)
        ? "SELECT * FROM handoffs WHERE item_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?"
        : "SELECT * FROM handoffs WHERE item_id = ? ORDER BY created_at DESC, rowid DESC";
      const rows = (isPositiveLimit(limit)
        ? this.db.prepare(sql).all(itemId, Math.floor(limit))
        : this.db.prepare(sql).all(itemId)) as unknown as HandoffRow[];
      return rows.map(rowToHandoff);
    } catch (error) {
      throw wrapStorageError("listHandoffs", error);
    }
  }

  getLatestHandoff(itemId: string): HandoffEntry | null {
    const entries = this.listHandoffs(itemId, 1);
    return entries[0] ?? null;
  }

  // ---------------------------------------------------------------------------
  // Deliveries
  // ---------------------------------------------------------------------------

  createDelivery(record: DeliveryRecord): DeliveryRecord {
    return this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO deliveries (
            id, item_id, attempt, actor, session_id, summary, how_to_experience,
            artifact_ids_json, verification_json, status, review_note, reviewed_by,
            created_at, finalized_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.id,
          record.itemId,
          record.attempt,
          record.actor,
          record.sessionId,
          record.summary,
          record.howToExperience,
          JSON.stringify(record.artifactIds),
          record.verification === null
            ? null
            : JSON.stringify(record.verification),
          record.status,
          record.reviewNote,
          record.reviewedBy,
          record.createdAt,
          record.finalizedAt,
        );
      this.refreshFtsIndex(record.itemId);
      return record;
    });
  }

  updateDelivery(record: DeliveryRecord): DeliveryRecord {
    return this.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE deliveries SET
            attempt = ?,
            actor = ?,
            session_id = ?,
            summary = ?,
            how_to_experience = ?,
            artifact_ids_json = ?,
            verification_json = ?,
            status = ?,
            review_note = ?,
            reviewed_by = ?,
            created_at = ?,
            finalized_at = ?
          WHERE id = ?`,
        )
        .run(
          record.attempt,
          record.actor,
          record.sessionId,
          record.summary,
          record.howToExperience,
          JSON.stringify(record.artifactIds),
          record.verification === null
            ? null
            : JSON.stringify(record.verification),
          record.status,
          record.reviewNote,
          record.reviewedBy,
          record.createdAt,
          record.finalizedAt,
          record.id,
        );
      if (Number(result.changes) === 0) {
        throw new WorkError(
          "work/not-found",
          `Delivery ${record.id} does not exist`,
          { deliveryId: record.id },
        );
      }
      this.refreshFtsIndex(record.itemId);
      return record;
    });
  }

  getDelivery(deliveryId: string): DeliveryRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM deliveries WHERE id = ?")
        .get(deliveryId) as DeliveryRow | undefined;
      return row ? rowToDelivery(row) : null;
    } catch (error) {
      throw wrapStorageError("getDelivery", error);
    }
  }

  listDeliveries(itemId: string): DeliveryRecord[] {
    try {
      const rows = this.db
        .prepare(
          "SELECT * FROM deliveries WHERE item_id = ? ORDER BY attempt DESC, created_at DESC, rowid DESC",
        )
        .all(itemId) as unknown as DeliveryRow[];
      return rows.map(rowToDelivery);
    } catch (error) {
      throw wrapStorageError("listDeliveries", error);
    }
  }

  listDeliveriesByStatus(status: DeliveryStatus): DeliveryRecord[] {
    try {
      const rows = this.db
        .prepare(
          "SELECT * FROM deliveries WHERE status = ? ORDER BY created_at ASC, rowid ASC",
        )
        .all(status) as unknown as DeliveryRow[];
      return rows.map(rowToDelivery);
    } catch (error) {
      throw wrapStorageError("listDeliveriesByStatus", error);
    }
  }

  getLatestDelivery(itemId: string): DeliveryRecord | null {
    try {
      const row = this.db
        .prepare(
          "SELECT * FROM deliveries WHERE item_id = ? ORDER BY attempt DESC, created_at DESC, rowid DESC LIMIT 1",
        )
        .get(itemId) as DeliveryRow | undefined;
      return row ? rowToDelivery(row) : null;
    } catch (error) {
      throw wrapStorageError("getLatestDelivery", error);
    }
  }

  // ---------------------------------------------------------------------------
  // Artifacts metadata
  // ---------------------------------------------------------------------------

  recordArtifact(record: ArtifactRecord): ArtifactRecord {
    try {
      this.db
        .prepare(
          `INSERT INTO artifacts (
            id, item_id, delivery_id, name, mime_type, size_bytes, sha256, source_path, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            item_id = excluded.item_id,
            delivery_id = excluded.delivery_id,
            name = excluded.name,
            mime_type = excluded.mime_type,
            size_bytes = excluded.size_bytes,
            sha256 = excluded.sha256,
            source_path = excluded.source_path,
            created_at = excluded.created_at`,
        )
        .run(
          record.id,
          record.itemId,
          record.deliveryId,
          record.name,
          record.mimeType,
          record.sizeBytes,
          record.sha256,
          record.sourcePath,
          record.createdAt,
        );
      return record;
    } catch (error) {
      throw wrapStorageError("recordArtifact", error);
    }
  }

  getArtifact(artifactId: string): ArtifactRecord | null {
    try {
      const row = this.db
        .prepare("SELECT * FROM artifacts WHERE id = ?")
        .get(artifactId) as ArtifactRow | undefined;
      return row ? rowToArtifact(row) : null;
    } catch (error) {
      throw wrapStorageError("getArtifact", error);
    }
  }

  listArtifacts(filter: ListArtifactsFilter = {}): ArtifactRecord[] {
    try {
      const clauses: string[] = [];
      const params: SQLInputValue[] = [];

      if (filter.itemId !== undefined) {
        clauses.push("item_id = ?");
        params.push(filter.itemId);
      }
      if (filter.deliveryId !== undefined) {
        clauses.push("delivery_id = ?");
        params.push(filter.deliveryId);
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = this.db
        .prepare(
          `SELECT * FROM artifacts ${where} ORDER BY created_at ASC, id ASC`,
        )
        .all(...params) as unknown as ArtifactRow[];
      return rows.map(rowToArtifact);
    } catch (error) {
      throw wrapStorageError("listArtifacts", error);
    }
  }

  listReferencedArtifactSha256s(): Set<string> {
    try {
      const referenced = new Set<string>();
      const artifactRows = this.db
        .prepare("SELECT DISTINCT sha256 FROM artifacts")
        .all() as unknown as Array<{ sha256: string }>;
      for (const row of artifactRows) {
        referenced.add(row.sha256);
      }

      const deliveryRows = this.db
        .prepare(
          "SELECT verification_json FROM deliveries WHERE verification_json IS NOT NULL",
        )
        .all() as unknown as Array<{ verification_json: string }>;
      for (const row of deliveryRows) {
        const verification = parseJson<VerificationResult>(
          row.verification_json,
          "deliveries.verification_json",
        );
        if (verification.outputSha256 !== null) {
          referenced.add(verification.outputSha256);
        }
      }

      return referenced;
    } catch (error) {
      throw wrapStorageError("listReferencedArtifactSha256s", error);
    }
  }

  deleteArtifact(artifactId: string): boolean {
    try {
      const result = this.db
        .prepare("DELETE FROM artifacts WHERE id = ?")
        .run(artifactId);
      return Number(result.changes) > 0;
    } catch (error) {
      throw wrapStorageError("deleteArtifact", error);
    }
  }

  // ---------------------------------------------------------------------------
  // Change events
  // ---------------------------------------------------------------------------

  appendEvent(event: Omit<WorkChangeEvent, "seq">): WorkChangeEvent {
    try {
      const result = this.db
        .prepare(
          `INSERT INTO change_events (space_id, type, item_id, batch_id, at)
          VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          event.spaceId,
          event.type,
          event.itemId ?? null,
          event.batchId ?? null,
          event.at,
        );
      const seq = Number(result.lastInsertRowid);
      const recorded: WorkChangeEvent = {
        seq,
        spaceId: event.spaceId,
        type: event.type,
        at: event.at,
      };
      if (event.itemId !== undefined) {
        recorded.itemId = event.itemId;
      }
      if (event.batchId !== undefined) {
        recorded.batchId = event.batchId;
      }
      return recorded;
    } catch (error) {
      throw wrapStorageError("appendEvent", error);
    }
  }

  listEventsAfter(
    afterSeq: number,
    spaceId?: string,
    limit?: number,
  ): WorkChangeEvent[] {
    try {
      const clauses: string[] = ["seq > ?"];
      const params: SQLInputValue[] = [afterSeq];

      if (spaceId !== undefined) {
        clauses.push("space_id = ?");
        params.push(spaceId);
      }

      let sql = `SELECT * FROM change_events WHERE ${clauses.join(" AND ")} ORDER BY seq ASC`;
      if (isPositiveLimit(limit)) {
        sql += " LIMIT ?";
        params.push(Math.floor(limit));
      }

      const rows = this.db
        .prepare(sql)
        .all(...params) as unknown as EventRow[];
      return rows.map(rowToEvent);
    } catch (error) {
      throw wrapStorageError("listEventsAfter", error);
    }
  }

  latestEventSeq(): number {
    try {
      const row = this.db
        .prepare("SELECT MAX(seq) AS max_seq FROM change_events")
        .get() as { max_seq: number | null } | undefined;
      return row?.max_seq ?? 0;
    } catch (error) {
      throw wrapStorageError("latestEventSeq", error);
    }
  }

  // ---------------------------------------------------------------------------
  // FTS5 indexing & SearchProvider
  // ---------------------------------------------------------------------------

  private refreshFtsIndex(itemId: string): void {
    this.db.prepare("DELETE FROM items_fts WHERE item_id = ?").run(itemId);

    const itemRow = this.db
      .prepare("SELECT * FROM items WHERE id = ?")
      .get(itemId) as ItemRow | undefined;
    if (!itemRow) {
      return;
    }
    const item = rowToItem(itemRow);

    const handoffs = this.listHandoffs(itemId);
    const handoffParts: string[] = [];
    const handoffBody = formatHandoffsText(handoffs);
    if (handoffBody.length > 0) {
      handoffParts.push(handoffBody);
    }
    const planText = formatPlanText(item.plan);
    if (planText.length > 0) {
      handoffParts.push(planText);
    }

    const deliveries = this.listDeliveries(itemId);
    const deliveryParts: string[] = [];
    for (const d of deliveries) {
      deliveryParts.push(d.summary);
      if (d.howToExperience.length > 0) {
        deliveryParts.push(d.howToExperience);
      }
      if (d.reviewNote !== null && d.reviewNote.length > 0) {
        deliveryParts.push(d.reviewNote);
      }
    }

    this.db
      .prepare(
        `INSERT INTO items_fts (
          item_id, space_id, title, why, goal, tags, handoff_text, delivery_text
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        item.id,
        item.spaceId,
        item.intent.title,
        item.intent.why,
        item.intent.goal,
        item.intent.tags.join(" "),
        handoffParts.join("\n"),
        deliveryParts.join("\n"),
      );
  }

  search(query: SearchQuery): SearchHit[] {
    try {
      const trimmed = query.query.trim();
      if (trimmed.length === 0) {
        return [];
      }

      const limit = isPositiveLimit(query.limit)
        ? Math.floor(query.limit)
        : DEFAULT_SEARCH_LIMIT;
      if (limit === 0) {
        return [];
      }

      if (query.states !== undefined && query.states.length === 0) {
        return [];
      }

      const candidateIds: string[] = [];
      const seenIds = new Set<string>();
      const ftsDocs = new Map<string, FtsDocRow>();

      const addCandidate = (id: string, doc?: FtsDocRow): void => {
        if (!seenIds.has(id)) {
          seenIds.add(id);
          candidateIds.push(id);
        }
        if (doc !== undefined) {
          ftsDocs.set(id, doc);
        }
      };

      const requiredTags = query.tags
        ?.map((t) => t.trim())
        .filter((t) => t.length > 0);
      const candidateLimit = requiredTags !== undefined && requiredTags.length > 0
        ? Math.max(limit * 10, 500)
        : limit * 2;

      const filterBuild = this.buildItemFilterSql("i", query);

      // Direct exact or prefix ID lookup (e.g. searching "T-12" or "G-3").
      const idMatches = this.searchByItemIdPrefix(
        trimmed,
        filterBuild.clauses,
        filterBuild.params,
        candidateLimit,
      );
      for (const id of idMatches) {
        addCandidate(id);
      }

      // Trigram FTS5 requires every token to be at least 3 characters; fall back
      // to escaped LIKE substring search for shorter queries or FTS syntax errors.
      const tokens = trimmed.split(/\s+/).filter((t) => t.length > 0);
      const canUseTrigramFts = trimmed.length >= 3
        && tokens.every((token) => token.length >= 3);

      let ftsSucceeded = false;
      if (canUseTrigramFts) {
        try {
          const rows = this.searchWithFts5(
            trimmed,
            filterBuild.clauses,
            filterBuild.params,
            candidateLimit,
          );
          for (const row of rows) {
            addCandidate(row.item_id, row);
          }
          ftsSucceeded = true;
        } catch {
          ftsSucceeded = false;
        }
      }

      if (!ftsSucceeded) {
        const rows = this.searchWithLikeFallback(
          trimmed,
          filterBuild.clauses,
          filterBuild.params,
          candidateLimit,
        );
        for (const row of rows) {
          addCandidate(row.item_id, row);
        }
      }

      if (candidateIds.length === 0) {
        return [];
      }

      // Load space items for dependency/child projections on matching items.
      const itemsBySpaceCache = new Map<string, Map<string, WorkItem>>();
      const getSpaceItemsMap = (
        spaceId: string,
      ): Map<string, WorkItem> => {
        let map = itemsBySpaceCache.get(spaceId);
        if (!map) {
          map = new Map<string, WorkItem>();
          for (const spaceItem of this.listItems({ spaceId })) {
            map.set(spaceItem.id, spaceItem);
          }
          itemsBySpaceCache.set(spaceId, map);
        }
        return map;
      };

      const hits: SearchHit[] = [];
      for (const itemId of candidateIds) {
        if (hits.length >= limit) {
          break;
        }
        const item = this.getItem(itemId);
        if (!item) {
          continue;
        }
        if (requiredTags !== undefined && requiredTags.length > 0) {
          const tagSet = new Set(item.intent.tags);
          if (!requiredTags.every((tag) => tagSet.has(tag))) {
            continue;
          }
        }

        const doc = ftsDocs.get(itemId) ?? this.getFtsDoc(itemId);
        const handoffText = formatHandoffsText(
          this.listHandoffs(itemId),
        );
        const deliveryText = doc?.delivery_text ?? "";
        const { matchedIn, snippet } = collectMatchFieldsAndSnippet(
          item,
          handoffText,
          deliveryText,
          trimmed,
        );
        const spaceItems = getSpaceItemsMap(item.spaceId);
        const itemView = this.buildItemView(item, spaceItems);
        hits.push({ item: itemView, snippet, matchedIn });
      }

      return hits;
    } catch (error) {
      throw wrapStorageError("search", error);
    }
  }

  private buildItemFilterSql(
    alias: string,
    query: SearchQuery,
  ): { clauses: string[]; params: SQLInputValue[] } {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (query.spaceId !== undefined) {
      clauses.push(`${alias}.space_id = ?`);
      params.push(query.spaceId);
    }
    if (query.states !== undefined && query.states.length > 0) {
      clauses.push(
        `${alias}.state IN (${query.states.map(() => "?").join(", ")})`,
      );
      params.push(...query.states);
    }
    if (query.createdAfter !== undefined) {
      clauses.push(`${alias}.created_at >= ?`);
      params.push(query.createdAfter);
    }
    if (query.createdBefore !== undefined) {
      clauses.push(`${alias}.created_at <= ?`);
      params.push(query.createdBefore);
    }

    return { clauses, params };
  }

  private searchByItemIdPrefix(
    trimmed: string,
    filterClauses: readonly string[],
    filterParams: readonly SQLInputValue[],
    limit: number,
  ): string[] {
    const pattern = `${escapeLikePattern(trimmed)}%`;
    const clauses = [
      "(UPPER(i.id) = UPPER(?) OR UPPER(i.id) LIKE UPPER(?) ESCAPE '\\')",
      ...filterClauses,
    ];
    const rows = this.db
      .prepare(
        `SELECT i.id FROM items i
        WHERE ${clauses.join(" AND ")}
        ORDER BY CASE WHEN UPPER(i.id) = UPPER(?) THEN 0 ELSE 1 END, i.id ASC
        LIMIT ?`,
      )
      .all(
        trimmed,
        pattern,
        ...filterParams,
        trimmed,
        limit,
      ) as unknown as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  private searchWithFts5(
    trimmed: string,
    filterClauses: readonly string[],
    filterParams: readonly SQLInputValue[],
    limit: number,
  ): FtsDocRow[] {
    const matchExpr = buildFtsMatchExpression(trimmed);
    const clauses = ["items_fts MATCH ?", ...filterClauses];
    const params: SQLInputValue[] = [matchExpr, ...filterParams, limit];
    return this.db
      .prepare(
        `SELECT
          f.item_id,
          f.title,
          f.why,
          f.goal,
          f.tags,
          f.handoff_text,
          f.delivery_text
        FROM items_fts f
        JOIN items i ON i.id = f.item_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY bm25(items_fts) ASC, i.updated_at DESC
        LIMIT ?`,
      )
      .all(...params) as unknown as FtsDocRow[];
  }

  private searchWithLikeFallback(
    trimmed: string,
    filterClauses: readonly string[],
    filterParams: readonly SQLInputValue[],
    limit: number,
  ): FtsDocRow[] {
    const tokens = trimmed.split(/\s+/).filter((t) => t.length > 0);
    const likeClauses: string[] = [];
    const likeParams: SQLInputValue[] = [];

    for (const token of tokens) {
      const pattern = `%${escapeLikePattern(token)}%`;
      likeClauses.push(
        `(
          f.title LIKE ? ESCAPE '\\' OR
          f.why LIKE ? ESCAPE '\\' OR
          f.goal LIKE ? ESCAPE '\\' OR
          f.tags LIKE ? ESCAPE '\\' OR
          f.handoff_text LIKE ? ESCAPE '\\' OR
          f.delivery_text LIKE ? ESCAPE '\\'
        )`,
      );
      likeParams.push(
        pattern,
        pattern,
        pattern,
        pattern,
        pattern,
        pattern,
      );
    }

    const allClauses = [...likeClauses, ...filterClauses];
    const params: SQLInputValue[] = [...likeParams, ...filterParams, limit];
    return this.db
      .prepare(
        `SELECT
          f.item_id,
          f.title,
          f.why,
          f.goal,
          f.tags,
          f.handoff_text,
          f.delivery_text
        FROM items_fts f
        JOIN items i ON i.id = f.item_id
        WHERE ${allClauses.join(" AND ")}
        ORDER BY i.updated_at DESC, i.id ASC
        LIMIT ?`,
      )
      .all(...params) as unknown as FtsDocRow[];
  }

  private getFtsDoc(itemId: string): FtsDocRow | null {
    const row = this.db
      .prepare(
        `SELECT item_id, title, why, goal, tags, handoff_text, delivery_text
        FROM items_fts
        WHERE item_id = ?`,
      )
      .get(itemId) as FtsDocRow | undefined;
    return row ?? null;
  }

  private buildItemView(
    item: WorkItem,
    spaceItems: ReadonlyMap<string, WorkItem>,
  ) {
    const blockedBy = computeBlockedBy(spaceItems, item);
    let childSummary: ChildSummary | null = null;
    if (item.kind === "goal") {
      let total = 0;
      let done = 0;
      for (const candidate of spaceItems.values()) {
        if (
          candidate.parentId === item.id
          && candidate.state !== "dropped"
        ) {
          total += 1;
          if (candidate.state === "done") {
            done += 1;
          }
        }
      }
      childSummary = { total, done };
    }

    return {
      ...item,
      blocked: blockedBy.length > 0,
      blockedBy,
      childSummary,
      latestHandoff: this.getLatestHandoff(item.id),
      latestDelivery: this.getLatestDelivery(item.id),
    };
  }

  close(): void {
    try {
      this.db.close();
    } catch (error) {
      throw wrapStorageError("close", error);
    }
  }
}
