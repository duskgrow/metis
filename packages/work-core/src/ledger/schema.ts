export const SCHEMA_VERSION = 5

export const SCHEMA_V1_SQL = `
-- ============================================================================
-- Metis Work OS Kernel Ledger Schema v1 (SQLite WAL + FTS5 trigram)
-- ============================================================================

CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

-- 1. Workspace mount registry (decoupled from Work, supports delayed mount/unmount)
CREATE TABLE IF NOT EXISTS workspace_mounts (
  id          TEXT PRIMARY KEY,
  driver      TEXT NOT NULL CHECK (driver IN ('null', 'folder', 'git', 'svn_rbt')),
  root_path   TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL,
  UNIQUE (driver, root_path)
);

-- 2. Work table (domain-agnostic thin intent pointer)
CREATE TABLE IF NOT EXISTS works (
  id                 TEXT PRIMARY KEY,
  title              TEXT NOT NULL,
  summary            TEXT NOT NULL DEFAULT '',
  living_spec        TEXT NOT NULL DEFAULT '',
  status             TEXT NOT NULL DEFAULT 'shaping'
                     CHECK (status IN (
                       'shaping','plan_review','ready','active','blocked',
                       'review','done','superseded','composted'
                     )),
  cadence            TEXT NOT NULL DEFAULT 'once'
                     CHECK (cadence IN ('once','recurring','decaying')),
  cadence_state_json TEXT NOT NULL DEFAULT '{}',
  autonomy           TEXT NOT NULL DEFAULT 'observe'
                     CHECK (autonomy IN ('off','observe','auto')),
  prototype_mode     INTEGER NOT NULL DEFAULT 0 CHECK (prototype_mode IN (0, 1)),
  workspace_mount_id TEXT REFERENCES workspace_mounts(id) ON DELETE SET NULL,
  project_key        TEXT,
  acceptance_json    TEXT NOT NULL DEFAULT '[]',
  anchors_json       TEXT NOT NULL DEFAULT '[]',
  traits_json        TEXT NOT NULL DEFAULT '{}',
  priority_score     REAL NOT NULL DEFAULT 50.0,
  ttl_at             TEXT,
  revision           INTEGER NOT NULL DEFAULT 1,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_works_status_prio ON works(status, priority_score DESC);
CREATE INDEX IF NOT EXISTS idx_works_project     ON works(project_key, status);
CREATE INDEX IF NOT EXISTS idx_works_cadence     ON works(cadence, status);
CREATE INDEX IF NOT EXISTS idx_works_ttl         ON works(ttl_at) WHERE ttl_at IS NOT NULL;

-- 3. Directed typed edges (cross-project, cross-workspace)
CREATE TABLE IF NOT EXISTS work_edges (
  from_id    TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  to_id      TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN (
               'parent_of','blocks','supersedes',
               'contradicts','discovered_from','relates_to'
             )),
  reason     TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  PRIMARY KEY (from_id, to_id, kind),
  CHECK (from_id <> to_id)
);

CREATE INDEX IF NOT EXISTS idx_edges_to_kind   ON work_edges(to_id, kind);
CREATE INDEX IF NOT EXISTS idx_edges_kind_from ON work_edges(kind, from_id);

-- 4. Ephemeral Runs
CREATE TABLE IF NOT EXISTS runs (
  id                TEXT PRIMARY KEY,
  work_id           TEXT REFERENCES works(id) ON DELETE SET NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('execute','ask','audit','router','hygiene')),
  executor_id       TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'queued'
                    CHECK (status IN (
                      'queued','running','paused','parked',
                      'completed','failed','cancelled','rotated'
                    )),
  inputs_delivered  INTEGER NOT NULL DEFAULT 0,
  inputs_read       INTEGER NOT NULL DEFAULT 0,
  spawns_used       INTEGER NOT NULL DEFAULT 0,
  context_watermark REAL NOT NULL DEFAULT 0.0
                    CHECK (context_watermark >= 0.0 AND context_watermark <= 1.0),
  summary           TEXT NOT NULL DEFAULT '',
  started_at        TEXT NOT NULL,
  ended_at          TEXT,
  CHECK (work_id IS NOT NULL OR kind IN ('router', 'hygiene'))
);

CREATE INDEX IF NOT EXISTS idx_runs_work_status ON runs(work_id, status);
CREATE INDEX IF NOT EXISTS idx_runs_kind_status ON runs(kind, status);

-- 5. Artifacts (L1/L2 inline for 0ms read, L3 raw payload in CAS)
CREATE TABLE IF NOT EXISTS artifacts (
  id               TEXT PRIMARY KEY,
  work_id          TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  run_id           TEXT REFERENCES runs(id) ON DELETE SET NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('diff','decision','lesson','spec','proof','digest','note')),
  title            TEXT NOT NULL,
  content_hash     TEXT NOT NULL,
  dep_anchors_json TEXT NOT NULL DEFAULT '[]',
  freshness        TEXT NOT NULL DEFAULT 'fresh'
                   CHECK (freshness IN ('fresh','stale','superseded')),
  l1_summary       TEXT NOT NULL DEFAULT '',
  l2_detail_json   TEXT NOT NULL DEFAULT '{}',
  created_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_artifacts_work_kind ON artifacts(work_id, kind, freshness);
CREATE INDEX IF NOT EXISTS idx_artifacts_hash      ON artifacts(content_hash);

-- 6. Append-only immutable Event log
CREATE TABLE IF NOT EXISTS events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT NOT NULL UNIQUE,
  ts           TEXT NOT NULL,
  work_id      TEXT,
  run_id       TEXT,
  actor        TEXT NOT NULL,
  type         TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_events_work_seq ON events(work_id, seq);
CREATE INDEX IF NOT EXISTS idx_events_type_seq ON events(type, seq);

CREATE TRIGGER IF NOT EXISTS trg_events_no_update BEFORE UPDATE ON events BEGIN
  SELECT RAISE(ABORT, 'events table is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_events_no_delete BEFORE DELETE ON events BEGIN
  SELECT RAISE(ABORT, 'events table is append-only');
END;

-- 7. Transactional idempotent Outbox
CREATE TABLE IF NOT EXISTS outbox (
  id            TEXT PRIMARY KEY,
  event_seq     INTEGER NOT NULL REFERENCES events(seq),
  target        TEXT NOT NULL,
  payload_json  TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','processing','delivered','dead')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT NOT NULL,
  UNIQUE (event_seq, target)
);

CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox(status, next_retry_at);

-- 8. Direct thread routing subscriptions
CREATE TABLE IF NOT EXISTS subscriptions (
  id         TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  thread_key TEXT NOT NULL,
  work_id    TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  run_id     TEXT REFERENCES runs(id) ON DELETE SET NULL,
  mode       TEXT NOT NULL DEFAULT 'direct'
             CHECK (mode IN ('direct','ask_only','review_sync')),
  active     INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (channel_id, thread_key)
);

CREATE INDEX IF NOT EXISTS idx_subs_work_active ON subscriptions(work_id, active);

-- 9. FTS5 virtual tables (built-in trigram tokenizer)
CREATE VIRTUAL TABLE IF NOT EXISTS works_fts USING fts5(
  title, summary, living_spec,
  content='works', content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS trg_works_fts_ai AFTER INSERT ON works BEGIN
  INSERT INTO works_fts(rowid, title, summary, living_spec)
  VALUES (new.rowid, new.title, new.summary, new.living_spec);
END;

CREATE TRIGGER IF NOT EXISTS trg_works_fts_ad AFTER DELETE ON works BEGIN
  INSERT INTO works_fts(works_fts, rowid, title, summary, living_spec)
  VALUES ('delete', old.rowid, old.title, old.summary, old.living_spec);
END;

CREATE TRIGGER IF NOT EXISTS trg_works_fts_au AFTER UPDATE OF title, summary, living_spec ON works BEGIN
  INSERT INTO works_fts(works_fts, rowid, title, summary, living_spec)
  VALUES ('delete', old.rowid, old.title, old.summary, old.living_spec);
  INSERT INTO works_fts(rowid, title, summary, living_spec)
  VALUES (new.rowid, new.title, new.summary, new.living_spec);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS artifacts_fts USING fts5(
  title, l1_summary, l2_detail_json,
  content='artifacts', content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS trg_artifacts_fts_ai AFTER INSERT ON artifacts BEGIN
  INSERT INTO artifacts_fts(rowid, title, l1_summary, l2_detail_json)
  VALUES (new.rowid, new.title, new.l1_summary, new.l2_detail_json);
END;

CREATE TRIGGER IF NOT EXISTS trg_artifacts_fts_ad AFTER DELETE ON artifacts BEGIN
  INSERT INTO artifacts_fts(artifacts_fts, rowid, title, l1_summary, l2_detail_json)
  VALUES ('delete', old.rowid, old.title, old.l1_summary, old.l2_detail_json);
END;

CREATE TRIGGER IF NOT EXISTS trg_artifacts_fts_au AFTER UPDATE OF title, l1_summary, l2_detail_json ON artifacts BEGIN
  INSERT INTO artifacts_fts(artifacts_fts, rowid, title, l1_summary, l2_detail_json)
  VALUES ('delete', old.rowid, old.title, old.l1_summary, old.l2_detail_json);
  INSERT INTO artifacts_fts(rowid, title, l1_summary, l2_detail_json)
  VALUES (new.rowid, new.title, new.l1_summary, new.l2_detail_json);
END;
`

export const SCHEMA_V3_SQL = `
-- ============================================================================
-- Metis Work OS Kernel Ledger Schema v3
-- Single-jump clean cutover: drop legacy Chief v1 objects + create Sidecar Ask tables
-- ============================================================================

DROP TRIGGER IF EXISTS trg_chief_messages_fts_ai;
DROP TRIGGER IF EXISTS trg_chief_messages_fts_ad;
DROP TRIGGER IF EXISTS trg_chief_messages_fts_au;
DROP TABLE IF EXISTS chief_messages_fts;
DROP TABLE IF EXISTS chief_messages;
DROP TABLE IF EXISTS chief_rollovers;
DROP TABLE IF EXISTS chief_threads;

CREATE TABLE IF NOT EXISTS sidecar_threads (
  id               TEXT PRIMARY KEY,
  title            TEXT NOT NULL,
  model_label      TEXT,
  viewport_json    TEXT NOT NULL DEFAULT '{}',
  promoted_work_id TEXT REFERENCES works(id) ON DELETE SET NULL,
  message_count    INTEGER NOT NULL DEFAULT 0 CHECK (message_count >= 0),
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sidecar_threads_updated
  ON sidecar_threads(updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS sidecar_messages (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL UNIQUE,
  thread_id  TEXT NOT NULL REFERENCES sidecar_threads(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content_md TEXT NOT NULL DEFAULT '',
  meta_json  TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sidecar_messages_thread_seq
  ON sidecar_messages(thread_id, seq ASC);
`

export const SCHEMA_V4_SQL = `
-- ============================================================================
-- Metis Work OS Kernel Ledger Schema v4
-- Additive migration: VCS-agnostic execution_leases (1:N), runs/works/work_edges/artifacts v4 columns
-- ============================================================================

CREATE TABLE IF NOT EXISTS execution_leases (
  id             TEXT PRIMARY KEY,
  mount_id       TEXT NOT NULL REFERENCES workspace_mounts(id) ON DELETE CASCADE,
  work_id        TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  run_id         TEXT REFERENCES runs(id) ON DELETE SET NULL,
  checkout_path  TEXT NOT NULL,
  isolation_kind TEXT NOT NULL CHECK (isolation_kind IN ('none', 'git_worktree', 'vcs_checkout', 'copy_on_write')),
  access         TEXT NOT NULL CHECK (access IN ('read_only', 'read_write')),
  status         TEXT NOT NULL CHECK (status IN ('active', 'released', 'orphaned')),
  base_ref       TEXT,
  ref_name       TEXT,
  metadata_json  TEXT NOT NULL DEFAULT '{}',
  created_at     TEXT NOT NULL,
  released_at    TEXT
);

CREATE INDEX IF NOT EXISTS idx_execution_leases_work_status
  ON execution_leases(work_id, status);

CREATE INDEX IF NOT EXISTS idx_execution_leases_mount_status
  ON execution_leases(mount_id, status);
`

export const SCHEMA_V4_ARTIFACTS_REBUILD_SQL = `
DROP TRIGGER IF EXISTS trg_artifacts_fts_ai;
DROP TRIGGER IF EXISTS trg_artifacts_fts_ad;
DROP TRIGGER IF EXISTS trg_artifacts_fts_au;
DROP TABLE IF EXISTS artifacts_fts;

CREATE TABLE artifacts_v4 (
  id               TEXT PRIMARY KEY,
  work_id          TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  run_id           TEXT REFERENCES runs(id) ON DELETE SET NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('diff','decision','lesson','spec','proof','digest','note','review','media')),
  title            TEXT NOT NULL,
  content_hash     TEXT NOT NULL,
  dep_anchors_json TEXT NOT NULL DEFAULT '[]',
  freshness        TEXT NOT NULL DEFAULT 'fresh'
                   CHECK (freshness IN ('fresh','stale','superseded')),
  l1_summary       TEXT NOT NULL DEFAULT '',
  l2_detail_json   TEXT NOT NULL DEFAULT '{}',
  stage            TEXT,
  origin_role_id   TEXT,
  mime_type        TEXT,
  byte_length      INTEGER,
  encoding         TEXT,
  source_ref       TEXT,
  created_at       TEXT NOT NULL
);

INSERT INTO artifacts_v4 (
  id, work_id, run_id, kind, title, content_hash,
  dep_anchors_json, freshness, l1_summary, l2_detail_json,
  stage, origin_role_id, mime_type, byte_length, encoding, source_ref, created_at
)
SELECT
  id, work_id, run_id, kind, title, content_hash,
  dep_anchors_json, freshness, l1_summary, l2_detail_json,
  NULL, NULL, NULL, NULL, NULL, NULL, created_at
FROM artifacts;

DROP TABLE artifacts;
ALTER TABLE artifacts_v4 RENAME TO artifacts;

CREATE INDEX IF NOT EXISTS idx_artifacts_work_kind        ON artifacts(work_id, kind, freshness);
CREATE INDEX IF NOT EXISTS idx_artifacts_hash             ON artifacts(content_hash);
CREATE INDEX IF NOT EXISTS idx_artifacts_work_stage       ON artifacts(work_id, stage);
CREATE INDEX IF NOT EXISTS idx_artifacts_work_source_hash ON artifacts(work_id, source_ref, content_hash);

CREATE VIRTUAL TABLE artifacts_fts USING fts5(
  title, l1_summary, l2_detail_json,
  content='artifacts', content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER trg_artifacts_fts_ai AFTER INSERT ON artifacts BEGIN
  INSERT INTO artifacts_fts(rowid, title, l1_summary, l2_detail_json)
  VALUES (new.rowid, new.title, new.l1_summary, new.l2_detail_json);
END;

CREATE TRIGGER trg_artifacts_fts_ad AFTER DELETE ON artifacts BEGIN
  INSERT INTO artifacts_fts(artifacts_fts, rowid, title, l1_summary, l2_detail_json)
  VALUES ('delete', old.rowid, old.title, old.l1_summary, old.l2_detail_json);
END;

CREATE TRIGGER trg_artifacts_fts_au AFTER UPDATE OF title, l1_summary, l2_detail_json ON artifacts BEGIN
  INSERT INTO artifacts_fts(artifacts_fts, rowid, title, l1_summary, l2_detail_json)
  VALUES ('delete', old.rowid, old.title, old.l1_summary, old.l2_detail_json);
  INSERT INTO artifacts_fts(rowid, title, l1_summary, l2_detail_json)
  VALUES (new.rowid, new.title, new.l1_summary, new.l2_detail_json);
END;

INSERT INTO artifacts_fts(artifacts_fts) VALUES('rebuild');
`

export const SCHEMA_V4_ADDITIVE_COLUMNS_SQL = `
ALTER TABLE runs ADD COLUMN lease_id TEXT;
ALTER TABLE runs ADD COLUMN stop_reason TEXT;
ALTER TABLE runs ADD COLUMN stage TEXT;
ALTER TABLE works ADD COLUMN expected_outputs_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE works ADD COLUMN sizing_tier TEXT;
ALTER TABLE work_edges ADD COLUMN source TEXT NOT NULL DEFAULT 'human';
`

export const SCHEMA_V5_WORKS_REBUILD_SQL = `
-- ============================================================================
-- Metis Work OS Kernel Ledger Schema v5
-- Safe rebuild of works table to add 'plan_review' to status CHECK constraint.
-- MUST be executed with PRAGMA foreign_keys = OFF set OUTSIDE BEGIN IMMEDIATE
-- so the 6 referencing child tables (ON DELETE CASCADE / SET NULL) are never
-- mutated during DROP TABLE works.
-- ============================================================================

DROP TRIGGER IF EXISTS trg_works_fts_ai;
DROP TRIGGER IF EXISTS trg_works_fts_ad;
DROP TRIGGER IF EXISTS trg_works_fts_au;
DROP TABLE IF EXISTS works_fts;

CREATE TABLE works_v5 (
  id                    TEXT PRIMARY KEY,
  title                 TEXT NOT NULL,
  summary               TEXT NOT NULL DEFAULT '',
  living_spec           TEXT NOT NULL DEFAULT '',
  status                TEXT NOT NULL DEFAULT 'shaping'
                        CHECK (status IN (
                          'shaping','plan_review','ready','active','blocked',
                          'review','done','superseded','composted'
                        )),
  cadence               TEXT NOT NULL DEFAULT 'once'
                        CHECK (cadence IN ('once','recurring','decaying')),
  cadence_state_json    TEXT NOT NULL DEFAULT '{}',
  autonomy              TEXT NOT NULL DEFAULT 'observe'
                        CHECK (autonomy IN ('off','observe','auto')),
  prototype_mode        INTEGER NOT NULL DEFAULT 0 CHECK (prototype_mode IN (0, 1)),
  workspace_mount_id    TEXT REFERENCES workspace_mounts(id) ON DELETE SET NULL,
  project_key           TEXT,
  acceptance_json       TEXT NOT NULL DEFAULT '[]',
  anchors_json          TEXT NOT NULL DEFAULT '[]',
  traits_json           TEXT NOT NULL DEFAULT '{}',
  priority_score        REAL NOT NULL DEFAULT 50.0,
  ttl_at                TEXT,
  revision              INTEGER NOT NULL DEFAULT 1,
  expected_outputs_json TEXT NOT NULL DEFAULT '[]',
  sizing_tier           TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

INSERT INTO works_v5 (
  id, title, summary, living_spec, status, cadence, cadence_state_json,
  autonomy, prototype_mode, workspace_mount_id, project_key,
  acceptance_json, anchors_json, traits_json, priority_score, ttl_at,
  revision, expected_outputs_json, sizing_tier, created_at, updated_at
)
SELECT
  id, title, summary, living_spec, status, cadence, cadence_state_json,
  autonomy, prototype_mode, workspace_mount_id, project_key,
  acceptance_json, anchors_json, traits_json, priority_score, ttl_at,
  revision, expected_outputs_json, sizing_tier, created_at, updated_at
FROM works;

DROP TABLE works;
ALTER TABLE works_v5 RENAME TO works;

CREATE INDEX IF NOT EXISTS idx_works_status_prio ON works(status, priority_score DESC);
CREATE INDEX IF NOT EXISTS idx_works_project     ON works(project_key, status);
CREATE INDEX IF NOT EXISTS idx_works_cadence     ON works(cadence, status);
CREATE INDEX IF NOT EXISTS idx_works_ttl         ON works(ttl_at) WHERE ttl_at IS NOT NULL;

CREATE VIRTUAL TABLE works_fts USING fts5(
  title, summary, living_spec,
  content='works', content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER trg_works_fts_ai AFTER INSERT ON works BEGIN
  INSERT INTO works_fts(rowid, title, summary, living_spec)
  VALUES (new.rowid, new.title, new.summary, new.living_spec);
END;

CREATE TRIGGER trg_works_fts_ad AFTER DELETE ON works BEGIN
  INSERT INTO works_fts(works_fts, rowid, title, summary, living_spec)
  VALUES ('delete', old.rowid, old.title, old.summary, old.living_spec);
END;

CREATE TRIGGER trg_works_fts_au AFTER UPDATE OF title, summary, living_spec ON works BEGIN
  INSERT INTO works_fts(works_fts, rowid, title, summary, living_spec)
  VALUES ('delete', old.rowid, old.title, old.summary, old.living_spec);
  INSERT INTO works_fts(rowid, title, summary, living_spec)
  VALUES (new.rowid, new.title, new.summary, new.living_spec);
END;

INSERT INTO works_fts(works_fts) VALUES('rebuild');
`

export const SCHEMA_SQL = `${SCHEMA_V1_SQL}\n${SCHEMA_V3_SQL}\n${SCHEMA_V4_SQL}\n${SCHEMA_V4_ADDITIVE_COLUMNS_SQL}\n${SCHEMA_V4_ARTIFACTS_REBUILD_SQL}`
