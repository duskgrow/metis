//! Persistent desktop restore state (`<stateRoot>/workbench-state.json`) and
//! bounded cold-session UI state caches for the native Workbench.
//!
//! All filesystem paths and clocks are injected through [`RestoreStateStore`] so
//! persistence remains deterministic and isolated in unit tests.

use std::{
    cell::Cell,
    cmp::Reverse,
    collections::{BTreeMap, BTreeSet, VecDeque},
    fs::{self, OpenOptions},
    io::{self, Write as _},
    path::{Path, PathBuf},
    rc::Rc,
    time::{SystemTime, UNIX_EPOCH},
};

use serde_json::{Map, Value};

use super::session_catalog::{CatalogWorkspaceGroup, DEFAULT_MAX_ACTIVE_SESSIONS};

/// Current on-disk JSON schema version for `workbench-state.json`.
pub(super) const RESTORE_STATE_SCHEMA_VERSION: u32 = 1;
/// File name stored directly beneath `<stateRoot>`.
pub(super) const RESTORE_STATE_FILE_NAME: &str = "workbench-state.json";
/// Hard upper bound on restored/persisted attached sessions (mirrors `MAX_LOCAL_SESSIONS`).
pub(super) const MAX_PERSISTED_ATTACHED_SESSIONS: usize = DEFAULT_MAX_ACTIVE_SESSIONS;
/// Maximum number of per-session composer drafts preserved in memory and on disk.
pub(super) const MAX_PRESERVED_DRAFTS: usize = 64;
/// Maximum number of per-session scroll positions preserved in memory and on disk.
pub(super) const MAX_PRESERVED_SCROLL_POSITIONS: usize = 64;
/// Maximum UTF-8 byte length persisted for any single composer draft.
pub(super) const MAX_PERSISTED_DRAFT_BYTES: usize = 32 * 1024;

const MAX_ID_BYTES: usize = 512;
const MAX_WORKSPACE_ROOT_BYTES: usize = 4096;
const MAX_RESTORE_STATE_FILE_BYTES: u64 = 4 * 1024 * 1024;

/// Injected wall-clock seam so `updatedAtMs` timestamps stay deterministic in tests.
pub(super) type ClockFn = Rc<dyn Fn() -> SystemTime>;

/// Saved timeline reading anchor preserved across 16-session LRU eviction and
/// desktop restarts.
///
/// In-memory LRU eviction preserves both the virtual row index and exact
/// intra-row pixel offset; on-disk persistence stores the row index as `f32`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct SavedScrollPosition {
    pub(super) item_ix: usize,
    pub(super) offset_in_item: f32,
}

impl SavedScrollPosition {
    /// Restores a row-level reading anchor from a persisted `scrollPositions` value.
    #[must_use]
    pub(super) fn from_persisted(position: f32) -> Self {
        Self {
            item_ix: scroll_position_to_row_index(position),
            offset_in_item: 0.0,
        }
    }

    /// Converts this reading anchor to its persisted `f32` row offset.
    #[must_use]
    pub(super) fn to_persisted(self) -> f32 {
        let clamped = u16::try_from(self.item_ix).unwrap_or(u16::MAX);
        f32::from(clamped)
    }
}

/// Bounded LRU map keyed by `session_id` used to retain lightweight per-session
/// UI state (draft text and scroll anchors) across 16-session live eviction
/// without keeping heavy GPUI entities alive.
#[derive(Clone, Debug)]
pub(super) struct BoundedSessionCache<T> {
    capacity: usize,
    entries: BTreeMap<String, T>,
    /// Front is least-recently-used; back is most-recently-used.
    order: VecDeque<String>,
}

impl<T> BoundedSessionCache<T> {
    #[must_use]
    pub(super) fn new(capacity: usize) -> Self {
        Self {
            capacity,
            entries: BTreeMap::new(),
            order: VecDeque::with_capacity(capacity),
        }
    }

    pub(super) fn insert(&mut self, session_id: String, value: T) {
        if self.capacity == 0 || !is_valid_id(&session_id) {
            return;
        }
        if let Some(pos) = self.order.iter().position(|id| id == &session_id) {
            self.order.remove(pos);
        }
        self.order.push_back(session_id.clone());
        self.entries.insert(session_id, value);
        while self.entries.len() > self.capacity {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            self.entries.remove(&oldest);
        }
    }

    #[must_use]
    pub(super) fn get(&self, session_id: &str) -> Option<&T> {
        self.entries.get(session_id)
    }

    pub(super) fn remove(&mut self, session_id: &str) -> Option<T> {
        if let Some(pos) = self.order.iter().position(|id| id == session_id) {
            self.order.remove(pos);
        }
        self.entries.remove(session_id)
    }

    pub(super) fn retain_known(&mut self, mut keep: impl FnMut(&str) -> bool) {
        self.entries.retain(|id, _| keep(id));
        self.order.retain(|id| self.entries.contains_key(id));
    }

    pub(super) fn iter(&self) -> impl Iterator<Item = (&String, &T)> {
        self.entries.iter()
    }
}

/// Versioned desktop Workbench restoration snapshot stored at
/// `<stateRoot>/workbench-state.json`.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct WorkbenchRestoreState {
    pub(super) schema_version: u32,
    pub(super) updated_at_ms: Option<u64>,
    pub(super) selected_session_id: Option<String>,
    pub(super) selected_workspace_root: Option<String>,
    /// Ordered most-recently-used first; strictly capped to
    /// [`MAX_PERSISTED_ATTACHED_SESSIONS`] (16) on normalize and load.
    pub(super) attached_session_ids: Vec<String>,
    /// Non-empty composer drafts keyed by `session_id`.
    pub(super) drafts: BTreeMap<String, String>,
    /// Optional saved scroll row positions keyed by `session_id`.
    pub(super) scroll_positions: BTreeMap<String, f32>,
}

impl Default for WorkbenchRestoreState {
    fn default() -> Self {
        Self {
            schema_version: RESTORE_STATE_SCHEMA_VERSION,
            updated_at_ms: None,
            selected_session_id: None,
            selected_workspace_root: None,
            attached_session_ids: Vec::new(),
            drafts: BTreeMap::new(),
            scroll_positions: BTreeMap::new(),
        }
    }
}

impl WorkbenchRestoreState {
    /// Returns whether this restored snapshot carries a session or workspace
    /// preference that should steer initial startup selection.
    #[must_use]
    pub(super) fn has_restore_target(&self) -> bool {
        self.selected_session_id.is_some()
            || self.selected_workspace_root.is_some()
            || !self.attached_session_ids.is_empty()
    }

    /// Compares semantic restore state while ignoring `updated_at_ms` so
    /// unchanged snapshots skip redundant disk writes.
    #[must_use]
    pub(super) fn same_content(&self, other: &Self) -> bool {
        self.schema_version == other.schema_version
            && self.selected_session_id == other.selected_session_id
            && self.selected_workspace_root == other.selected_workspace_root
            && self.attached_session_ids == other.attached_session_ids
            && self.drafts == other.drafts
            && self.scroll_positions == other.scroll_positions
    }

    /// Enforces schema version, 16-session cap, non-empty draft pruning,
    /// finite scroll filtering, and bounded map sizes in place.
    pub(super) fn normalize(&mut self) {
        self.schema_version = RESTORE_STATE_SCHEMA_VERSION;
        if !self.selected_session_id.as_deref().is_some_and(is_valid_id) {
            self.selected_session_id = None;
        }
        if !self
            .selected_workspace_root
            .as_deref()
            .is_some_and(is_valid_workspace_root)
        {
            self.selected_workspace_root = None;
        }

        let mut seen_attached = BTreeSet::new();
        let mut normalized_attached = Vec::with_capacity(
            self.attached_session_ids
                .len()
                .min(MAX_PERSISTED_ATTACHED_SESSIONS),
        );
        for id in self.attached_session_ids.drain(..) {
            if !is_valid_id(&id) || !seen_attached.insert(id.clone()) {
                continue;
            }
            normalized_attached.push(id);
            if normalized_attached.len() >= MAX_PERSISTED_ATTACHED_SESSIONS {
                break;
            }
        }
        self.attached_session_ids = normalized_attached;

        let mut normalized_drafts = BTreeMap::new();
        for (id, draft) in std::mem::take(&mut self.drafts) {
            if !is_valid_id(&id) || draft.trim().is_empty() {
                continue;
            }
            let bounded = truncate_utf8_bytes(&draft, MAX_PERSISTED_DRAFT_BYTES).to_owned();
            if !bounded.trim().is_empty() {
                normalized_drafts.insert(id, bounded);
            }
        }
        bound_session_map(
            &mut normalized_drafts,
            MAX_PRESERVED_DRAFTS,
            self.selected_session_id.as_deref(),
            &self.attached_session_ids,
        );
        self.drafts = normalized_drafts;

        let mut normalized_scrolls = BTreeMap::new();
        for (id, position) in std::mem::take(&mut self.scroll_positions) {
            if !is_valid_id(&id) || !position.is_finite() || position < 0.0 {
                continue;
            }
            normalized_scrolls.insert(id, position);
        }
        bound_session_map(
            &mut normalized_scrolls,
            MAX_PRESERVED_SCROLL_POSITIONS,
            self.selected_session_id.as_deref(),
            &self.attached_session_ids,
        );
        self.scroll_positions = normalized_scrolls;
    }

    #[must_use]
    pub(super) fn to_json_value(&self) -> Value {
        let mut root = Map::with_capacity(7);
        root.insert(
            "schemaVersion".to_owned(),
            Value::from(RESTORE_STATE_SCHEMA_VERSION),
        );
        if let Some(updated_at_ms) = self.updated_at_ms {
            root.insert("updatedAtMs".to_owned(), Value::from(updated_at_ms));
        }
        if let Some(selected_session_id) = &self.selected_session_id {
            root.insert(
                "selectedSessionId".to_owned(),
                Value::String(selected_session_id.clone()),
            );
        }
        if let Some(selected_workspace_root) = &self.selected_workspace_root {
            root.insert(
                "selectedWorkspaceRoot".to_owned(),
                Value::String(selected_workspace_root.clone()),
            );
        }
        root.insert(
            "attachedSessionIds".to_owned(),
            Value::Array(
                self.attached_session_ids
                    .iter()
                    .cloned()
                    .map(Value::String)
                    .collect(),
            ),
        );
        let mut drafts = Map::with_capacity(self.drafts.len());
        for (session_id, draft) in &self.drafts {
            drafts.insert(session_id.clone(), Value::String(draft.clone()));
        }
        root.insert("drafts".to_owned(), Value::Object(drafts));

        let mut scroll_positions = Map::with_capacity(self.scroll_positions.len());
        for (session_id, position) in &self.scroll_positions {
            if let Some(number) = serde_json::Number::from_f64(f64::from(*position)) {
                scroll_positions.insert(session_id.clone(), Value::Number(number));
            }
        }
        root.insert(
            "scrollPositions".to_owned(),
            Value::Object(scroll_positions),
        );
        Value::Object(root)
    }

    #[must_use]
    pub(super) fn from_json_value(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let version = object
            .get("schemaVersion")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())?;
        if version != RESTORE_STATE_SCHEMA_VERSION {
            return None;
        }
        let updated_at_ms = object.get("updatedAtMs").and_then(Value::as_u64);
        let selected_session_id = object
            .get("selectedSessionId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let selected_workspace_root = object
            .get("selectedWorkspaceRoot")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let attached_session_ids = object
            .get("attachedSessionIds")
            .and_then(Value::as_array)
            .map_or_default(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_owned))
                    .collect()
            });
        let drafts = object
            .get("drafts")
            .and_then(Value::as_object)
            .map_or_default(|entries| {
                entries
                    .iter()
                    .filter_map(|(key, val)| {
                        val.as_str().map(|text| (key.clone(), text.to_owned()))
                    })
                    .collect()
            });
        let scroll_positions = object
            .get("scrollPositions")
            .and_then(Value::as_object)
            .map_or_default(|entries| {
                entries
                    .iter()
                    .filter_map(|(key, val)| {
                        let raw = val.as_f64()?;
                        if !raw.is_finite() || raw < 0.0 || raw > f64::from(f32::MAX) {
                            return None;
                        }
                        #[allow(clippy::cast_possible_truncation)]
                        Some((key.clone(), raw as f32))
                    })
                    .collect()
            });

        let mut state = Self {
            schema_version: version,
            updated_at_ms,
            selected_session_id,
            selected_workspace_root,
            attached_session_ids,
            drafts,
            scroll_positions,
        };
        state.normalize();
        Some(state)
    }

    #[must_use]
    pub(super) fn from_json_bytes(bytes: &[u8]) -> Self {
        serde_json::from_slice::<Value>(bytes)
            .ok()
            .and_then(|value| Self::from_json_value(&value))
            .unwrap_or_default()
    }
}

/// Default local Host identifier stored in projections and restore state.
pub(super) const LOCAL_HOST_ID: &str = "local";

/// Resolves the per-Host restore state file path beneath `state_root`.
///
/// The local Host retains `<stateRoot>/workbench-state.json` verbatim for
/// backwards compatibility; remote Hosts use a deterministic 64-bit FNV-1a hex
/// suffix so arbitrary SSH target strings (`user@host`, ports, aliases) map to
/// safe, isolated filenames on both Unix and Windows.
#[must_use]
pub(super) fn restore_state_path_for_host(state_root: &Path, host_id: &str) -> PathBuf {
    if host_id == LOCAL_HOST_ID {
        return state_root.join(RESTORE_STATE_FILE_NAME);
    }
    let hash = fnv1a_64(host_id.as_bytes());
    state_root.join(format!("workbench-state-{hash:016x}.json"))
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    const OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0100_0000_01b3;
    let mut hash = OFFSET_BASIS;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(PRIME);
    }
    hash
}

/// Atomic file store for `<stateRoot>/workbench-state.json` (and per-Host
/// remote equivalents) with injected path and clock seams.
#[derive(Clone)]
pub(super) struct RestoreStateStore {
    path: PathBuf,
    clock: ClockFn,
    temp_nonce: Rc<Cell<u64>>,
}

impl RestoreStateStore {
    #[must_use]
    pub(super) fn new(path: PathBuf, clock: ClockFn) -> Self {
        Self {
            path,
            clock,
            temp_nonce: Rc::new(Cell::new(0)),
        }
    }

    #[must_use]
    pub(super) fn for_host(state_root: &Path, host_id: &str, clock: ClockFn) -> Self {
        Self::new(restore_state_path_for_host(state_root, host_id), clock)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    #[must_use]
    pub(super) fn from_state_root(state_root: &Path, clock: ClockFn) -> Self {
        Self::for_host(state_root, LOCAL_HOST_ID, clock)
    }

    /// Loads and normalizes the persisted restore snapshot. Missing, unreadable,
    /// oversized, symlinked, or corrupt files degrade gracefully to empty state.
    #[must_use]
    pub(super) fn load(&self) -> WorkbenchRestoreState {
        let Ok(metadata) = fs::symlink_metadata(&self.path) else {
            return WorkbenchRestoreState::default();
        };
        if !metadata.file_type().is_file() || metadata.len() > MAX_RESTORE_STATE_FILE_BYTES {
            return WorkbenchRestoreState::default();
        }
        let Ok(bytes) = fs::read(&self.path) else {
            return WorkbenchRestoreState::default();
        };
        WorkbenchRestoreState::from_json_bytes(&bytes)
    }

    /// Atomically persists `state` using a private (`0600` on Unix) temporary
    /// file in the same directory followed by rename.
    pub(super) fn save(&self, state: &WorkbenchRestoreState) -> io::Result<()> {
        let mut normalized = state.clone();
        normalized.normalize();
        normalized.updated_at_ms = (self.clock)()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|elapsed| u64::try_from(elapsed.as_millis()).ok());

        if let Some(parent) = self.path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent)?;
        }

        let (temp_path, mut file) = self.create_temp_file()?;
        let write_result = (|| -> io::Result<()> {
            serde_json::to_writer_pretty(&mut file, &normalized.to_json_value())
                .map_err(io::Error::other)?;
            file.write_all(b"\n")?;
            file.sync_all()?;
            drop(file);

            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                fs::set_permissions(&temp_path, fs::Permissions::from_mode(0o600))?;
            }
            #[cfg(not(unix))]
            match fs::symlink_metadata(&self.path) {
                Ok(meta) if meta.file_type().is_symlink() => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "refusing to overwrite symlink restore state file",
                    ));
                }
                Ok(_) => {
                    fs::remove_file(&self.path)?;
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
            fs::rename(&temp_path, &self.path)?;
            Ok(())
        })();

        if write_result.is_err() {
            let _ = fs::remove_file(&temp_path);
        }
        write_result
    }

    fn create_temp_file(&self) -> io::Result<(PathBuf, fs::File)> {
        let parent = self
            .path
            .parent()
            .filter(|dir| !dir.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let file_name = self
            .path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(RESTORE_STATE_FILE_NAME);
        let pid = std::process::id();
        let nonce = self.temp_nonce.get().wrapping_add(1);
        self.temp_nonce.set(nonce);

        for attempt in 0_u32..64 {
            let candidate = parent.join(format!(".{file_name}.tmp.{pid}.{nonce}.{attempt}"));
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt as _;
                options.mode(0o600);
            }
            match options.open(&candidate) {
                Ok(file) => return Ok((candidate, file)),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error),
            }
        }
        Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "could not allocate a temporary file for workbench-state.json",
        ))
    }
}

/// Session selected for immediate startup restoration once the Host catalog loads.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct StartupRestoreTarget {
    pub(super) session_id: String,
    pub(super) workspace_id: Option<String>,
}

/// Resolves which session to select on startup given the persisted
/// [`WorkbenchRestoreState`] and the live [`CatalogWorkspaceGroup`] list:
///
/// 1. Saved `selected_session_id`, if present in the catalog.
/// 2. First surviving entry in `attached_session_ids` (recency-ordered, capped at 16).
/// 3. Most recent session belonging to `selected_workspace_root`, if any.
/// 4. Most recent session across the catalog.
#[must_use]
pub(super) fn plan_startup_restore(
    restored: &WorkbenchRestoreState,
    groups: &[CatalogWorkspaceGroup],
) -> Option<StartupRestoreTarget> {
    struct CatalogCandidate<'a> {
        session_id: &'a str,
        workspace_id: Option<&'a str>,
        workspace_path: Option<&'a str>,
        updated_at: Option<u64>,
    }

    let mut candidates = Vec::new();
    for group in groups {
        for entry in &group.sessions {
            candidates.push(CatalogCandidate {
                session_id: entry.session_id.as_str(),
                workspace_id: entry
                    .workspace_id
                    .as_deref()
                    .or(group.workspace_id.as_deref()),
                workspace_path: group.path.as_deref(),
                updated_at: entry.updated_at,
            });
        }
    }
    if candidates.is_empty() {
        return None;
    }

    let find_by_id = |target_id: &str| {
        candidates
            .iter()
            .find(|candidate| candidate.session_id == target_id)
            .map(|candidate| StartupRestoreTarget {
                session_id: candidate.session_id.to_owned(),
                workspace_id: candidate.workspace_id.map(str::to_owned),
            })
    };

    if let Some(saved_id) = restored.selected_session_id.as_deref()
        && let Some(found) = find_by_id(saved_id)
    {
        return Some(found);
    }

    for attached_id in restored
        .attached_session_ids
        .iter()
        .take(MAX_PERSISTED_ATTACHED_SESSIONS)
    {
        if let Some(found) = find_by_id(attached_id) {
            return Some(found);
        }
    }

    if let Some(saved_root) = restored.selected_workspace_root.as_deref()
        && let Some(found) = candidates
            .iter()
            .filter(|candidate| candidate.workspace_path == Some(saved_root))
            .min_by_key(|candidate| (Reverse(candidate.updated_at), candidate.session_id))
    {
        return Some(StartupRestoreTarget {
            session_id: found.session_id.to_owned(),
            workspace_id: found.workspace_id.map(str::to_owned),
        });
    }

    candidates
        .iter()
        .min_by_key(|candidate| (Reverse(candidate.updated_at), candidate.session_id))
        .map(|candidate| StartupRestoreTarget {
            session_id: candidate.session_id.to_owned(),
            workspace_id: candidate.workspace_id.map(str::to_owned),
        })
}

fn is_valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_ID_BYTES && !id.contains('\0')
}

fn is_valid_workspace_root(root: &str) -> bool {
    !root.is_empty() && root.len() <= MAX_WORKSPACE_ROOT_BYTES && !root.contains('\0')
}

fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn bound_session_map<V>(
    map: &mut BTreeMap<String, V>,
    max_entries: usize,
    selected_session_id: Option<&str>,
    attached_session_ids: &[String],
) {
    if map.len() <= max_entries {
        return;
    }
    let mut keep = BTreeSet::new();
    if let Some(selected) = selected_session_id
        && map.contains_key(selected)
    {
        keep.insert(selected.to_owned());
    }
    for id in attached_session_ids {
        if keep.len() >= max_entries {
            break;
        }
        if map.contains_key(id) {
            keep.insert(id.clone());
        }
    }
    for key in map.keys() {
        if keep.len() >= max_entries {
            break;
        }
        keep.insert(key.clone());
    }
    map.retain(|key, _| keep.contains(key));
}

fn scroll_position_to_row_index(position: f32) -> usize {
    if !position.is_finite() || position <= 0.0 {
        return 0;
    }
    // `u16::MAX` (65,535) exceeds any timeline row window and round-trips
    // losslessly through `f32`.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let index = position.floor().min(f32::from(u16::MAX)) as usize;
    index
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use metis::client::SessionSummary;

    use super::*;
    use crate::workbench::session::session_catalog::{CatalogFilter, SessionCatalog};

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(name: &str) -> Self {
            static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let seq = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "metis-restore-state-{name}-{}-{seq}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn fixed_clock(ms: u64) -> ClockFn {
        Rc::new(move || UNIX_EPOCH + Duration::from_millis(ms))
    }

    #[test]
    fn restore_state_atomic_round_trip_enforces_16_session_cap_and_prunes_empty_drafts() {
        let dir = TempDir::new("round-trip");
        let store = RestoreStateStore::from_state_root(&dir.path, fixed_clock(1_700_000_000_000));

        let mut attached: Vec<String> = (1..=22).map(|ix| format!("sess-{ix:02}")).collect();
        // Include a duplicate and an empty entry to verify deduplication & filtering.
        attached.insert(0, "sess-03".to_owned());
        attached.insert(2, String::new());

        let mut drafts = BTreeMap::new();
        drafts.insert("sess-01".to_owned(), "keep this draft".to_owned());
        drafts.insert("sess-02".to_owned(), String::new());
        drafts.insert("sess-03".to_owned(), "   \n\t  ".to_owned());
        drafts.insert(
            "sess-04".to_owned(),
            "x".repeat(MAX_PERSISTED_DRAFT_BYTES + 128),
        );

        let mut scroll_positions = BTreeMap::new();
        scroll_positions.insert("sess-01".to_owned(), 14.0);
        scroll_positions.insert("sess-02".to_owned(), 0.0);
        scroll_positions.insert("sess-bad-neg".to_owned(), -5.0);
        scroll_positions.insert("sess-bad-nan".to_owned(), f32::NAN);
        scroll_positions.insert("sess-bad-inf".to_owned(), f32::INFINITY);

        let state = WorkbenchRestoreState {
            schema_version: RESTORE_STATE_SCHEMA_VERSION,
            updated_at_ms: None,
            selected_session_id: Some("sess-03".to_owned()),
            selected_workspace_root: Some("/workspace/alpha".to_owned()),
            attached_session_ids: attached,
            drafts,
            scroll_positions,
        };
        store.save(&state).expect("atomic save succeeds");

        let saved_path = dir.path.join(RESTORE_STATE_FILE_NAME);
        assert!(saved_path.is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = fs::metadata(&saved_path)
                .expect("metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "workbench-state.json must be 0600 on Unix");
        }
        // Verify no leftover temporary files remain in <stateRoot>.
        let entries: Vec<String> = fs::read_dir(&dir.path)
            .expect("read dir")
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec![RESTORE_STATE_FILE_NAME.to_owned()]);

        let loaded = store.load();
        assert_eq!(loaded.schema_version, RESTORE_STATE_SCHEMA_VERSION);
        assert_eq!(loaded.updated_at_ms, Some(1_700_000_000_000));
        assert_eq!(loaded.selected_session_id.as_deref(), Some("sess-03"));
        assert_eq!(
            loaded.selected_workspace_root.as_deref(),
            Some("/workspace/alpha")
        );
        assert_eq!(
            loaded.attached_session_ids.len(),
            DEFAULT_MAX_ACTIVE_SESSIONS,
            "attached_session_ids must be strictly capped to 16"
        );
        // `sess-03` was first, followed by `sess-01`, `sess-02`, `sess-04`..`sess-16`.
        assert_eq!(loaded.attached_session_ids[0], "sess-03");
        assert_eq!(loaded.attached_session_ids[1], "sess-01");
        assert_eq!(loaded.attached_session_ids[2], "sess-02");
        assert_eq!(loaded.attached_session_ids[3], "sess-04");
        assert_eq!(
            loaded.drafts.get("sess-01").map(String::as_str),
            Some("keep this draft")
        );
        assert!(!loaded.drafts.contains_key("sess-02"));
        assert!(!loaded.drafts.contains_key("sess-03"));
        assert_eq!(
            loaded.drafts.get("sess-04").map(String::len),
            Some(MAX_PERSISTED_DRAFT_BYTES)
        );
        assert_eq!(loaded.scroll_positions.get("sess-01"), Some(&14.0));
        assert_eq!(loaded.scroll_positions.get("sess-02"), Some(&0.0));
        assert!(!loaded.scroll_positions.contains_key("sess-bad-neg"));
        assert!(!loaded.scroll_positions.contains_key("sess-bad-nan"));
        assert!(!loaded.scroll_positions.contains_key("sess-bad-inf"));
    }

    #[test]
    fn restore_state_degrades_gracefully_on_missing_corrupt_and_future_schema_files() {
        let dir = TempDir::new("corrupt");
        let store = RestoreStateStore::from_state_root(&dir.path, fixed_clock(10));

        // Missing file returns default empty state without error.
        assert_eq!(store.load(), WorkbenchRestoreState::default());

        // Truncated/corrupt JSON returns empty state.
        let path = dir.path.join(RESTORE_STATE_FILE_NAME);
        fs::write(&path, "{not valid json").expect("write corrupt");
        assert_eq!(store.load(), WorkbenchRestoreState::default());

        // Incompatible schema version degrades cleanly.
        fs::write(
            &path,
            r#"{"schemaVersion": 99, "selectedSessionId": "sess-1"}"#,
        )
        .expect("write future schema");
        assert_eq!(store.load(), WorkbenchRestoreState::default());

        // Over-cap attachedSessionIds hand-edited on disk are strictly truncated to 16 on load.
        let ids: Vec<String> = (1..=25).map(|ix| format!("\"s-{ix}\"")).collect();
        fs::write(
            &path,
            format!(
                r#"{{"schemaVersion": 1, "attachedSessionIds": [{}], "drafts": {{"s-1": "ok", "s-2": ""}}}}"#,
                ids.join(",")
            ),
        )
        .expect("write over-cap");
        let loaded = store.load();
        assert_eq!(loaded.attached_session_ids.len(), 16);
        assert_eq!(loaded.attached_session_ids[0], "s-1");
        assert_eq!(loaded.attached_session_ids[15], "s-16");
        assert_eq!(loaded.drafts.len(), 1);
        assert_eq!(loaded.drafts.get("s-1").map(String::as_str), Some("ok"));
    }

    #[test]
    fn bounded_session_cache_evicts_oldest_and_purges_deleted_sessions() {
        let mut cache = BoundedSessionCache::new(3);
        cache.insert("s1".to_owned(), "d1".to_owned());
        cache.insert("s2".to_owned(), "d2".to_owned());
        cache.insert("s3".to_owned(), "d3".to_owned());
        // Touch `s1` so `s2` becomes least-recently-used.
        cache.insert("s1".to_owned(), "d1-updated".to_owned());
        cache.insert("s4".to_owned(), "d4".to_owned());

        assert_eq!(cache.get("s2"), None);
        assert_eq!(cache.get("s1").map(String::as_str), Some("d1-updated"));
        assert_eq!(cache.get("s3").map(String::as_str), Some("d3"));
        assert_eq!(cache.get("s4").map(String::as_str), Some("d4"));

        cache.retain_known(|id| id == "s1" || id == "s4");
        assert_eq!(cache.get("s3"), None);
        assert_eq!(cache.get("s1").map(String::as_str), Some("d1-updated"));
        assert_eq!(cache.get("s4").map(String::as_str), Some("d4"));
    }

    #[test]
    fn plan_startup_restore_prefers_saved_session_and_falls_back_when_deleted() {
        let mut catalog = SessionCatalog::new(Some("local".to_owned()));
        catalog.apply_session_list(vec![
            SessionSummary {
                session_id: "s-old".to_owned(),
                title: Some("Old".to_owned()),
                updated_at: 100,
                running: false,
                blank: false,
                agent_available: true,
                cwd: Some("/repo/a".to_owned()),
                parent_session_id: None,
                origin: None,
                format_status: None,
                pending_input: Vec::new(),
                projections: None,
            },
            SessionSummary {
                session_id: "s-recent".to_owned(),
                title: Some("Recent".to_owned()),
                updated_at: 300,
                running: false,
                blank: false,
                agent_available: true,
                cwd: Some("/repo/b".to_owned()),
                parent_session_id: None,
                origin: None,
                format_status: None,
                pending_input: Vec::new(),
                projections: None,
            },
            SessionSummary {
                session_id: "s-mid".to_owned(),
                title: Some("Mid".to_owned()),
                updated_at: 200,
                running: false,
                blank: false,
                agent_available: true,
                cwd: Some("/repo/a".to_owned()),
                parent_session_id: None,
                origin: None,
                format_status: None,
                pending_input: Vec::new(),
                projections: None,
            },
        ]);
        let groups = catalog.visible_workspaces_and_sessions(
            &CatalogFilter::default(),
            &std::collections::HashSet::new(),
        );

        // Saved selection present in catalog -> restored directly even if not most recent.
        let saved_present = WorkbenchRestoreState {
            selected_session_id: Some("s-old".to_owned()),
            attached_session_ids: vec!["s-old".to_owned(), "s-mid".to_owned()],
            ..WorkbenchRestoreState::default()
        };
        let target = plan_startup_restore(&saved_present, &groups).expect("restore target");
        assert_eq!(target.session_id, "s-old");

        // Saved selection deleted -> falls back to surviving attached session in recency order.
        let saved_deleted_with_attached = WorkbenchRestoreState {
            selected_session_id: Some("s-gone".to_owned()),
            attached_session_ids: vec!["s-gone".to_owned(), "s-mid".to_owned()],
            ..WorkbenchRestoreState::default()
        };
        let target =
            plan_startup_restore(&saved_deleted_with_attached, &groups).expect("fallback attached");
        assert_eq!(target.session_id, "s-mid");

        // Saved selection & attached all gone -> falls back to globally most recent session.
        let saved_all_gone = WorkbenchRestoreState {
            selected_session_id: Some("s-gone".to_owned()),
            attached_session_ids: vec!["s-gone".to_owned()],
            ..WorkbenchRestoreState::default()
        };
        let target = plan_startup_restore(&saved_all_gone, &groups).expect("fallback recent");
        assert_eq!(target.session_id, "s-recent");

        // Empty catalog degrades cleanly to None.
        assert_eq!(plan_startup_restore(&saved_present, &[]), None);
    }

    #[test]
    fn restore_state_for_host_keeps_local_filename_and_isolates_remote_hosts() {
        let dir = TempDir::new("host-isolation");

        let local_path = restore_state_path_for_host(&dir.path, LOCAL_HOST_ID);
        assert_eq!(local_path, dir.path.join(RESTORE_STATE_FILE_NAME));

        let remote_a = "ssh:dev@linux";
        let remote_b = "ssh:ops@build-box:2222";
        let path_a = restore_state_path_for_host(&dir.path, remote_a);
        let path_a_repeat = restore_state_path_for_host(&dir.path, remote_a);
        let path_b = restore_state_path_for_host(&dir.path, remote_b);

        assert_eq!(path_a, path_a_repeat);
        assert_ne!(path_a, local_path);
        assert_ne!(path_b, local_path);
        assert_ne!(path_a, path_b);

        for path in [&path_a, &path_b] {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .expect("UTF-8 filename");
            let hex = name
                .strip_prefix("workbench-state-")
                .and_then(|rest| rest.strip_suffix(".json"))
                .expect("workbench-state-<16hex>.json filename");
            assert_eq!(hex.len(), 16);
            assert!(hex.bytes().all(|byte| byte.is_ascii_hexdigit()));
            assert!(!name.contains(':'));
            assert!(!name.contains('@'));
            assert!(!name.contains('/'));
        }

        let local_store = RestoreStateStore::for_host(&dir.path, LOCAL_HOST_ID, fixed_clock(10));
        let linux_store = RestoreStateStore::for_host(&dir.path, remote_a, fixed_clock(20));
        let build_store = RestoreStateStore::for_host(&dir.path, remote_b, fixed_clock(30));

        local_store
            .save(&WorkbenchRestoreState {
                selected_session_id: Some("local-sess".to_owned()),
                ..WorkbenchRestoreState::default()
            })
            .expect("save local");
        linux_store
            .save(&WorkbenchRestoreState {
                selected_session_id: Some("remote-a-sess".to_owned()),
                ..WorkbenchRestoreState::default()
            })
            .expect("save remote a");
        build_store
            .save(&WorkbenchRestoreState {
                selected_session_id: Some("remote-b-sess".to_owned()),
                ..WorkbenchRestoreState::default()
            })
            .expect("save remote b");

        assert_eq!(
            local_store.load().selected_session_id.as_deref(),
            Some("local-sess")
        );
        assert_eq!(
            linux_store.load().selected_session_id.as_deref(),
            Some("remote-a-sess")
        );
        assert_eq!(
            build_store.load().selected_session_id.as_deref(),
            Some("remote-b-sess")
        );
    }
}
