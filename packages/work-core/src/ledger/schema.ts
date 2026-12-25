export const SCHEMA_VERSION = 2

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
                       'shaping','ready','active','blocked',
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

export const SCHEMA_V2_SQL = `
-- ============================================================================
-- Metis Work OS Kernel Ledger Schema v2 (Unified Chief companion tables)
-- ============================================================================

-- 10. Unified Chief singleton/named threads
CREATE TABLE IF NOT EXISTS chief_threads (
  id                   TEXT PRIMARY KEY,
  active_session_id    TEXT,
  active_engine        TEXT,
  active_provider      TEXT,
  active_model         TEXT,
  active_effort        TEXT,
  memory_snapshot_json TEXT NOT NULL DEFAULT '{"schemaVersion":1,"userPreferences":[],"activeDecisions":[],"openThreads":[],"recentRolloverDigest":""}',
  memory_updated_at    TEXT,
  memory_covered_seq   INTEGER NOT NULL DEFAULT 0,
  context_watermark    REAL NOT NULL DEFAULT 0.0
                       CHECK (context_watermark >= 0.0 AND context_watermark <= 1.0),
  rollover_count       INTEGER NOT NULL DEFAULT 0 CHECK (rollover_count >= 0),
  last_work_event_seq  INTEGER NOT NULL DEFAULT 0,
  last_ws_catalog_hash TEXT NOT NULL DEFAULT '',
  revision             INTEGER NOT NULL DEFAULT 1,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);

-- 11. Unified Chief permanent timeline messages
CREATE TABLE IF NOT EXISTS chief_messages (
  seq                INTEGER PRIMARY KEY AUTOINCREMENT,
  id                 TEXT NOT NULL UNIQUE,
  thread_id          TEXT NOT NULL REFERENCES chief_threads(id) ON DELETE CASCADE,
  kind               TEXT NOT NULL CHECK (kind IN (
                       'user','assistant','system_notice','phase_divider',
                       'work_card','delegation_card','approval_card','rollover_marker'
                     )),
  role               TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
  backing_session_id TEXT,
  backing_event_seq  INTEGER,
  turn_id            TEXT,
  content_md         TEXT NOT NULL DEFAULT '',
  blocks_json        TEXT NOT NULL DEFAULT '[]',
  meta_json          TEXT NOT NULL DEFAULT '{}',
  created_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chief_messages_thread_seq
  ON chief_messages(thread_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_chief_messages_thread_turn
  ON chief_messages(thread_id, turn_id, kind) WHERE turn_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chief_messages_backing
  ON chief_messages(backing_session_id, backing_event_seq)
  WHERE backing_session_id IS NOT NULL;

CREATE VIRTUAL TABLE IF NOT EXISTS chief_messages_fts USING fts5(
  content_md, blocks_json, meta_json,
  content='chief_messages', content_rowid='seq',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS trg_chief_messages_fts_ai AFTER INSERT ON chief_messages BEGIN
  INSERT INTO chief_messages_fts(rowid, content_md, blocks_json, meta_json)
  VALUES (new.seq, new.content_md, new.blocks_json, new.meta_json);
END;

CREATE TRIGGER IF NOT EXISTS trg_chief_messages_fts_ad AFTER DELETE ON chief_messages BEGIN
  INSERT INTO chief_messages_fts(chief_messages_fts, rowid, content_md, blocks_json, meta_json)
  VALUES ('delete', old.seq, old.content_md, old.blocks_json, old.meta_json);
END;

CREATE TRIGGER IF NOT EXISTS trg_chief_messages_fts_au AFTER UPDATE OF content_md, blocks_json, meta_json ON chief_messages BEGIN
  INSERT INTO chief_messages_fts(chief_messages_fts, rowid, content_md, blocks_json, meta_json)
  VALUES ('delete', old.seq, old.content_md, old.blocks_json, old.meta_json);
  INSERT INTO chief_messages_fts(rowid, content_md, blocks_json, meta_json)
  VALUES (new.seq, new.content_md, new.blocks_json, new.meta_json);
END;

-- 12. Unified Chief session rollover audit log
CREATE TABLE IF NOT EXISTS chief_rollovers (
  id                    TEXT PRIMARY KEY,
  thread_id             TEXT NOT NULL REFERENCES chief_threads(id) ON DELETE CASCADE,
  from_session_id       TEXT,
  to_session_id         TEXT NOT NULL,
  from_engine           TEXT,
  to_engine             TEXT,
  from_model            TEXT,
  to_model              TEXT,
  reason                TEXT NOT NULL CHECK (reason IN (
                          'initial','watermark','engine_switch',
                          'model_switch','recovery','manual'
                        )),
  watermark_at_rollover REAL NOT NULL DEFAULT 0.0
                        CHECK (watermark_at_rollover >= 0.0 AND watermark_at_rollover <= 1.0),
  summary_artifact_id   TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
  memory_snapshot_json  TEXT NOT NULL DEFAULT '{}',
  tail_message_seq      INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chief_rollovers_thread_created
  ON chief_rollovers(thread_id, created_at DESC, id DESC);
`

export const SCHEMA_SQL = `${SCHEMA_V1_SQL}\n${SCHEMA_V2_SQL}`
