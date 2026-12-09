//! Pure, deterministic session discovery, workspace grouping, search, and active-follow
//! LRU state for the Workbench sidebar.
//!
//! No GPUI dependencies or hidden clocks/randomness live here. Background `session/list`,
//! `workspace/follow`, `session/control`, and `session/search` results feed this state
//! machine so the sidebar can render cold + live sessions, search across titles and
//! message content, and enforce the bounded active-follow session cap.

use std::{
    cmp::Reverse,
    collections::{HashMap, HashSet, VecDeque},
};

use metis::client::{
    SessionControlEvent, SessionFormatStatus, SessionOrigin, SessionPendingInput,
    SessionProjectionChange, SessionSearchResult, SessionSummary, WorkspaceFollowEvent,
    WorkspaceRecord, WorkspaceSnapshot, parse_user_questions_projection,
};
use serde_json::Value;

/// Default maximum number of concurrently attached/followed local sessions (`MAX_LOCAL_SESSIONS`).
pub(super) const DEFAULT_MAX_ACTIVE_SESSIONS: usize = 16;

const SHORT_SESSION_ID_CHARS: usize = 8;

/// Sidebar query and visibility filter applied over [`SessionCatalog`].
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(super) struct CatalogFilter {
    pub(super) query: String,
    pub(super) include_archived: bool,
    pub(super) host_id: Option<String>,
}

/// Cached result of an asynchronous `session/search` full-text lookup.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(super) struct SessionSearchOverlay {
    pub(super) query: String,
    pub(super) hits: HashMap<String, String>,
    pub(super) has_more: bool,
    pub(super) loading: bool,
    pub(super) error: Option<String>,
}

impl SessionSearchOverlay {
    /// Marks a new full-text search query as in flight.
    pub(super) fn begin_search(&mut self, query: impl Into<String>) {
        let query = query.into();
        if self.query != query {
            self.hits.clear();
            self.has_more = false;
        }
        self.query = query;
        self.loading = true;
        self.error = None;
    }

    /// Applies a completed `session/search` response if it matches the active query.
    ///
    /// Returns `true` when the response was accepted and `false` if it was stale.
    pub(super) fn apply_result(&mut self, query: &str, result: SessionSearchResult) -> bool {
        if normalize_query(&self.query) != normalize_query(query) {
            return false;
        }
        self.hits.clear();
        for hit in result.items {
            self.hits.entry(hit.session_id).or_insert(hit.snippet);
        }
        self.has_more = result.has_more;
        self.loading = false;
        self.error = None;
        true
    }

    /// Records a `session/search` failure for the currently active query.
    ///
    /// Returns `true` when the error matched the active query.
    pub(super) fn apply_error(&mut self, query: &str, error: impl Into<String>) -> bool {
        if normalize_query(&self.query) != normalize_query(query) {
            return false;
        }
        self.loading = false;
        self.error = Some(error.into());
        true
    }

    /// Clears all search overlay state.
    pub(super) fn clear(&mut self) {
        self.query.clear();
        self.hits.clear();
        self.has_more = false;
        self.loading = false;
        self.error = None;
    }

    fn active_hits_for(&self, normalized_query: &str) -> Option<&HashMap<String, String>> {
        if normalized_query.is_empty() {
            return None;
        }
        (normalize_query(&self.query) == normalized_query).then_some(&self.hits)
    }
}

/// Internal merged record for one known session across `session/list`, `session/control`,
/// and optimistic local lifecycle mutations.
#[derive(Clone, Debug, Eq, PartialEq)]
struct SessionRecord {
    session_id: String,
    title: Option<String>,
    updated_at: Option<u64>,
    running: bool,
    blank: bool,
    cwd: Option<String>,
    parent_session_id: Option<String>,
    origin: Option<SessionOrigin>,
    format_status: Option<SessionFormatStatus>,
    host_id: Option<String>,
    /// Last `session/control` sequence applied to live projections for this session.
    control_seq: Option<i64>,
    pending_input: Vec<SessionPendingInput>,
    pending_question: bool,
    pending_question_title: Option<String>,
}

impl SessionRecord {
    fn minimal(session_id: String) -> Self {
        Self {
            session_id,
            title: None,
            updated_at: None,
            running: false,
            blank: false,
            cwd: None,
            parent_session_id: None,
            origin: None,
            format_status: None,
            host_id: None,
            control_seq: None,
            pending_input: Vec::new(),
            pending_question: false,
            pending_question_title: None,
        }
    }

    fn from_summary(summary: SessionSummary) -> Self {
        let mut record = Self {
            session_id: summary.session_id,
            title: clean_optional_text(summary.title),
            updated_at: Some(summary.updated_at),
            running: summary.running,
            blank: summary.blank,
            cwd: summary.cwd,
            parent_session_id: summary.parent_session_id,
            origin: summary.origin,
            format_status: summary.format_status,
            host_id: None,
            control_seq: None,
            pending_input: summary.pending_input,
            pending_question: false,
            pending_question_title: None,
        };
        if let Some(val) = summary
            .projections
            .as_ref()
            .and_then(|hints| hints.values.get("userQuestions"))
        {
            record.apply_user_questions_value(val);
        }
        record
    }

    fn merge_summary(&mut self, summary: SessionSummary) {
        // Preserve a newer live title from `session/control` if `session/list` omitted it.
        if let Some(title) = clean_optional_text(summary.title) {
            self.title = Some(title);
        }
        self.updated_at = Some(summary.updated_at);
        self.running = summary.running;
        self.blank = summary.blank;
        if summary.cwd.is_some() {
            self.cwd = summary.cwd;
        }
        if summary.parent_session_id.is_some() {
            self.parent_session_id = summary.parent_session_id;
        }
        self.origin = summary.origin;
        self.format_status = summary.format_status;
        self.pending_input = summary.pending_input;
        if self.control_seq.is_none()
            && let Some(val) = summary
                .projections
                .as_ref()
                .and_then(|hints| hints.values.get("userQuestions"))
        {
            self.apply_user_questions_value(val);
        }
    }

    fn apply_projection_values(&mut self, values: &HashMap<String, Value>) {
        if let Some(val) = values.get("title") {
            apply_title_value(&mut self.title, val);
        }
        if let Some(running) = values.get("running").and_then(Value::as_bool) {
            self.running = running;
        }
        if let Some(val) = values.get("userQuestions") {
            self.apply_user_questions_value(val);
        } else {
            // A `session/control` baseline carries the full projection map for this
            // session; omission clears any stale pending question after reconnect.
            self.pending_question = false;
            self.pending_question_title = None;
        }
    }

    fn apply_projection_changes(&mut self, changes: &[SessionProjectionChange]) {
        for change in changes {
            match change.key.as_str() {
                "title" => apply_title_value(&mut self.title, &change.val),
                "running" => {
                    if let Some(running) = change.val.as_bool() {
                        self.running = running;
                    }
                }
                "userQuestions" => self.apply_user_questions_value(&change.val),
                _ => {}
            }
        }
    }

    fn apply_user_questions_value(&mut self, val: &Value) {
        if let Some(attention) = parse_user_questions_projection(val) {
            self.pending_question = attention.has_pending;
            self.pending_question_title = attention.title;
        }
    }

    fn display_title(&self) -> String {
        if let Some(title) = self.title.as_deref()
            && !title.is_empty()
        {
            return title.to_owned();
        }
        fallback_session_title(&self.session_id)
    }
}

/// Optional fields passed to [`SessionCatalog::upsert_local_session`] for optimistic or
/// fact-confirmed local session mutations.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(super) struct LocalSessionUpsert {
    pub(super) session_id: String,
    pub(super) workspace_id: Option<String>,
    pub(super) title: Option<String>,
    pub(super) updated_at: Option<u64>,
    pub(super) running: Option<bool>,
    pub(super) blank: Option<bool>,
    pub(super) cwd: Option<String>,
    pub(super) parent_session_id: Option<String>,
    pub(super) host_id: Option<String>,
}

/// Projection of one visible session row for sidebar rendering.
#[derive(Clone, Debug, Eq, PartialEq)]
#[allow(clippy::struct_excessive_bools)] // Independent sidebar display flags: running, pinned, archived, attached, pending question.
pub(super) struct CatalogSessionEntry {
    pub(super) session_id: String,
    pub(super) workspace_id: Option<String>,
    pub(super) title: String,
    pub(super) updated_at: Option<u64>,
    pub(super) running: bool,
    pub(super) pinned: bool,
    pub(super) archived: bool,
    pub(super) is_attached: bool,
    pub(super) parent_session_id: Option<String>,
    pub(super) format_status: Option<SessionFormatStatus>,
    pub(super) search_snippet: Option<String>,
    pub(super) pending_input: Vec<SessionPendingInput>,
    pub(super) has_pending_question: bool,
    pub(super) pending_question_title: Option<String>,
}

impl CatalogSessionEntry {
    /// Pending input classifications reported for this session, if any.
    #[allow(dead_code)] // Inspected by catalog attention unit tests.
    pub(super) fn pending_input(&self) -> &[SessionPendingInput] {
        &self.pending_input
    }

    /// Whether this session currently has an unanswered user question (from either
    /// `userQuestions` projection updates or `pendingInput`).
    pub(super) fn has_pending_question(&self) -> bool {
        self.has_pending_question || self.pending_input.contains(&SessionPendingInput::Question)
    }

    /// Best-effort title/prompt text for the active unanswered user question, if known.
    pub(super) fn pending_question_title(&self) -> Option<&str> {
        self.pending_question_title.as_deref()
    }

    /// Highest-priority cross-session attention signal for this session, if any.
    ///
    /// Precedence: `Approval` > `Question` > `Other`.
    pub(super) fn pending_attention_kind(&self) -> Option<SessionPendingInput> {
        if self.pending_input.contains(&SessionPendingInput::Approval) {
            Some(SessionPendingInput::Approval)
        } else if self.has_pending_question() {
            Some(SessionPendingInput::Question)
        } else if self.pending_input.contains(&SessionPendingInput::Other) {
            Some(SessionPendingInput::Other)
        } else {
            None
        }
    }
}

/// One ordered workspace group returned by [`SessionCatalog::visible_workspaces_and_sessions`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct CatalogWorkspaceGroup {
    pub(super) workspace_id: Option<String>,
    pub(super) title: String,
    pub(super) path: Option<String>,
    pub(super) sessions: Vec<CatalogSessionEntry>,
    /// Number of archived sessions belonging to this workspace (matching the current query
    /// if a search filter is active), so the sidebar can show an "Archived (N)" toggle.
    pub(super) archived_count: usize,
}

/// Single source of truth for sidebar session discovery, workspace grouping, search
/// matching, and archive/pin state.
#[derive(Clone, Debug, Default)]
pub(super) struct SessionCatalog {
    host_id: Option<String>,
    sessions: HashMap<String, SessionRecord>,
    workspaces: HashMap<String, WorkspaceRecord>,
    workspace_order: Vec<String>,
    archived_session_ids: HashSet<String>,
    pinned_session_ids: HashSet<String>,
    pinned_order: Vec<String>,
    search_overlay: SessionSearchOverlay,
    session_list_loaded: bool,
}

impl SessionCatalog {
    /// Creates an empty catalog scoped optionally to a single Host identifier.
    pub(super) fn new(host_id: Option<String>) -> Self {
        Self {
            host_id,
            ..Self::default()
        }
    }

    /// Returns a shared reference to the current `session/search` overlay.
    pub(super) fn search_overlay(&self) -> &SessionSearchOverlay {
        &self.search_overlay
    }

    /// Returns a mutable reference to the `session/search` overlay.
    pub(super) fn search_overlay_mut(&mut self) -> &mut SessionSearchOverlay {
        &mut self.search_overlay
    }

    /// Returns whether at least one authoritative `session/list` baseline has been applied.
    pub(super) const fn has_session_list(&self) -> bool {
        self.session_list_loaded
    }

    /// Replaces/refreshes the cold + live session baseline from `session/list`.
    ///
    /// Existing sessions still returned by `session/list` keep newer live control metadata
    /// when `session/list` omits a title; sessions absent from `session/list` are dropped
    /// unless they remain referenced by a workspace or control stream.
    pub(super) fn apply_session_list(&mut self, sessions: Vec<SessionSummary>) {
        self.session_list_loaded = true;
        let mut seen = HashSet::with_capacity(sessions.len());
        for summary in sessions {
            let id = summary.session_id.clone();
            seen.insert(id.clone());
            if let Some(existing) = self.sessions.get_mut(&id) {
                existing.merge_summary(summary);
                if existing.host_id.is_none() {
                    existing.host_id.clone_from(&self.host_id);
                }
            } else {
                let mut record = SessionRecord::from_summary(summary);
                record.host_id.clone_from(&self.host_id);
                self.sessions.insert(id, record);
            }
        }
        let referenced_by_workspace: HashSet<&str> = self
            .workspaces
            .values()
            .flat_map(|workspace| workspace.session_ids.iter().map(String::as_str))
            .collect();
        self.sessions.retain(|id, record| {
            seen.contains(id)
                || referenced_by_workspace.contains(id.as_str())
                || record.control_seq.is_some()
        });
    }

    /// Applies one authoritative frame from the `workspace/follow` stream.
    pub(super) fn apply_workspace_event(&mut self, event: WorkspaceFollowEvent) {
        match event {
            WorkspaceFollowEvent::Baseline(snapshot) | WorkspaceFollowEvent::Replace(snapshot) => {
                self.apply_workspace_snapshot(snapshot);
            }
            WorkspaceFollowEvent::Upsert(record) => {
                let id = record.id.clone();
                if !self.workspace_order.contains(&id) {
                    self.workspace_order.push(id.clone());
                }
                self.workspaces.insert(id, record);
            }
            WorkspaceFollowEvent::Remove { workspace_id } => {
                self.workspaces.remove(&workspace_id);
                self.workspace_order.retain(|id| id != &workspace_id);
            }
            WorkspaceFollowEvent::Order { workspace_ids } => {
                self.reorder_workspaces(workspace_ids);
            }
            WorkspaceFollowEvent::Archived {
                archived_session_ids,
            } => {
                self.archived_session_ids = archived_session_ids.into_iter().collect();
            }
            WorkspaceFollowEvent::Pinned { pinned_session_ids } => {
                self.set_pinned_ids(pinned_session_ids);
            }
        }
    }

    /// Applies one frame from the Host-wide `session/control` stream without clobbering
    /// cold sessions discovered via `session/list`.
    pub(super) fn apply_control_event(&mut self, event: SessionControlEvent) {
        match event {
            SessionControlEvent::Baseline { projections } => {
                for (session_id, baseline) in projections {
                    let record = self.sessions.entry(session_id.clone()).or_insert_with(|| {
                        let mut rec = SessionRecord::minimal(session_id);
                        rec.host_id.clone_from(&self.host_id);
                        rec
                    });
                    if record
                        .control_seq
                        .is_some_and(|current| baseline.as_of_seq < current)
                    {
                        continue;
                    }
                    record.control_seq = Some(baseline.as_of_seq);
                    record.apply_projection_values(&baseline.values);
                }
            }
            SessionControlEvent::Projection {
                session_id,
                seq,
                changes,
            } => {
                let record = self.sessions.entry(session_id.clone()).or_insert_with(|| {
                    let mut rec = SessionRecord::minimal(session_id);
                    rec.host_id.clone_from(&self.host_id);
                    rec
                });
                if record.control_seq.is_some_and(|current| seq < current) {
                    return;
                }
                record.control_seq = Some(seq);
                record.apply_projection_changes(&changes);
            }
        }
    }

    /// Applies an optimistic or fact-confirmed local session creation/rename/state update.
    pub(super) fn upsert_local_session(&mut self, update: LocalSessionUpsert) {
        let session_id = update.session_id.clone();
        let record = self.sessions.entry(session_id.clone()).or_insert_with(|| {
            let mut rec = SessionRecord::minimal(session_id.clone());
            rec.host_id.clone_from(&self.host_id);
            rec
        });
        if let Some(title) = update.title {
            let trimmed = title.trim();
            record.title = (!trimmed.is_empty()).then(|| trimmed.to_owned());
        }
        if let Some(updated_at) = update.updated_at {
            record.updated_at = Some(updated_at);
        }
        if let Some(running) = update.running {
            record.running = running;
        }
        if let Some(blank) = update.blank {
            record.blank = blank;
        }
        if let Some(cwd) = update.cwd {
            record.cwd = Some(cwd);
        }
        if let Some(parent_session_id) = update.parent_session_id {
            record.parent_session_id = Some(parent_session_id);
        }
        if let Some(host_id) = update.host_id {
            record.host_id = Some(host_id);
        }
        if let Some(workspace_id) = update.workspace_id
            && let Some(workspace) = self.workspaces.get_mut(&workspace_id)
            && !workspace.session_ids.contains(&session_id)
        {
            workspace.session_ids.push(session_id);
        }
    }

    /// Removes a session from the catalog and all workspace/pin/archive/search indices.
    #[allow(dead_code)] // Retained for catalog session deletion / cleanup paths.
    pub(super) fn remove_session(&mut self, session_id: &str) {
        self.sessions.remove(session_id);
        self.archived_session_ids.remove(session_id);
        self.pinned_session_ids.remove(session_id);
        self.pinned_order.retain(|id| id != session_id);
        self.search_overlay.hits.remove(session_id);
        for workspace in self.workspaces.values_mut() {
            workspace.session_ids.retain(|id| id != session_id);
        }
    }

    /// Records a newly forked session immediately (before the next `session/list` or
    /// `workspace/follow` frame arrives), inheriting workspace membership and `cwd` from
    /// its source session when known.
    pub(super) fn note_forked_session(
        &mut self,
        source_session_id: &str,
        forked_session_id: impl Into<String>,
        title: Option<String>,
        updated_at: Option<u64>,
    ) {
        let forked_session_id = forked_session_id.into();
        let (source_cwd, source_host) = self
            .sessions
            .get(source_session_id)
            .map(|source| (source.cwd.clone(), source.host_id.clone()))
            .unwrap_or((None, self.host_id.clone()));
        let workspace_id = self.workspace_id_for_session(source_session_id);

        self.upsert_local_session(LocalSessionUpsert {
            session_id: forked_session_id.clone(),
            workspace_id,
            title,
            updated_at,
            running: Some(false),
            blank: Some(false),
            cwd: source_cwd,
            parent_session_id: Some(source_session_id.to_owned()),
            host_id: source_host,
        });
        // Forked sessions start unarchived and unpinned.
        self.archived_session_ids.remove(&forked_session_id);
        self.pinned_session_ids.remove(&forked_session_id);
        self.pinned_order.retain(|id| id != &forked_session_id);
    }

    /// Optimistically marks or unmarks a session as archived.
    pub(super) fn set_session_archived(&mut self, session_id: &str, archived: bool) {
        if archived {
            self.archived_session_ids.insert(session_id.to_owned());
            self.pinned_session_ids.remove(session_id);
            self.pinned_order.retain(|id| id != session_id);
        } else {
            self.archived_session_ids.remove(session_id);
        }
    }

    /// Optimistically pins or unpins a session. Archiving takes precedence over pinning.
    pub(super) fn set_session_pinned(&mut self, session_id: &str, pinned: bool) {
        if pinned {
            if self.archived_session_ids.contains(session_id) {
                return;
            }
            if self.pinned_session_ids.insert(session_id.to_owned()) {
                self.pinned_order.push(session_id.to_owned());
            }
        } else {
            self.pinned_session_ids.remove(session_id);
            self.pinned_order.retain(|id| id != session_id);
        }
    }

    /// Returns whether `session_id` is currently archived.
    #[allow(dead_code)] // Consumed by T5b-2 sidebar row actions and catalog unit tests.
    pub(super) fn is_archived(&self, session_id: &str) -> bool {
        self.archived_session_ids.contains(session_id)
    }

    /// Returns whether `session_id` is currently pinned.
    pub(super) fn is_pinned(&self, session_id: &str) -> bool {
        self.pinned_session_ids.contains(session_id)
    }

    /// Looks up the owning workspace id for `session_id`, following workspace order.
    pub(super) fn workspace_id_for_session(&self, session_id: &str) -> Option<String> {
        for workspace_id in &self.workspace_order {
            if let Some(workspace) = self.workspaces.get(workspace_id)
                && workspace.session_ids.iter().any(|id| id == session_id)
            {
                return Some(workspace.id.clone());
            }
        }
        None
    }

    /// Returns `(title, path)` for a known workspace, when available from `workspace/follow`.
    pub(super) fn workspace_metadata(&self, workspace_id: &str) -> Option<(&str, &str)> {
        self.workspaces
            .get(workspace_id)
            .map(|workspace| (workspace.title.as_str(), workspace.path.as_str()))
    }

    /// Returns `(title, cwd)` for a known session record, when available in the catalog.
    pub(super) fn session_metadata(
        &self,
        session_id: &str,
    ) -> Option<(Option<&str>, Option<&str>)> {
        self.sessions
            .get(session_id)
            .map(|record| (record.title.as_deref(), record.cwd.as_deref()))
    }

    /// Returns non-archived sessions currently carrying a cross-session attention
    /// signal (`pendingInput` or active `userQuestions`), ordered deterministically
    /// by urgency (`Approval` -> `Question` -> `Other`), recency, and `session_id`.
    pub(super) fn sessions_needing_attention(
        &self,
        attached: &HashSet<String>,
    ) -> Vec<CatalogSessionEntry> {
        let mut entries: Vec<CatalogSessionEntry> = self
            .sessions
            .iter()
            .filter_map(|(session_id, record)| {
                let workspace_id = self.workspace_id_for_session(session_id);
                let entry = self.build_matched_entry(
                    session_id,
                    workspace_id.as_deref(),
                    Some(record),
                    attached,
                    "",
                    false,
                    None,
                )?;
                (!entry.archived && entry.pending_attention_kind().is_some()).then_some(entry)
            })
            .collect();
        entries.sort_by(|a, b| {
            let rank = |kind: Option<SessionPendingInput>| match kind {
                Some(SessionPendingInput::Approval) => 0u8,
                Some(SessionPendingInput::Question) => 1u8,
                Some(SessionPendingInput::Other) => 2u8,
                None => 3u8,
            };
            rank(a.pending_attention_kind())
                .cmp(&rank(b.pending_attention_kind()))
                .then_with(|| Reverse(a.updated_at).cmp(&Reverse(b.updated_at)))
                .then_with(|| a.session_id.cmp(&b.session_id))
        });
        entries
    }

    /// Projects visible workspaces and sessions according to `filter`, `attached` live
    /// sessions, pinned ordering, archive visibility, and dual-layer search matching.
    pub(super) fn visible_workspaces_and_sessions(
        &self,
        filter: &CatalogFilter,
        attached: &HashSet<String>,
    ) -> Vec<CatalogWorkspaceGroup> {
        let normalized_query = normalize_query(&filter.query);
        let active_search_hits = self.search_overlay.active_hits_for(&normalized_query);
        let pin_ranks: HashMap<&str, usize> = self
            .pinned_order
            .iter()
            .enumerate()
            .map(|(index, id)| (id.as_str(), index))
            .collect();

        let mut assigned_sessions = HashSet::new();
        let mut groups = Vec::with_capacity(self.workspace_order.len() + 1);

        for workspace_id in &self.workspace_order {
            let Some(workspace) = self.workspaces.get(workspace_id) else {
                continue;
            };
            let workspace_matches_query = !normalized_query.is_empty()
                && (contains_case_insensitive(&workspace.title, &normalized_query)
                    || contains_case_insensitive(&workspace.path, &normalized_query));

            let mut candidates: Vec<(usize, CatalogSessionEntry)> = Vec::new();
            let mut archived_count = 0usize;

            for (workspace_index, session_id) in workspace.session_ids.iter().enumerate() {
                if !assigned_sessions.insert(session_id.as_str()) {
                    continue;
                }
                let record = self.sessions.get(session_id);
                if !self.matches_host_filter(record, filter.host_id.as_deref()) {
                    continue;
                }
                let Some(entry) = self.build_matched_entry(
                    session_id,
                    Some(workspace.id.as_str()),
                    record,
                    attached,
                    &normalized_query,
                    workspace_matches_query,
                    active_search_hits,
                ) else {
                    continue;
                };
                if entry.archived {
                    archived_count += 1;
                    if !filter.include_archived {
                        continue;
                    }
                }
                candidates.push((workspace_index, entry));
            }

            sort_workspace_entries(&mut candidates, &pin_ranks);
            let sessions: Vec<CatalogSessionEntry> =
                candidates.into_iter().map(|(_, entry)| entry).collect();

            // When a search query is active, omit workspaces with zero matching sessions
            // (and zero matching archived sessions) unless the workspace metadata itself matched.
            if !normalized_query.is_empty()
                && sessions.is_empty()
                && archived_count == 0
                && !workspace_matches_query
            {
                continue;
            }

            groups.push(CatalogWorkspaceGroup {
                workspace_id: Some(workspace.id.clone()),
                title: workspace.title.clone(),
                path: Some(workspace.path.clone()),
                sessions,
                archived_count,
            });
        }

        if let Some(unassigned) = self.build_unassigned_group(
            filter,
            attached,
            &assigned_sessions,
            &normalized_query,
            active_search_hits,
            &pin_ranks,
        ) {
            groups.push(unassigned);
        }

        groups
    }

    fn build_unassigned_group(
        &self,
        filter: &CatalogFilter,
        attached: &HashSet<String>,
        assigned_sessions: &HashSet<&str>,
        normalized_query: &str,
        active_search_hits: Option<&HashMap<String, String>>,
        pin_ranks: &HashMap<&str, usize>,
    ) -> Option<CatalogWorkspaceGroup> {
        // Collect sessions not assigned to any workspace (e.g. cold sessions before
        // workspace/follow arrives or detached/unassigned sessions).
        let mut unassigned_candidates: Vec<(usize, CatalogSessionEntry)> = Vec::new();
        let mut unassigned_archived_count = 0usize;
        let mut unassigned_ids: Vec<&String> = self
            .sessions
            .keys()
            .filter(|id| !assigned_sessions.contains(id.as_str()))
            .collect();
        unassigned_ids.sort();

        for (index, session_id) in unassigned_ids.into_iter().enumerate() {
            let record = self.sessions.get(session_id);
            if !self.matches_host_filter(record, filter.host_id.as_deref()) {
                continue;
            }
            let Some(entry) = self.build_matched_entry(
                session_id,
                None,
                record,
                attached,
                normalized_query,
                false,
                active_search_hits,
            ) else {
                continue;
            };
            if entry.archived {
                unassigned_archived_count += 1;
                if !filter.include_archived {
                    continue;
                }
            }
            unassigned_candidates.push((index, entry));
        }

        if unassigned_candidates.is_empty() && unassigned_archived_count == 0 {
            return None;
        }
        sort_workspace_entries(&mut unassigned_candidates, pin_ranks);
        Some(CatalogWorkspaceGroup {
            workspace_id: None,
            title: "Other Sessions".to_owned(),
            path: None,
            sessions: unassigned_candidates
                .into_iter()
                .map(|(_, entry)| entry)
                .collect(),
            archived_count: unassigned_archived_count,
        })
    }

    fn apply_workspace_snapshot(&mut self, snapshot: WorkspaceSnapshot) {
        self.workspaces.clear();
        self.workspace_order.clear();
        for workspace in snapshot.items {
            self.workspace_order.push(workspace.id.clone());
            self.workspaces.insert(workspace.id.clone(), workspace);
        }
        self.archived_session_ids = snapshot.archived_session_ids.into_iter().collect();
        self.set_pinned_ids(snapshot.pinned_session_ids);
    }

    fn reorder_workspaces(&mut self, workspace_ids: Vec<String>) {
        let mut seen = HashSet::with_capacity(self.workspaces.len());
        let mut next_order = Vec::with_capacity(self.workspaces.len());
        for id in workspace_ids {
            if self.workspaces.contains_key(&id) && seen.insert(id.clone()) {
                next_order.push(id);
            }
        }
        for id in &self.workspace_order {
            if self.workspaces.contains_key(id) && seen.insert(id.clone()) {
                next_order.push(id.clone());
            }
        }
        self.workspace_order = next_order;
    }

    fn set_pinned_ids(&mut self, pinned_session_ids: Vec<String>) {
        self.pinned_session_ids.clear();
        self.pinned_order.clear();
        for id in pinned_session_ids {
            if self.pinned_session_ids.insert(id.clone()) {
                self.pinned_order.push(id);
            }
        }
    }

    fn matches_host_filter(
        &self,
        record: Option<&SessionRecord>,
        host_filter: Option<&str>,
    ) -> bool {
        let Some(expected_host) = host_filter else {
            return true;
        };
        let actual_host = record
            .and_then(|rec| rec.host_id.as_deref())
            .or(self.host_id.as_deref());
        actual_host == Some(expected_host)
    }

    #[allow(clippy::too_many_arguments)]
    fn build_matched_entry(
        &self,
        session_id: &str,
        workspace_id: Option<&str>,
        record: Option<&SessionRecord>,
        attached: &HashSet<String>,
        normalized_query: &str,
        workspace_matches_query: bool,
        active_search_hits: Option<&HashMap<String, String>>,
    ) -> Option<CatalogSessionEntry> {
        let title = record.map_or_else(
            || fallback_session_title(session_id),
            SessionRecord::display_title,
        );
        let snippet = active_search_hits.and_then(|hits| hits.get(session_id).cloned());

        if !normalized_query.is_empty() {
            let local_match = workspace_matches_query
                || contains_case_insensitive(&title, normalized_query)
                || contains_case_insensitive(session_id, normalized_query)
                || record
                    .and_then(|rec| rec.cwd.as_deref())
                    .is_some_and(|cwd| contains_case_insensitive(cwd, normalized_query));
            if !local_match && snippet.is_none() {
                return None;
            }
        }

        let archived = self.archived_session_ids.contains(session_id);
        // An archived session is never surfaced as pinned even if stale state lingers.
        let pinned = !archived && self.pinned_session_ids.contains(session_id);

        Some(CatalogSessionEntry {
            session_id: session_id.to_owned(),
            workspace_id: workspace_id.map(str::to_owned),
            title,
            updated_at: record.and_then(|rec| rec.updated_at),
            running: record.is_some_and(|rec| rec.running),
            pinned,
            archived,
            is_attached: attached.contains(session_id),
            parent_session_id: record.and_then(|rec| rec.parent_session_id.clone()),
            format_status: record.and_then(|rec| rec.format_status),
            search_snippet: snippet,
            pending_input: record.map_or_else(Vec::new, |rec| rec.pending_input.clone()),
            has_pending_question: record.is_some_and(|rec| rec.pending_question),
            pending_question_title: record.and_then(|rec| rec.pending_question_title.clone()),
        })
    }
}

/// Bounded LRU tracker for attached/followed Host sessions (`MAX_LOCAL_SESSIONS = 16`).
///
/// The front of `order` is the least-recently-used session; the back is the most-recently-used.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct ActiveSessionLru {
    max_active: usize,
    order: VecDeque<String>,
}

impl Default for ActiveSessionLru {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_ACTIVE_SESSIONS)
    }
}

impl ActiveSessionLru {
    /// Creates an LRU tracker enforcing `max_active` concurrently attached sessions.
    pub(super) fn new(max_active: usize) -> Self {
        Self {
            max_active,
            order: VecDeque::with_capacity(max_active),
        }
    }

    /// Returns the configured maximum number of active sessions.
    #[allow(dead_code)] // Inspected by unit tests and future capacity UI.
    pub(super) const fn max_active(&self) -> usize {
        self.max_active
    }

    /// Returns the number of currently tracked active sessions.
    pub(super) fn len(&self) -> usize {
        self.order.len()
    }

    /// Returns `true` when no active sessions are tracked.
    #[allow(dead_code)] // Companion to `len()` for clippy::len_without_is_empty.
    pub(super) fn is_empty(&self) -> bool {
        self.order.is_empty()
    }

    /// Marks `session_id` as most-recently-used, inserting it if not yet tracked.
    pub(super) fn touch(&mut self, session_id: &str) {
        if let Some(pos) = self.order.iter().position(|id| id == session_id) {
            self.order.remove(pos);
        }
        self.order.push_back(session_id.to_owned());
    }

    /// Removes `session_id` when its transport is explicitly closed or evicted.
    pub(super) fn remove(&mut self, session_id: &str) -> bool {
        if let Some(pos) = self.order.iter().position(|id| id == session_id) {
            self.order.remove(pos);
            true
        } else {
            false
        }
    }

    /// Plans which tracked sessions to unfollow/evict so that one additional session can
    /// be attached without exceeding `max_active` (or to bring an already over-cap set
    /// back within `max_active` plus one open slot).
    ///
    /// Sessions present in `protected` (such as the currently selected session, sessions
    /// with active streaming turns, pending approvals, or pending blocking questions) are
    /// never evicted. Returns an empty `Vec` if either a free slot already exists or every
    /// candidate is protected (in which case callers should surface an actionable cap notice).
    pub(super) fn plan_evictions(&self, protected: &HashSet<String>) -> Vec<String> {
        if self.max_active == 0 {
            return Vec::new();
        }
        let target_len = self.max_active.saturating_sub(1);
        let needed = self.order.len().saturating_sub(target_len);
        if needed == 0 {
            return Vec::new();
        }

        let mut victims = Vec::with_capacity(needed);
        for candidate in &self.order {
            if protected.contains(candidate) {
                continue;
            }
            victims.push(candidate.clone());
            if victims.len() == needed {
                break;
            }
        }
        victims
    }

    /// Convenience helper indicating whether attaching an unattached session requires
    /// eviction and whether `plan_evictions` can free enough slots.
    pub(super) fn can_make_room_for_one(&self, protected: &HashSet<String>) -> bool {
        if self.max_active == 0 {
            return false;
        }
        let target_len = self.max_active.saturating_sub(1);
        let needed = self.order.len().saturating_sub(target_len);
        needed == 0 || self.plan_evictions(protected).len() == needed
    }
}

fn sort_workspace_entries(
    entries: &mut [(usize, CatalogSessionEntry)],
    pin_ranks: &HashMap<&str, usize>,
) {
    entries.sort_by(|(idx_a, a), (idx_b, b)| {
        // 1. Pinned sessions always come first in explicit pin order.
        let pin_a = a.pinned.then(|| {
            pin_ranks
                .get(a.session_id.as_str())
                .copied()
                .unwrap_or(usize::MAX)
        });
        let pin_b = b.pinned.then(|| {
            pin_ranks
                .get(b.session_id.as_str())
                .copied()
                .unwrap_or(usize::MAX)
        });
        match (pin_a, pin_b) {
            (Some(rank_a), Some(rank_b)) => rank_a.cmp(&rank_b),
            (Some(_), None) => std::cmp::Ordering::Less,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (None, None) => {
                // 2. Non-archived sessions precede archived sessions when archived are shown.
                a.archived
                    .cmp(&b.archived)
                    // 3. Most recently updated first when timestamps exist.
                    .then_with(|| Reverse(a.updated_at).cmp(&Reverse(b.updated_at)))
                    // 4. Preserve authoritative workspace order as deterministic tiebreaker.
                    .then_with(|| idx_a.cmp(idx_b))
                    .then_with(|| a.session_id.cmp(&b.session_id))
            }
        }
    });
}

fn apply_title_value(slot: &mut Option<String>, val: &Value) {
    match val {
        Value::Null => *slot = None,
        Value::String(text) => {
            let trimmed = text.trim();
            *slot = (!trimmed.is_empty()).then(|| trimmed.to_owned());
        }
        _ => {}
    }
}

fn clean_optional_text(value: Option<String>) -> Option<String> {
    value.and_then(|text| {
        let trimmed = text.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    })
}

fn fallback_session_title(session_id: &str) -> String {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return "Untitled session".to_owned();
    }
    let short: String = trimmed.chars().take(SHORT_SESSION_ID_CHARS).collect();
    if trimmed.chars().count() > SHORT_SESSION_ID_CHARS {
        format!("Session {short}")
    } else {
        short
    }
}

fn normalize_query(query: &str) -> String {
    query.trim().to_lowercase()
}

fn contains_case_insensitive(haystack: &str, normalized_needle: &str) -> bool {
    haystack.to_lowercase().contains(normalized_needle)
}

#[cfg(test)]
mod tests {
    use std::collections::{HashMap, HashSet};

    use metis::client::{
        SessionControlEvent, SessionFormatStatus, SessionPendingInput, SessionProjectionBaseline,
        SessionProjectionChange, SessionSearchHit, SessionSearchResult, SessionSummary,
        WorkspaceFollowEvent, WorkspaceRecord, WorkspaceSnapshot,
    };
    use serde_json::json;

    use super::{ActiveSessionLru, CatalogFilter, LocalSessionUpsert, SessionCatalog};

    fn summary(id: &str, title: Option<&str>, updated_at: u64, running: bool) -> SessionSummary {
        SessionSummary {
            session_id: id.to_owned(),
            updated_at,
            agent_available: true,
            format_status: Some(SessionFormatStatus::Current),
            running,
            blank: false,
            parent_session_id: None,
            origin: None,
            cwd: Some(format!("/repo/{id}")),
            title: title.map(str::to_owned),
            projections: None,
            pending_input: Vec::new(),
        }
    }

    fn workspace(id: &str, title: &str, path: &str, session_ids: &[&str]) -> WorkspaceRecord {
        WorkspaceRecord {
            id: id.to_owned(),
            path: path.to_owned(),
            title: title.to_owned(),
            session_ids: session_ids.iter().map(|s| (*s).to_owned()).collect(),
            created_at: "2026-01-01T00:00:00Z".to_owned(),
            updated_at: "2026-01-01T00:00:00Z".to_owned(),
        }
    }

    #[test]
    fn merges_session_list_workspace_follow_and_live_control_events() {
        let mut catalog = SessionCatalog::new(Some("local".to_owned()));
        catalog.apply_session_list(vec![
            summary("sess-cold", Some("Cold History"), 100, false),
            summary("sess-live", Some("Initial Title"), 200, true),
            summary("sess-archived", Some("Old Bug"), 300, false),
        ]);

        catalog.apply_workspace_event(WorkspaceFollowEvent::Baseline(WorkspaceSnapshot {
            items: vec![
                workspace(
                    "ws-a",
                    "Metis",
                    "/home/dev/metis",
                    &["sess-cold", "sess-live"],
                ),
                workspace("ws-b", "Docs", "/home/dev/docs", &["sess-archived"]),
            ],
            archived_session_ids: vec!["sess-archived".to_owned()],
            pinned_session_ids: vec!["sess-cold".to_owned()],
        }));

        // Live session/control baseline + incremental projection updates live session without
        // clobbering cold session from session/list.
        let mut baseline_values = HashMap::new();
        baseline_values.insert("title".to_owned(), json!("Baseline Live Title"));
        let mut projections = HashMap::new();
        projections.insert(
            "sess-live".to_owned(),
            SessionProjectionBaseline {
                as_of_seq: 4,
                values: baseline_values,
            },
        );
        catalog.apply_control_event(SessionControlEvent::Baseline { projections });

        catalog.apply_control_event(SessionControlEvent::Projection {
            session_id: "sess-live".to_owned(),
            seq: 7,
            changes: vec![
                SessionProjectionChange {
                    key: "title".to_owned(),
                    val: json!("Updated Live Title"),
                },
                SessionProjectionChange {
                    key: "running".to_owned(),
                    val: json!(false),
                },
            ],
        });

        // Stale lower seq is ignored.
        catalog.apply_control_event(SessionControlEvent::Projection {
            session_id: "sess-live".to_owned(),
            seq: 5,
            changes: vec![SessionProjectionChange {
                key: "title".to_owned(),
                val: json!("Stale Title"),
            }],
        });

        // Reorder, upsert, remove workspace events.
        catalog.apply_workspace_event(WorkspaceFollowEvent::Upsert(workspace(
            "ws-c",
            "Scratch",
            "/tmp/scratch",
            &[],
        )));
        catalog.apply_workspace_event(WorkspaceFollowEvent::Order {
            workspace_ids: vec!["ws-b".to_owned(), "ws-a".to_owned(), "ws-c".to_owned()],
        });
        catalog.apply_workspace_event(WorkspaceFollowEvent::Remove {
            workspace_id: "ws-c".to_owned(),
        });

        let attached = HashSet::from(["sess-live".to_owned()]);
        let groups = catalog.visible_workspaces_and_sessions(&CatalogFilter::default(), &attached);
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0].workspace_id.as_deref(), Some("ws-b"));
        assert_eq!(groups[0].sessions.len(), 0);
        assert_eq!(groups[0].archived_count, 1);

        assert_eq!(groups[1].workspace_id.as_deref(), Some("ws-a"));
        assert_eq!(groups[1].sessions.len(), 2);
        // Pinned sess-cold comes ahead of newer sess-live.
        assert_eq!(groups[1].sessions[0].session_id, "sess-cold");
        assert_eq!(groups[1].sessions[0].title, "Cold History");
        assert!(groups[1].sessions[0].pinned);
        assert!(!groups[1].sessions[0].is_attached);

        assert_eq!(groups[1].sessions[1].session_id, "sess-live");
        assert_eq!(groups[1].sessions[1].title, "Updated Live Title");
        assert!(!groups[1].sessions[1].running);
        assert!(groups[1].sessions[1].is_attached);
    }

    #[test]
    fn pinned_ordering_and_archived_visibility_toggle() {
        let mut catalog = SessionCatalog::new(None);
        catalog.apply_session_list(vec![
            summary("s1", Some("First"), 10, false),
            summary("s2", Some("Second"), 50, false),
            summary("s3", Some("Third"), 30, false),
            summary("s4", Some("Fourth Archived"), 90, false),
        ]);
        catalog.apply_workspace_event(WorkspaceFollowEvent::Baseline(WorkspaceSnapshot {
            items: vec![workspace("ws", "Main", "/repo", &["s1", "s2", "s3", "s4"])],
            archived_session_ids: vec![],
            pinned_session_ids: vec![],
        }));

        catalog.apply_workspace_event(WorkspaceFollowEvent::Pinned {
            pinned_session_ids: vec!["s3".to_owned(), "s1".to_owned()],
        });
        catalog.apply_workspace_event(WorkspaceFollowEvent::Archived {
            archived_session_ids: vec!["s4".to_owned()],
        });

        let attached = HashSet::new();
        let hidden = catalog.visible_workspaces_and_sessions(&CatalogFilter::default(), &attached);
        let hidden_ids: Vec<&str> = hidden[0]
            .sessions
            .iter()
            .map(|entry| entry.session_id.as_str())
            .collect();
        assert_eq!(hidden_ids, vec!["s3", "s1", "s2"]);
        assert_eq!(hidden[0].archived_count, 1);

        let shown = catalog.visible_workspaces_and_sessions(
            &CatalogFilter {
                include_archived: true,
                ..CatalogFilter::default()
            },
            &attached,
        );
        let shown_ids: Vec<&str> = shown[0]
            .sessions
            .iter()
            .map(|entry| entry.session_id.as_str())
            .collect();
        assert_eq!(shown_ids, vec!["s3", "s1", "s2", "s4"]);
        assert!(shown[0].sessions[3].archived);
        assert!(!shown[0].sessions[3].pinned);
    }

    #[test]
    fn dual_layer_search_matches_titles_cjk_and_fresh_overlay_only() {
        let mut catalog = SessionCatalog::new(None);
        catalog.apply_session_list(vec![
            summary("s-title", Some("排查 Rust 借用检查"), 200, false),
            summary("s-body", Some("General Chat"), 300, false),
            summary("s-miss", Some("Unrelated"), 400, false),
        ]);
        catalog.apply_workspace_event(WorkspaceFollowEvent::Baseline(WorkspaceSnapshot {
            items: vec![workspace(
                "ws",
                "Metis",
                "/work/metis",
                &["s-title", "s-body", "s-miss"],
            )],
            archived_session_ids: vec![],
            pinned_session_ids: vec![],
        }));

        // Populate search overlay for query "借用".
        catalog.search_overlay_mut().begin_search("借用");
        assert!(catalog.search_overlay_mut().apply_result(
            "借用",
            SessionSearchResult {
                items: vec![SessionSearchHit {
                    session_id: "s-body".to_owned(),
                    snippet: "...讨论了生命周期与借用规则...".to_owned(),
                }],
                has_more: false,
            },
        ));

        let attached = HashSet::new();
        let matched = catalog.visible_workspaces_and_sessions(
            &CatalogFilter {
                query: " 借用 ".to_owned(),
                ..CatalogFilter::default()
            },
            &attached,
        );
        assert_eq!(matched.len(), 1);
        let ids: Vec<&str> = matched[0]
            .sessions
            .iter()
            .map(|entry| entry.session_id.as_str())
            .collect();
        assert_eq!(ids, vec!["s-body", "s-title"]);
        assert_eq!(
            matched[0].sessions[0].search_snippet.as_deref(),
            Some("...讨论了生命周期与借用规则...")
        );
        assert_eq!(matched[0].sessions[1].search_snippet, None);

        // Changing filter query ignores stale overlay hits for "借用".
        let stale_check = catalog.visible_workspaces_and_sessions(
            &CatalogFilter {
                query: "rust".to_owned(),
                ..CatalogFilter::default()
            },
            &attached,
        );
        assert_eq!(stale_check.len(), 1);
        assert_eq!(stale_check[0].sessions.len(), 1);
        assert_eq!(stale_check[0].sessions[0].session_id, "s-title");
        assert_eq!(stale_check[0].sessions[0].search_snippet, None);

        // Stale async response for an older query is rejected.
        catalog.search_overlay_mut().begin_search("rust");
        assert!(!catalog.search_overlay_mut().apply_result(
            "借用",
            SessionSearchResult {
                items: vec![SessionSearchHit {
                    session_id: "s-miss".to_owned(),
                    snippet: "stale".to_owned(),
                }],
                has_more: false,
            },
        ));
    }

    #[test]
    fn fork_upsert_and_remove_update_catalog_optimistically() {
        let mut catalog = SessionCatalog::new(Some("local".to_owned()));
        catalog.apply_workspace_event(WorkspaceFollowEvent::Baseline(WorkspaceSnapshot {
            items: vec![workspace("ws", "Metis", "/repo/metis", &["orig"])],
            archived_session_ids: vec![],
            pinned_session_ids: vec![],
        }));
        catalog.upsert_local_session(LocalSessionUpsert {
            session_id: "orig".to_owned(),
            workspace_id: Some("ws".to_owned()),
            title: Some("Original".to_owned()),
            updated_at: Some(100),
            running: Some(false),
            blank: Some(false),
            cwd: Some("/repo/metis".to_owned()),
            parent_session_id: None,
            host_id: Some("local".to_owned()),
        });

        catalog.note_forked_session(
            "orig",
            "fork-1",
            Some("Forked Branch".to_owned()),
            Some(150),
        );

        let groups =
            catalog.visible_workspaces_and_sessions(&CatalogFilter::default(), &HashSet::new());
        assert_eq!(groups[0].sessions.len(), 2);
        assert_eq!(groups[0].sessions[0].session_id, "fork-1");
        assert_eq!(
            groups[0].sessions[0].parent_session_id.as_deref(),
            Some("orig")
        );

        catalog.remove_session("fork-1");
        let groups_after =
            catalog.visible_workspaces_and_sessions(&CatalogFilter::default(), &HashSet::new());
        assert_eq!(groups_after[0].sessions.len(), 1);
        assert_eq!(groups_after[0].sessions[0].session_id, "orig");
    }

    #[test]
    fn active_session_lru_evicts_oldest_unprotected_and_respects_cap() {
        let mut lru = ActiveSessionLru::new(16);
        for index in 0..16 {
            lru.touch(&format!("s-{index:02}"));
        }
        assert_eq!(lru.len(), 16);

        // Touch s-00 so s-01 becomes the least-recently-used.
        lru.touch("s-00");

        // Protect s-01 (e.g., pending approval) and s-02 (active streaming turn).
        let protected = HashSet::from([
            "s-01".to_owned(),
            "s-02".to_owned(),
            "s-15".to_owned(), // currently selected
        ]);
        assert!(lru.can_make_room_for_one(&protected));
        assert_eq!(lru.plan_evictions(&protected), vec!["s-03".to_owned()]);

        assert!(lru.remove("s-03"));
        assert_eq!(lru.len(), 15);
        // With 15 active and cap 16, no eviction is needed to attach one more.
        assert_eq!(lru.plan_evictions(&protected), Vec::<String>::new());

        // Refill to 16 and protect every single active session.
        lru.touch("s-16");
        let all_protected: HashSet<String> = (0..=16).map(|i| format!("s-{i:02}")).collect();
        assert!(!lru.can_make_room_for_one(&all_protected));
        assert_eq!(lru.plan_evictions(&all_protected), Vec::<String>::new());
    }

    #[test]
    fn optimistic_archive_pin_overlay_error_and_host_filter_behave_consistently() {
        let mut catalog = SessionCatalog::new(Some("host-a".to_owned()));
        catalog.apply_session_list(vec![summary("s1", Some("Alpha"), 10, false)]);
        catalog.apply_workspace_event(WorkspaceFollowEvent::Baseline(WorkspaceSnapshot {
            items: vec![workspace("ws", "Repo", "/repo", &["s1"])],
            archived_session_ids: vec![],
            pinned_session_ids: vec![],
        }));

        catalog.set_session_pinned("s1", true);
        assert!(catalog.is_pinned("s1"));
        // Archiving clears pinned status; pinning an archived session is a no-op.
        catalog.set_session_archived("s1", true);
        assert!(catalog.is_archived("s1"));
        assert!(!catalog.is_pinned("s1"));
        catalog.set_session_pinned("s1", true);
        assert!(!catalog.is_pinned("s1"));
        catalog.set_session_archived("s1", false);
        assert!(!catalog.is_archived("s1"));

        // Host filter excludes mismatched hosts.
        let wrong_host = catalog.visible_workspaces_and_sessions(
            &CatalogFilter {
                host_id: Some("host-b".to_owned()),
                ..CatalogFilter::default()
            },
            &HashSet::new(),
        );
        assert_eq!(wrong_host[0].sessions.len(), 0);

        // Search overlay error & clear lifecycle.
        catalog.search_overlay_mut().begin_search("alpha");
        assert!(catalog.search_overlay().loading);
        assert!(!catalog.search_overlay_mut().apply_error("beta", "stale"));
        assert!(catalog.search_overlay_mut().apply_error("alpha", "timeout"));
        assert!(!catalog.search_overlay().loading);
        assert_eq!(catalog.search_overlay().error.as_deref(), Some("timeout"));
        catalog.search_overlay_mut().clear();
        assert_eq!(catalog.search_overlay().query, "");
        assert_eq!(catalog.search_overlay().error, None);

        let lru = ActiveSessionLru::default();
        assert_eq!(lru.max_active(), 16);
        assert!(lru.is_empty());
    }

    #[test]
    fn pending_input_and_baseline_user_questions_order_attention_and_skip_archived() {
        let mut catalog = SessionCatalog::new(Some("local".to_owned()));
        let mut approval_summary = summary("s-approval", Some("Approve Deploy"), 100, true);
        approval_summary.pending_input =
            vec![SessionPendingInput::Question, SessionPendingInput::Approval];
        let mut other_summary = summary("s-other", Some("Needs Input"), 250, true);
        other_summary.pending_input = vec![SessionPendingInput::Other];
        let mut archived_summary = summary("s-archived", Some("Archived Question"), 400, false);
        archived_summary.pending_input = vec![SessionPendingInput::Question];

        catalog.apply_session_list(vec![
            approval_summary,
            summary("s-question", Some("Deploy Config"), 200, true),
            other_summary,
            archived_summary,
        ]);
        catalog.apply_workspace_event(WorkspaceFollowEvent::Baseline(WorkspaceSnapshot {
            items: vec![workspace(
                "ws-1",
                "Metis",
                "/repo/metis",
                &["s-approval", "s-question", "s-other", "s-archived"],
            )],
            archived_session_ids: vec!["s-archived".to_owned()],
            pinned_session_ids: vec![],
        }));

        let mut baseline_values = HashMap::new();
        baseline_values.insert(
            "userQuestions".to_owned(),
            json!({
                "active": [{
                    "callId": "call_1",
                    "state": "open",
                    "questions": [{
                        "id": "q-1",
                        "header": "Deploy",
                        "question": "Choose a target environment"
                    }]
                }],
                "settled": []
            }),
        );
        let mut projections = HashMap::new();
        projections.insert(
            "s-question".to_owned(),
            SessionProjectionBaseline {
                as_of_seq: 3,
                values: baseline_values,
            },
        );
        catalog.apply_control_event(SessionControlEvent::Baseline { projections });

        let attached = HashSet::from(["s-approval".to_owned()]);
        let attention = catalog.sessions_needing_attention(&attached);
        let ids: Vec<&str> = attention.iter().map(|e| e.session_id.as_str()).collect();
        // Approval precedes Question, which precedes Other; archived sessions are excluded.
        assert_eq!(ids, vec!["s-approval", "s-question", "s-other"]);
        assert_eq!(
            attention[0].pending_input(),
            &[SessionPendingInput::Question, SessionPendingInput::Approval]
        );
        assert!(attention[0].has_pending_question());
        assert_eq!(
            attention[0].pending_attention_kind(),
            Some(SessionPendingInput::Approval)
        );
        assert!(attention[1].has_pending_question());
        assert_eq!(
            attention[1].pending_question_title(),
            Some("Choose a target environment")
        );
        assert_eq!(
            attention[1].pending_attention_kind(),
            Some(SessionPendingInput::Question)
        );
        assert!(!attention[2].has_pending_question());
        assert_eq!(
            attention[2].pending_attention_kind(),
            Some(SessionPendingInput::Other)
        );
    }

    #[test]
    fn control_projection_user_questions_sets_preserves_unknown_and_clears() {
        let mut catalog = SessionCatalog::new(Some("local".to_owned()));
        catalog.apply_session_list(vec![summary("s-q", Some("Deploy Config"), 200, true)]);
        let attached = HashSet::new();

        // Incremental projection activates pending question.
        catalog.apply_control_event(SessionControlEvent::Projection {
            session_id: "s-q".to_owned(),
            seq: 2,
            changes: vec![SessionProjectionChange {
                key: "userQuestions".to_owned(),
                val: json!({
                    "active": [{
                        "callId": "call_1",
                        "state": "open",
                        "questions": [{ "id": "q-1", "question": "Approve rollout?" }]
                    }],
                    "settled": []
                }),
            }],
        });
        let active = catalog.sessions_needing_attention(&attached);
        assert_eq!(active.len(), 1);
        assert!(active[0].has_pending_question());
        assert_eq!(active[0].pending_question_title(), Some("Approve rollout?"));

        // Unknown/future shape is ignored without clobbering existing pending state.
        catalog.apply_control_event(SessionControlEvent::Projection {
            session_id: "s-q".to_owned(),
            seq: 3,
            changes: vec![SessionProjectionChange {
                key: "userQuestions".to_owned(),
                val: json!({ "futureSchema": true }),
            }],
        });
        let still_active = catalog.sessions_needing_attention(&attached);
        assert_eq!(still_active.len(), 1);
        assert_eq!(
            still_active[0].pending_question_title(),
            Some("Approve rollout?")
        );

        // Settled/empty active list clears pending question.
        catalog.apply_control_event(SessionControlEvent::Projection {
            session_id: "s-q".to_owned(),
            seq: 4,
            changes: vec![SessionProjectionChange {
                key: "userQuestions".to_owned(),
                val: json!({
                    "active": [],
                    "settled": [{ "callId": "call_1", "answers": [] }]
                }),
            }],
        });
        assert_eq!(catalog.sessions_needing_attention(&attached), Vec::new());

        // Re-activating with header fallback and clearing with null.
        catalog.apply_control_event(SessionControlEvent::Projection {
            session_id: "s-q".to_owned(),
            seq: 5,
            changes: vec![SessionProjectionChange {
                key: "userQuestions".to_owned(),
                val: json!({
                    "active": [{
                        "callId": "call_2",
                        "state": "continued",
                        "questions": [{ "id": "q-2", "header": "Plan Review" }]
                    }],
                    "settled": []
                }),
            }],
        });
        let reactivated = catalog.sessions_needing_attention(&attached);
        assert_eq!(reactivated.len(), 1);
        assert_eq!(reactivated[0].pending_question_title(), Some("Plan Review"));

        catalog.apply_control_event(SessionControlEvent::Projection {
            session_id: "s-q".to_owned(),
            seq: 6,
            changes: vec![SessionProjectionChange {
                key: "userQuestions".to_owned(),
                val: serde_json::Value::Null,
            }],
        });
        assert_eq!(catalog.sessions_needing_attention(&attached), Vec::new());
    }

    #[test]
    fn remote_host_id_propagates_without_local_leakage() {
        let remote_host = "ssh:dev@linux";
        let mut catalog = SessionCatalog::new(Some(remote_host.to_owned()));
        catalog.apply_session_list(vec![summary("s-remote-1", Some("Remote Build"), 200, true)]);
        catalog.apply_workspace_event(WorkspaceFollowEvent::Baseline(WorkspaceSnapshot {
            items: vec![workspace(
                "ws-remote",
                "Remote Repo",
                "/srv/repo",
                &["s-remote-1"],
            )],
            archived_session_ids: vec![],
            pinned_session_ids: vec![],
        }));
        catalog.upsert_local_session(LocalSessionUpsert {
            session_id: "s-remote-2".to_owned(),
            workspace_id: Some("ws-remote".to_owned()),
            title: Some("Remote Follow-up".to_owned()),
            updated_at: Some(300),
            running: Some(false),
            blank: Some(false),
            cwd: Some("/srv/repo".to_owned()),
            parent_session_id: None,
            host_id: None,
        });
        catalog.note_forked_session(
            "s-remote-1",
            "s-remote-fork".to_owned(),
            Some("Remote Fork".to_owned()),
            Some(400),
        );

        let attached = HashSet::new();
        let remote_groups = catalog.visible_workspaces_and_sessions(
            &CatalogFilter {
                host_id: Some(remote_host.to_owned()),
                ..CatalogFilter::default()
            },
            &attached,
        );
        assert_eq!(remote_groups.len(), 1);
        let remote_ids: Vec<&str> = remote_groups[0]
            .sessions
            .iter()
            .map(|entry| entry.session_id.as_str())
            .collect();
        assert_eq!(
            remote_ids,
            vec!["s-remote-fork", "s-remote-2", "s-remote-1"]
        );

        // Filtering for `"local"` must yield zero sessions (no host leakage).
        let local_groups = catalog.visible_workspaces_and_sessions(
            &CatalogFilter {
                host_id: Some("local".to_owned()),
                ..CatalogFilter::default()
            },
            &attached,
        );
        assert!(local_groups.iter().all(|group| group.sessions.is_empty()));
    }
}
