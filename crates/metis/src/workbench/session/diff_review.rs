use std::{
    collections::{BTreeMap, HashSet},
    fmt::Write as _,
    rc::Rc,
};

use gpui_kit::{
    AnyElement, App, ClipboardItem, Context, Entity, Render, Window,
    assets::IconName as AssetIconName,
    base::{Selectable as _, TestSupportExt as _},
    component::{
        Icon, IconName, Sizable as _,
        button::{Button, ButtonGroup, ButtonVariants as _},
        diff::{Diff, DiffFile, DiffFileStatus, DiffMode, DiffState},
        label::Label,
        spinner::Spinner,
    },
    div,
    prelude::*,
    px,
};
use metis::{
    client::{GitDiffFileResponse, GitStatusEntry},
    session_transport::{WorkspaceDiffMode, WorkspaceDiffOverview},
};

use super::{
    EffectResult, composer::sanitize_single_line, host_bridge::GitDiffResult,
    models_settings::TokensProvider,
};
use crate::workbench::theme::ResolvedTokens;

pub(super) const DEFAULT_DIFF_BUDGET_BYTES: u64 = 512 * 1024;
const MIN_HIT_TARGET: f32 = 24.;
const MAX_DISPLAY_PATH_BYTES: usize = 256;
const MAX_ERROR_COPY_BYTES: usize = 512;

pub(super) type RetryFileCallback = Rc<dyn Fn(String, &mut Window, &mut App)>;
pub(super) type RetryOverviewCallback = Rc<dyn Fn(&mut Window, &mut App)>;
pub(super) type ResolveCopyPathCallback = Rc<dyn Fn(&str, &App) -> String>;

/// Callbacks injected by `Workbench` so `DiffReview` stays decoupled from Host transport
/// while still using live semantic tokens and dispatching on-demand retries.
#[derive(Clone)]
pub(super) struct DiffReviewCallbacks {
    pub(super) tokens: TokensProvider,
    pub(super) on_retry_file: Option<RetryFileCallback>,
    pub(super) on_retry_overview: Option<RetryOverviewCallback>,
    pub(super) resolve_copy_path: Option<ResolveCopyPathCallback>,
}

/// Metadata recorded when the Host switched whole-workspace diff into `BudgetFallback`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct BudgetFallbackMeta {
    pub(super) limit_bytes: u64,
}

/// Non-color status category rendered in the `ReviewRail` file list.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ReviewFileKind {
    Modified,
    Added,
    Deleted,
    Renamed,
    Copied,
    Conflicted,
    Untracked,
    Unchanged,
}

impl ReviewFileKind {
    pub(super) const fn status_letter(self) -> &'static str {
        match self {
            Self::Added => "A",
            Self::Deleted => "D",
            Self::Modified => "M",
            Self::Renamed => "R",
            Self::Copied => "C",
            Self::Conflicted => "!",
            Self::Untracked => "?",
            Self::Unchanged => "U",
        }
    }

    pub(super) const fn status_label(self) -> &'static str {
        match self {
            Self::Added => "Added",
            Self::Deleted => "Deleted",
            Self::Modified => "Modified",
            Self::Renamed => "Renamed",
            Self::Copied => "Copied",
            Self::Conflicted => "Conflicted",
            Self::Untracked => "Untracked",
            Self::Unchanged => "Unchanged",
        }
    }

    fn from_diff_status(status: DiffFileStatus) -> Self {
        match status {
            DiffFileStatus::Added => Self::Added,
            DiffFileStatus::Deleted => Self::Deleted,
            DiffFileStatus::Renamed => Self::Renamed,
            DiffFileStatus::Copied => Self::Copied,
            DiffFileStatus::Conflicted => Self::Conflicted,
            DiffFileStatus::Unchanged => Self::Unchanged,
            _ => Self::Modified,
        }
    }

    const fn from_git_status(entry: &GitStatusEntry) -> Self {
        if entry.is_untracked() {
            return Self::Untracked;
        }
        let x = entry.index_status;
        let y = entry.worktree_status;
        if x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D') {
            Self::Conflicted
        } else if x == 'R' || y == 'R' {
            Self::Renamed
        } else if x == 'C' || y == 'C' {
            Self::Copied
        } else if x == 'D' || y == 'D' {
            Self::Deleted
        } else if x == 'A' || y == 'A' {
            Self::Added
        } else {
            Self::Modified
        }
    }
}

/// One deduplicated row in the unified `ReviewRail` file list (tracked + untracked).
#[derive(Clone)]
pub(super) struct ReviewFileEntry {
    pub(super) path: String,
    pub(super) display_path: String,
    pub(super) kind: ReviewFileKind,
    pub(super) untracked: bool,
    pub(super) counts: Option<(usize, usize)>,
    preloaded: Option<DiffFile>,
}

/// Resolved per-file on-demand diff payload cached inside `DiffReview`.
#[derive(Clone)]
pub(super) enum LoadedFileDiff {
    Patch {
        diff: Entity<DiffState>,
        truncated: bool,
        untracked: bool,
        total_bytes: Option<u64>,
        limit_bytes: Option<u64>,
    },
    Binary {
        untracked: bool,
        total_bytes: Option<u64>,
    },
    TruncatedWithoutPreview {
        untracked: bool,
        total_bytes: Option<u64>,
        limit_bytes: Option<u64>,
    },
    Empty {
        untracked: bool,
    },
}

/// Per-file on-demand load lifecycle inside `DiffReview`.
#[derive(Clone)]
pub(super) enum FileDiffLoadState {
    NotLoaded,
    Loading,
    Loaded(LoadedFileDiff),
    Error(String),
}

enum DiffStatus {
    Loading,
    Offline,
    Empty { stale: bool },
    Ready { stale: bool },
    Error(String),
}

enum ParsedSinglePatch {
    Files(Vec<DiffFile>),
    Binary,
    Empty,
    TruncatedWithoutPreview,
    Error(String),
}

pub(super) struct DiffReview {
    state: Entity<DiffState>,
    mode: DiffMode,
    request_id: Option<u64>,
    overview_generation: u64,
    status: DiffStatus,
    budget_fallback: Option<BudgetFallbackMeta>,
    entries: Vec<ReviewFileEntry>,
    selected_path: Option<String>,
    file_cache: BTreeMap<String, FileDiffLoadState>,
    copied_path: Option<String>,
    callbacks: DiffReviewCallbacks,
}

impl DiffReview {
    pub(super) fn new(
        request: Option<(u64, EffectResult)>,
        callbacks: DiffReviewCallbacks,
        cx: &mut Context<Self>,
    ) -> Self {
        let (request_id, overview_generation, status) = match request {
            Some((id, EffectResult::Recorded)) => (Some(id), id, DiffStatus::Loading),
            Some((id, EffectResult::Unavailable | EffectResult::PromptSubmitted)) => (
                None,
                id,
                DiffStatus::Error(
                    "Host connection is unavailable; the patch was not fetched.".to_owned(),
                ),
            ),
            None => (None, 0, DiffStatus::Offline),
        };
        Self {
            state: cx.new(|cx| DiffState::new(Vec::<DiffFile>::new(), cx)),
            mode: DiffMode::Unified,
            request_id,
            overview_generation,
            status,
            budget_fallback: None,
            entries: Vec::new(),
            selected_path: None,
            file_cache: BTreeMap::new(),
            copied_path: None,
            callbacks,
        }
    }

    pub(super) fn begin_overview_load(&mut self, generation: u64, cx: &mut Context<Self>) {
        self.request_id = Some(generation);
        self.overview_generation = generation;
        self.status = DiffStatus::Loading;
        self.budget_fallback = None;
        self.entries.clear();
        self.file_cache.clear();
        self.copied_path = None;
        cx.notify();
    }

    pub(super) fn complete(&mut self, result: GitDiffResult, cx: &mut Context<Self>) {
        if self.request_id != Some(result.request_id) {
            return;
        }
        let generation = result.request_id;
        let outcome = match result.error_message() {
            Some(message) => Err(message),
            None => match result.result {
                Ok(patch) => Ok(WorkspaceDiffOverview {
                    mode: WorkspaceDiffMode::FullPatch(patch),
                    entries: Vec::new(),
                }),
                Err(error) => Err(format!("Host git/diff request failed: {error}")),
            },
        };
        let _ = self.complete_overview(generation, outcome, cx);
    }

    /// Apply a completed `WorkspaceDiffOverview` for `generation`, resetting stale
    /// per-file cache entries. Returns `Some(path)` when a file should be fetched on
    /// demand immediately (such as the initial selection in `BudgetFallback` or an
    /// untracked-only workspace).
    pub(super) fn complete_overview(
        &mut self,
        generation: u64,
        result: Result<WorkspaceDiffOverview, String>,
        cx: &mut Context<Self>,
    ) -> Option<String> {
        if self.request_id != Some(generation) || self.overview_generation != generation {
            return None;
        }
        self.request_id = None;
        self.file_cache.clear();
        self.copied_path = None;

        let overview = match result {
            Ok(overview) => overview,
            Err(error) => {
                self.entries.clear();
                self.budget_fallback = None;
                self.selected_path = None;
                self.state
                    .update(cx, |state, cx| state.set_files(Vec::new(), cx));
                self.status = DiffStatus::Error(sanitize_error_copy(&error));
                cx.notify();
                return None;
            }
        };

        let (preloaded_files, budget_fallback) = match overview.mode {
            WorkspaceDiffMode::FullPatch(patch) => match DiffFile::parse(&patch) {
                Ok(files) => (files, None),
                Err(error) => {
                    self.entries.clear();
                    self.budget_fallback = None;
                    self.selected_path = None;
                    self.state
                        .update(cx, |state, cx| state.set_files(Vec::new(), cx));
                    self.status = DiffStatus::Error(sanitize_error_copy(&format!(
                        "Git patch could not be displayed: {error}"
                    )));
                    cx.notify();
                    return None;
                }
            },
            WorkspaceDiffMode::BudgetFallback { limit_bytes, .. } => {
                (Vec::new(), Some(BudgetFallbackMeta { limit_bytes }))
            }
        };

        self.budget_fallback = budget_fallback;
        let entries = build_review_entries(preloaded_files, &overview.entries);
        if entries.is_empty() {
            self.entries.clear();
            self.selected_path = None;
            self.state
                .update(cx, |state, cx| state.set_files(Vec::new(), cx));
            self.status = DiffStatus::Empty { stale: false };
            cx.notify();
            return None;
        }

        let has_preloaded = entries.iter().any(|entry| entry.preloaded.is_some());
        let preserved = self
            .selected_path
            .as_ref()
            .filter(|path| entries.iter().any(|entry| &entry.path == *path))
            .cloned();
        let next_selected = if preserved.is_some() {
            preserved
        } else if budget_fallback.is_some() || !has_preloaded {
            Some(entries[0].path.clone())
        } else {
            None
        };

        self.entries = entries;
        self.selected_path = next_selected;
        self.status = DiffStatus::Ready { stale: false };

        let mut fetch_path = None;
        if let Some(selected) = self.selected_path.as_deref() {
            if let Some(preloaded) = self
                .entries
                .iter()
                .find(|entry| entry.path == selected)
                .and_then(|entry| entry.preloaded.clone())
            {
                self.state
                    .update(cx, |state, cx| state.set_files(vec![preloaded], cx));
            } else {
                self.state
                    .update(cx, |state, cx| state.set_files(Vec::new(), cx));
                self.file_cache
                    .insert(selected.to_owned(), FileDiffLoadState::Loading);
                fetch_path = Some(selected.to_owned());
            }
        } else {
            let preloaded_all: Vec<DiffFile> = self
                .entries
                .iter()
                .filter_map(|entry| entry.preloaded.clone())
                .collect();
            self.state
                .update(cx, |state, cx| state.set_files(preloaded_all, cx));
        }

        cx.notify();
        fetch_path
    }

    /// Select one file from the `ReviewRail` file list. Returns `true` when the caller
    /// should trigger an on-demand `fetch_project_file_diff` RPC for `path`.
    pub(super) fn select_file(&mut self, path: &str, cx: &mut Context<Self>) -> bool {
        let Some(entry) = self
            .entries
            .iter()
            .find(|entry| entry.path == path)
            .cloned()
        else {
            return false;
        };
        if self.copied_path.as_deref() != Some(path) {
            self.copied_path = None;
        }
        self.selected_path = Some(path.to_owned());
        if let Some(preloaded) = entry.preloaded {
            self.state
                .update(cx, |state, cx| state.set_files(vec![preloaded], cx));
            cx.notify();
            return false;
        }
        match self.file_cache.get(path) {
            Some(FileDiffLoadState::Loaded(LoadedFileDiff::Patch { diff, .. })) => {
                if diff.read(cx).mode() != self.mode {
                    let mode = self.mode;
                    diff.update(cx, |state, cx| state.set_mode(mode, cx));
                }
                cx.notify();
                false
            }
            Some(
                FileDiffLoadState::Loaded(_)
                | FileDiffLoadState::Loading
                | FileDiffLoadState::Error(_),
            ) => {
                cx.notify();
                false
            }
            None | Some(FileDiffLoadState::NotLoaded) => {
                self.file_cache
                    .insert(path.to_owned(), FileDiffLoadState::Loading);
                cx.notify();
                true
            }
        }
    }

    pub(super) fn begin_file_diff_load(
        &mut self,
        generation: u64,
        path: &str,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.overview_generation != generation
            || !self.entries.iter().any(|entry| entry.path == path)
        {
            return false;
        }
        if self.copied_path.as_deref() == Some(path) {
            self.copied_path = None;
        }
        self.file_cache
            .insert(path.to_owned(), FileDiffLoadState::Loading);
        cx.notify();
        true
    }

    pub(super) fn fail_file_diff_immediate(
        &mut self,
        generation: u64,
        path: &str,
        error: &str,
        cx: &mut Context<Self>,
    ) {
        if self.overview_generation != generation
            || !self.entries.iter().any(|entry| entry.path == path)
        {
            return;
        }
        self.file_cache.insert(
            path.to_owned(),
            FileDiffLoadState::Error(sanitize_error_copy(error)),
        );
        cx.notify();
    }

    pub(super) fn complete_file_diff(
        &mut self,
        generation: u64,
        path: &str,
        result: Result<GitDiffFileResponse, String>,
        cx: &mut Context<Self>,
    ) {
        if self.overview_generation != generation {
            return;
        }
        let Some(entry_index) = self.entries.iter().position(|entry| entry.path == path) else {
            return;
        };
        let entry_untracked = self.entries[entry_index].untracked;
        let mode = self.mode;

        let next_state = match result {
            Err(error) => FileDiffLoadState::Error(sanitize_error_copy(&error)),
            Ok(response) => {
                let untracked = response.untracked || entry_untracked;
                if response.binary {
                    FileDiffLoadState::Loaded(LoadedFileDiff::Binary {
                        untracked,
                        total_bytes: response.total_bytes,
                    })
                } else if response.patch.trim().is_empty() {
                    if response.truncated {
                        FileDiffLoadState::Loaded(LoadedFileDiff::TruncatedWithoutPreview {
                            untracked,
                            total_bytes: response.total_bytes,
                            limit_bytes: response.limit_bytes,
                        })
                    } else {
                        FileDiffLoadState::Loaded(LoadedFileDiff::Empty { untracked })
                    }
                } else {
                    match parse_single_file_patch(&response.patch, response.truncated) {
                        ParsedSinglePatch::Files(files) => {
                            if files.len() == 1 && !response.truncated {
                                self.entries[entry_index].counts =
                                    Some((files[0].additions(), files[0].deletions()));
                            }
                            let diff = cx.new(|cx| {
                                let mut state = DiffState::new(files, cx);
                                state.set_mode(mode, cx);
                                state
                            });
                            FileDiffLoadState::Loaded(LoadedFileDiff::Patch {
                                diff,
                                truncated: response.truncated,
                                untracked,
                                total_bytes: response.total_bytes,
                                limit_bytes: response.limit_bytes,
                            })
                        }
                        ParsedSinglePatch::Binary => {
                            FileDiffLoadState::Loaded(LoadedFileDiff::Binary {
                                untracked,
                                total_bytes: response.total_bytes,
                            })
                        }
                        ParsedSinglePatch::TruncatedWithoutPreview => {
                            FileDiffLoadState::Loaded(LoadedFileDiff::TruncatedWithoutPreview {
                                untracked,
                                total_bytes: response.total_bytes,
                                limit_bytes: response.limit_bytes,
                            })
                        }
                        ParsedSinglePatch::Empty => {
                            if response.truncated {
                                FileDiffLoadState::Loaded(LoadedFileDiff::TruncatedWithoutPreview {
                                    untracked,
                                    total_bytes: response.total_bytes,
                                    limit_bytes: response.limit_bytes,
                                })
                            } else {
                                FileDiffLoadState::Loaded(LoadedFileDiff::Empty { untracked })
                            }
                        }
                        ParsedSinglePatch::Error(error) => {
                            FileDiffLoadState::Error(sanitize_error_copy(&format!(
                                "Git patch could not be displayed: {error}"
                            )))
                        }
                    }
                }
            }
        };

        self.file_cache.insert(path.to_owned(), next_state);
        cx.notify();
    }

    pub(super) fn disconnect(&mut self, cx: &mut Context<Self>) {
        self.status = match std::mem::replace(&mut self.status, DiffStatus::Offline) {
            DiffStatus::Loading => DiffStatus::Error(
                "Host disconnected before the Worktree diff was received.".to_owned(),
            ),
            DiffStatus::Ready { .. } => DiffStatus::Ready { stale: true },
            DiffStatus::Empty { .. } => DiffStatus::Empty { stale: true },
            other => other,
        };
        for state in self.file_cache.values_mut() {
            if matches!(state, FileDiffLoadState::Loading) {
                *state = FileDiffLoadState::Error(
                    "Host disconnected before the file diff was received.".to_owned(),
                );
            }
        }
        self.request_id = None;
        cx.notify();
    }

    pub(super) fn entries(&self) -> &[ReviewFileEntry] {
        &self.entries
    }

    pub(super) fn selected_path(&self) -> Option<&str> {
        self.selected_path.as_deref()
    }

    pub(super) const fn budget_fallback(&self) -> Option<BudgetFallbackMeta> {
        self.budget_fallback
    }

    pub(super) fn file_load_state(&self, path: &str) -> &FileDiffLoadState {
        self.file_cache
            .get(path)
            .unwrap_or(&FileDiffLoadState::NotLoaded)
    }

    /// Header summary for the review rail. Counts reflect the unified file list
    /// (both tracked and untracked files).
    pub(super) fn rail_summary(&self) -> String {
        match &self.status {
            DiffStatus::Loading => "Loading the current Worktree diff…".to_owned(),
            DiffStatus::Offline => "Host offline".to_owned(),
            DiffStatus::Empty { stale: false } => "No file changes".to_owned(),
            DiffStatus::Empty { stale: true } => "No file changes · stale".to_owned(),
            DiffStatus::Ready { stale } => {
                let count = self.entries.len();
                let untracked = self.entries.iter().filter(|entry| entry.untracked).count();
                let files = if count == 1 {
                    "1 file".to_owned()
                } else {
                    format!("{count} files")
                };
                let summary = if untracked > 0 {
                    format!("{files} ({untracked} untracked)")
                } else {
                    files
                };
                if *stale {
                    format!("Worktree · {summary} · stale")
                } else {
                    format!("Worktree · {summary}")
                }
            }
            DiffStatus::Error(_) => "Diff unavailable".to_owned(),
        }
    }

    #[cfg(test)]
    pub(super) fn state(&self) -> Entity<DiffState> {
        if let Some(path) = self.selected_path.as_deref()
            && let Some(FileDiffLoadState::Loaded(LoadedFileDiff::Patch { diff, .. })) =
                self.file_cache.get(path)
        {
            return diff.clone();
        }
        self.state.clone()
    }

    fn set_diff_mode(&mut self, mode: DiffMode, cx: &mut Context<Self>) {
        self.mode = mode;
        self.state.update(cx, |state, cx| state.set_mode(mode, cx));
        if let Some(path) = self.selected_path.as_deref()
            && let Some(FileDiffLoadState::Loaded(LoadedFileDiff::Patch { diff, .. })) =
                self.file_cache.get(path)
        {
            diff.update(cx, |state, cx| state.set_mode(mode, cx));
        }
        cx.notify();
    }

    fn copy_path_to_clipboard(&mut self, path: &str, cx: &mut Context<Self>) {
        let resolved = self
            .callbacks
            .resolve_copy_path
            .as_ref()
            .map_or_else(|| path.to_owned(), |resolve| resolve(path, cx));
        cx.write_to_clipboard(ClipboardItem::new_string(resolved));
        self.copied_path = Some(path.to_owned());
        cx.notify();
    }

    fn render_diff_mode_bar(
        &self,
        untracked: bool,
        tokens: &ResolvedTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mode = self.mode;
        div()
            .flex()
            .items_center()
            .justify_between()
            .gap_2()
            .px_2()
            .py_1()
            .child(
                ButtonGroup::new("diff-mode")
                    .compact()
                    .children(vec![
                        Button::new("diff-unified")
                            .label("Unified")
                            .selected(mode == DiffMode::Unified),
                        Button::new("diff-split")
                            .label("Split")
                            .selected(mode == DiffMode::Split),
                    ])
                    .on_click(cx.listener(|this, selected: &Vec<usize>, _, cx| {
                        let next_mode = if selected.contains(&1) {
                            DiffMode::Split
                        } else {
                            DiffMode::Unified
                        };
                        this.set_diff_mode(next_mode, cx);
                    })),
            )
            .children(untracked.then(|| {
                div()
                    .id("worktree-diff-untracked-badge")
                    .test_support()
                    .px_1()
                    .rounded(tokens.projected.radius)
                    .bg(tokens.metis.code_surface)
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.status_info)
                    .child(Label::new("Untracked").text_color(tokens.metis.status_info))
            }))
            .into_any_element()
    }

    fn render_copy_path_action(
        &self,
        raw_path: &str,
        display_path: &str,
        tokens: &ResolvedTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let copied = self.copied_path.as_deref() == Some(raw_path);
        let path_to_copy = raw_path.to_owned();
        div()
            .flex()
            .items_center()
            .gap_2()
            .child(
                Button::new("review-copy-path")
                    .ghost()
                    .small()
                    .min_h(px(MIN_HIT_TARGET))
                    .min_w(px(MIN_HIT_TARGET))
                    .label("Copy path")
                    .accessibility_label(format!("Copy path for {display_path}"))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.copy_path_to_clipboard(&path_to_copy, cx);
                    })),
            )
            .children(copied.then(|| {
                div()
                    .id("review-copy-path-feedback")
                    .test_support()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.foreground_secondary)
                    .child(Label::new("Path copied").text_color(tokens.metis.foreground_secondary))
            }))
            .into_any_element()
    }

    fn render_truncated_banner(
        &self,
        raw_path: &str,
        display_path: &str,
        total_bytes: Option<u64>,
        limit_bytes: Option<u64>,
        tokens: &ResolvedTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let limit = format_diff_byte_size(limit_bytes.unwrap_or(DEFAULT_DIFF_BUDGET_BYTES));
        let copy = match total_bytes {
            Some(bytes) => format!(
                "Diff truncated at {limit} (file is {}). Open in your external editor to inspect the full file.",
                format_diff_byte_size(bytes)
            ),
            None => format!(
                "Diff truncated at {limit}. Open in your external editor to inspect the full file."
            ),
        };
        div()
            .id("worktree-diff-truncated-banner")
            .test_support()
            .flex()
            .flex_col()
            .gap_2()
            .px_3()
            .py_2()
            .border_b_1()
            .border_color(tokens.metis.border_subtle)
            .bg(tokens.metis.code_surface)
            .text_size(tokens.metis.metadata_font_size)
            .text_color(tokens.metis.status_info)
            .child(
                div()
                    .flex()
                    .items_start()
                    .gap_2()
                    .child(
                        div()
                            .flex_none()
                            .text_color(tokens.metis.status_info)
                            .child(Icon::new(IconName::TriangleAlert).xsmall()),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(Label::new(copy).text_color(tokens.metis.status_info)),
                    ),
            )
            .child(self.render_copy_path_action(raw_path, display_path, tokens, cx))
            .into_any_element()
    }

    fn render_binary_panel(
        &self,
        raw_path: &str,
        display_path: &str,
        untracked: bool,
        total_bytes: Option<u64>,
        tokens: &ResolvedTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let title = if untracked {
            "Untracked binary file"
        } else {
            "Binary file"
        };
        let metadata = match total_bytes {
            Some(bytes) => format!("{display_path} · {}", format_diff_byte_size(bytes)),
            None => display_path.to_owned(),
        };
        div()
            .id("worktree-diff-binary")
            .test_support()
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_2()
            .px_3()
            .py_2()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .text_color(tokens.projected.foreground)
                    .child(Icon::new(AssetIconName::File).xsmall())
                    .child(Label::new(title)),
            )
            .child(
                div()
                    .min_w_0()
                    .text_size(tokens.projected.mono_font_size)
                    .text_color(tokens.metis.foreground_secondary)
                    .child(Label::new(metadata).text_color(tokens.metis.foreground_secondary)),
            )
            .child(self.render_copy_path_action(raw_path, display_path, tokens, cx))
            .child(
                div()
                    .min_w_0()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.foreground_secondary)
                    .child(
                        Label::new(
                            "Binary changes cannot be shown as text diff. Open in an external tool to inspect.",
                        )
                        .text_color(tokens.metis.foreground_secondary),
                    ),
            )
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_truncated_without_preview_panel(
        &self,
        raw_path: &str,
        display_path: &str,
        untracked: bool,
        total_bytes: Option<u64>,
        limit_bytes: Option<u64>,
        tokens: &ResolvedTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let title = if untracked {
            "Untracked diff preview unavailable"
        } else {
            "Diff preview unavailable"
        };
        let limit = format_diff_byte_size(limit_bytes.unwrap_or(DEFAULT_DIFF_BUDGET_BYTES));
        let metadata = match total_bytes {
            Some(bytes) => format!("{display_path} · {}", format_diff_byte_size(bytes)),
            None => display_path.to_owned(),
        };
        let explanation = match total_bytes {
            Some(bytes) => format!(
                "This file is {} and exceeded the {limit} diff budget before any inline hunks could be previewed. Copy the path to inspect it in your external editor.",
                format_diff_byte_size(bytes)
            ),
            None => format!(
                "This file exceeded the {limit} diff budget before any inline hunks could be previewed. Copy the path to inspect it in your external editor."
            ),
        };
        div()
            .id("worktree-diff-truncated-no-preview")
            .test_support()
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_2()
            .px_3()
            .py_2()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .text_color(tokens.metis.status_info)
                    .child(
                        div()
                            .flex_none()
                            .text_color(tokens.metis.status_info)
                            .child(Icon::new(IconName::TriangleAlert).xsmall()),
                    )
                    .child(Label::new(title).text_color(tokens.metis.status_info)),
            )
            .child(
                div()
                    .min_w_0()
                    .text_size(tokens.projected.mono_font_size)
                    .text_color(tokens.metis.foreground_secondary)
                    .child(Label::new(metadata).text_color(tokens.metis.foreground_secondary)),
            )
            .child(self.render_copy_path_action(raw_path, display_path, tokens, cx))
            .child(
                div()
                    .min_w_0()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.foreground_secondary)
                    .child(Label::new(explanation).text_color(tokens.metis.foreground_secondary)),
            )
            .into_any_element()
    }

    fn render_file_empty_panel(
        &self,
        raw_path: &str,
        display_path: &str,
        untracked: bool,
        tokens: &ResolvedTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let message = if untracked {
            "Untracked file is empty."
        } else {
            "No text diff available for this file."
        };
        div()
            .id("worktree-diff-file-empty")
            .test_support()
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_2()
            .px_3()
            .py_3()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .text_color(tokens.metis.foreground_secondary)
                    .child(Icon::new(AssetIconName::File).xsmall())
                    .child(Label::new(message).text_color(tokens.metis.foreground_secondary)),
            )
            .child(self.render_copy_path_action(raw_path, display_path, tokens, cx))
            .into_any_element()
    }

    fn render_file_error_panel(
        &self,
        raw_path: &str,
        display_path: &str,
        message: &str,
        tokens: &ResolvedTokens,
    ) -> AnyElement {
        let retry_callback = self.callbacks.on_retry_file.clone();
        let retry_path = raw_path.to_owned();
        let retry_a11y = format!("Retry loading diff for {display_path}");
        div()
            .id("worktree-diff-file-error")
            .test_support()
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_2()
            .px_3()
            .py_3()
            .child(
                div()
                    .flex()
                    .items_start()
                    .gap_2()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.status_info)
                    .child(
                        div()
                            .flex_none()
                            .text_color(tokens.metis.status_info)
                            .child(Icon::new(IconName::TriangleAlert).xsmall()),
                    )
                    .child(div().flex_1().min_w_0().child(
                        Label::new(message.to_owned()).text_color(tokens.metis.status_info),
                    )),
            )
            .children(retry_callback.map(|on_retry| {
                div().child(
                    Button::new("review-file-retry")
                        .ghost()
                        .small()
                        .min_h(px(MIN_HIT_TARGET))
                        .min_w(px(MIN_HIT_TARGET))
                        .label("Retry")
                        .accessibility_label(retry_a11y)
                        .on_click(move |_, window, cx| {
                            on_retry(retry_path.clone(), window, cx);
                        }),
                )
            }))
            .into_any_element()
    }

    fn render_file_loading_panel(tokens: &ResolvedTokens) -> AnyElement {
        div()
            .id("worktree-diff-file-loading")
            .test_support()
            .flex()
            .items_center()
            .gap_2()
            .px_3()
            .py_3()
            .text_size(tokens.metis.metadata_font_size)
            .text_color(tokens.metis.foreground_secondary)
            .child(Spinner::new().small())
            .child(Label::new("Loading file diff…").text_color(tokens.metis.foreground_secondary))
            .into_any_element()
    }

    fn render_ready_body(&self, tokens: &ResolvedTokens, cx: &mut Context<Self>) -> AnyElement {
        let selected_entry = self
            .selected_path
            .as_deref()
            .and_then(|path| self.entries.iter().find(|entry| entry.path == path));

        let Some(entry) = selected_entry.filter(|entry| entry.preloaded.is_none()) else {
            return div()
                .flex()
                .flex_col()
                .flex_1()
                .min_h_0()
                .child(self.render_diff_mode_bar(false, tokens, cx))
                .child(
                    div()
                        .id("worktree-diff-content")
                        .test_support()
                        .flex_1()
                        .min_h_0()
                        .child(Diff::new(&self.state).size_full()),
                )
                .into_any_element();
        };

        let raw_path = entry.path.as_str();
        let display_path = entry.display_path.as_str();
        match self.file_load_state(raw_path) {
            FileDiffLoadState::NotLoaded | FileDiffLoadState::Loading => {
                Self::render_file_loading_panel(tokens)
            }
            FileDiffLoadState::Loaded(LoadedFileDiff::Patch {
                diff,
                truncated,
                untracked,
                total_bytes,
                limit_bytes,
            }) => div()
                .flex()
                .flex_col()
                .flex_1()
                .min_h_0()
                .children(truncated.then(|| {
                    self.render_truncated_banner(
                        raw_path,
                        display_path,
                        *total_bytes,
                        *limit_bytes,
                        tokens,
                        cx,
                    )
                }))
                .child(self.render_diff_mode_bar(*untracked, tokens, cx))
                .child(
                    div()
                        .id("worktree-diff-content")
                        .test_support()
                        .flex_1()
                        .min_h_0()
                        .child(Diff::new(diff).size_full()),
                )
                .into_any_element(),
            FileDiffLoadState::Loaded(LoadedFileDiff::Binary {
                untracked,
                total_bytes,
            }) => self.render_binary_panel(
                raw_path,
                display_path,
                *untracked,
                *total_bytes,
                tokens,
                cx,
            ),
            FileDiffLoadState::Loaded(LoadedFileDiff::TruncatedWithoutPreview {
                untracked,
                total_bytes,
                limit_bytes,
            }) => self.render_truncated_without_preview_panel(
                raw_path,
                display_path,
                *untracked,
                *total_bytes,
                *limit_bytes,
                tokens,
                cx,
            ),
            FileDiffLoadState::Loaded(LoadedFileDiff::Empty { untracked }) => {
                self.render_file_empty_panel(raw_path, display_path, *untracked, tokens, cx)
            }
            FileDiffLoadState::Error(message) => {
                self.render_file_error_panel(raw_path, display_path, message, tokens)
            }
        }
    }
    fn render_overview_error(&self, message: &str, tokens: &ResolvedTokens) -> AnyElement {
        let retry_overview = self.callbacks.on_retry_overview.clone();
        div()
            .id("worktree-diff-error")
            .test_support()
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_2()
            .px_3()
            .py_3()
            .child(
                div()
                    .flex()
                    .items_start()
                    .gap_2()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.status_info)
                    .child(
                        div()
                            .flex_none()
                            .text_color(tokens.metis.status_info)
                            .child(Icon::new(IconName::TriangleAlert).xsmall()),
                    )
                    .child(div().flex_1().min_w_0().child(
                        Label::new(message.to_owned()).text_color(tokens.metis.status_info),
                    )),
            )
            .children(retry_overview.map(|on_retry| {
                div().child(
                    Button::new("review-overview-retry")
                        .ghost()
                        .small()
                        .min_h(px(MIN_HIT_TARGET))
                        .min_w(px(MIN_HIT_TARGET))
                        .label("Retry")
                        .accessibility_label("Retry loading workspace diff")
                        .on_click(move |_, window, cx| {
                            on_retry(window, cx);
                        }),
                )
            }))
            .into_any_element()
    }
}

fn render_stale_banner(tokens: &ResolvedTokens) -> AnyElement {
    div()
        .id("worktree-diff-stale")
        .test_support()
        .flex()
        .items_start()
        .gap_2()
        .px_3()
        .py_2()
        .border_b_1()
        .border_color(tokens.metis.border_subtle)
        .bg(tokens.metis.code_surface)
        .text_size(tokens.metis.metadata_font_size)
        .text_color(tokens.metis.status_info)
        .child(
            div()
                .flex_none()
                .text_color(tokens.metis.status_info)
                .child(Icon::new(IconName::CircleAlert).xsmall()),
        )
        .child(
            Label::new("Host disconnected. This patch may no longer match the Worktree.")
                .text_color(tokens.metis.status_info),
        )
        .into_any_element()
}

impl Render for DiffReview {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = (self.callbacks.tokens)(cx);
        let mut content = div()
            .id("worktree-diff-review")
            .test_support()
            .flex()
            .flex_col()
            .size_full()
            .min_h_0()
            .overflow_hidden();
        if matches!(
            &self.status,
            DiffStatus::Ready { stale: true } | DiffStatus::Empty { stale: true }
        ) {
            content = content.child(render_stale_banner(&tokens));
        }
        match &self.status {
            DiffStatus::Loading => content.child(
                div()
                    .id("worktree-diff-loading")
                    .test_support()
                    .flex()
                    .items_center()
                    .gap_2()
                    .px_3()
                    .py_3()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.foreground_secondary)
                    .child(Spinner::new().small())
                    .child(
                        Label::new("Loading the current Worktree diff…")
                            .text_color(tokens.metis.foreground_secondary),
                    ),
            ),
            DiffStatus::Offline => content.child(
                div()
                    .id("worktree-diff-offline")
                    .test_support()
                    .px_3()
                    .py_3()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.foreground_secondary)
                    .child(
                        Label::new("Host is offline. The current Worktree diff was not fetched.")
                            .text_color(tokens.metis.foreground_secondary),
                    ),
            ),
            DiffStatus::Empty { .. } => content.child(
                div()
                    .id("worktree-diff-empty")
                    .test_support()
                    .px_3()
                    .py_3()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.foreground_secondary)
                    .child(
                        Label::new("No file changes in this Worktree.")
                            .text_color(tokens.metis.foreground_secondary),
                    ),
            ),
            DiffStatus::Ready { .. } => content.child(self.render_ready_body(&tokens, cx)),
            DiffStatus::Error(message) => {
                content.child(self.render_overview_error(message, &tokens))
            }
        }
    }
}

pub(super) fn format_diff_byte_size(bytes: u64) -> String {
    const KIB: u64 = 1024;
    const MIB: u64 = 1024 * 1024;
    if bytes >= MIB {
        if bytes.is_multiple_of(MIB) {
            return format!("{} MiB", bytes / MIB);
        }
        let tenths = (bytes.saturating_mul(10) + MIB / 2) / MIB;
        if tenths.is_multiple_of(10) {
            return format!("{} MiB", tenths / 10);
        }
        return format!("{}.{} MiB", tenths / 10, tenths % 10);
    }
    if bytes >= KIB {
        if bytes.is_multiple_of(KIB) {
            return format!("{} KiB", bytes / KIB);
        }
        let tenths = (bytes.saturating_mul(10) + KIB / 2) / KIB;
        if tenths.is_multiple_of(10) {
            return format!("{} KiB", tenths / 10);
        }
        return format!("{}.{} KiB", tenths / 10, tenths % 10);
    }
    format!("{bytes} B")
}

fn build_review_entries(
    preloaded_files: Vec<DiffFile>,
    status_entries: &[GitStatusEntry],
) -> Vec<ReviewFileEntry> {
    let mut seen = HashSet::new();
    let mut entries = Vec::with_capacity(preloaded_files.len() + status_entries.len());

    for file in preloaded_files {
        let path = file.path().to_string();
        if path.is_empty() || !seen.insert(path.clone()) {
            continue;
        }
        let display_path = sanitize_review_path(&path);
        let kind = ReviewFileKind::from_diff_status(file.status());
        let counts = Some((file.additions(), file.deletions()));
        entries.push(ReviewFileEntry {
            path,
            display_path,
            kind,
            untracked: false,
            counts,
            preloaded: Some(file),
        });
    }

    let mut remaining: Vec<&GitStatusEntry> = status_entries
        .iter()
        .filter(|entry| !entry.path.is_empty() && !seen.contains(&entry.path))
        .collect();
    remaining.sort_by(|left, right| {
        left.is_untracked()
            .cmp(&right.is_untracked())
            .then_with(|| left.path.cmp(&right.path))
    });

    for entry in remaining {
        if !seen.insert(entry.path.clone()) {
            continue;
        }
        let untracked = entry.is_untracked();
        entries.push(ReviewFileEntry {
            path: entry.path.clone(),
            display_path: sanitize_review_path(&entry.path),
            kind: ReviewFileKind::from_git_status(entry),
            untracked,
            counts: None,
            preloaded: None,
        });
    }

    entries
}

fn parse_single_file_patch(patch: &str, truncated: bool) -> ParsedSinglePatch {
    if !truncated {
        return match DiffFile::parse(patch) {
            Ok(files) if !files.is_empty() => ParsedSinglePatch::Files(files),
            Ok(_) => classify_empty_parsed_patch(patch),
            Err(error) => ParsedSinglePatch::Error(error.to_string()),
        };
    }

    if let Some(files) = parse_truncated_preview_files(patch) {
        return ParsedSinglePatch::Files(files);
    }

    // Bounded per-file `git diff` cuts the stream mid-hunk while keeping the
    // original `@@ -old,N +new,M @@` header; rewrite the final hunk counts to
    // match the received preview lines so `DiffFile::parse` can render it.
    if let Some(repaired) = repair_truncated_unified_patch(patch)
        && let Some(files) = parse_truncated_preview_files(&repaired)
    {
        return ParsedSinglePatch::Files(files);
    }

    let trimmed = patch.trim_end_matches(['\r', '\n']);
    if let Some((prefix, _)) = trimmed.rsplit_once('\n')
        && !prefix.trim().is_empty()
    {
        if let Some(files) = parse_truncated_preview_files(prefix) {
            return ParsedSinglePatch::Files(files);
        }
        if let Some(repaired) = repair_truncated_unified_patch(prefix)
            && let Some(files) = parse_truncated_preview_files(&repaired)
        {
            return ParsedSinglePatch::Files(files);
        }
    }

    if matches!(
        classify_empty_parsed_patch(patch),
        ParsedSinglePatch::Binary
    ) {
        ParsedSinglePatch::Binary
    } else {
        ParsedSinglePatch::TruncatedWithoutPreview
    }
}

fn parse_truncated_preview_files(candidate: &str) -> Option<Vec<DiffFile>> {
    if !patch_has_hunk_body(candidate) {
        return None;
    }
    let files = DiffFile::parse(candidate).ok()?;
    if files.is_empty() { None } else { Some(files) }
}

fn patch_has_hunk_body(patch: &str) -> bool {
    let mut in_hunk = false;
    for line in patch.lines() {
        if parse_hunk_header_starts(line).is_some() {
            in_hunk = true;
        } else if in_hunk {
            match line.as_bytes().first().copied() {
                Some(b' ' | b'-' | b'+') => return true,
                Some(b'\\') if line.starts_with("\\ No newline") => {}
                _ => in_hunk = false,
            }
        }
    }
    false
}

fn parse_hunk_header_starts(line: &str) -> Option<(u64, u64, &str)> {
    let rest = line.strip_prefix("@@ -")?;
    let (header_body, trailing) = rest.split_once(" @@")?;
    let (old_spec, new_spec) = header_body.split_once(" +")?;
    let old_start = old_spec.split(',').next()?.parse::<u64>().ok()?;
    let new_start = new_spec.split(',').next()?.parse::<u64>().ok()?;
    Some((old_start, new_start, trailing))
}

fn repair_truncated_unified_patch(patch: &str) -> Option<String> {
    let lines: Vec<&str> = patch.lines().collect();
    let last_hunk_idx = lines
        .iter()
        .rposition(|line| parse_hunk_header_starts(line).is_some())?;
    let (old_start, new_start, trailing) = parse_hunk_header_starts(lines[last_hunk_idx])?;

    let mut old_count = 0usize;
    let mut new_count = 0usize;
    let mut valid_body_end = last_hunk_idx + 1;
    for (idx, line) in lines.iter().enumerate().skip(last_hunk_idx + 1) {
        match line.as_bytes().first().copied() {
            Some(b' ') => {
                old_count += 1;
                new_count += 1;
                valid_body_end = idx + 1;
            }
            Some(b'-') => {
                old_count += 1;
                valid_body_end = idx + 1;
            }
            Some(b'+') => {
                new_count += 1;
                valid_body_end = idx + 1;
            }
            Some(b'\\') if line.starts_with("\\ No newline") => {
                valid_body_end = idx + 1;
            }
            _ => break,
        }
    }

    let mut rebuilt = String::with_capacity(patch.len() + 16);
    if old_count == 0 && new_count == 0 {
        let has_prior_hunk = lines[..last_hunk_idx]
            .iter()
            .any(|line| parse_hunk_header_starts(line).is_some());
        if !has_prior_hunk {
            return None;
        }
        for line in &lines[..last_hunk_idx] {
            rebuilt.push_str(line);
            rebuilt.push('\n');
        }
        return Some(rebuilt);
    }

    for line in &lines[..last_hunk_idx] {
        rebuilt.push_str(line);
        rebuilt.push('\n');
    }
    let _ = writeln!(
        rebuilt,
        "@@ -{old_start},{old_count} +{new_start},{new_count} @@{trailing}"
    );
    for line in &lines[last_hunk_idx + 1..valid_body_end] {
        rebuilt.push_str(line);
        rebuilt.push('\n');
    }
    Some(rebuilt)
}

fn classify_empty_parsed_patch(patch: &str) -> ParsedSinglePatch {
    if patch.contains("Binary files ") || patch.contains("GIT binary patch") {
        ParsedSinglePatch::Binary
    } else {
        ParsedSinglePatch::Empty
    }
}

fn sanitize_review_path(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|ch| {
            if matches!(ch, '\n' | '\r' | '\t') {
                ' '
            } else {
                ch
            }
        })
        .filter(|ch| !ch.is_control() && !is_bidi_or_format_control(*ch))
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return "(unnamed file)".to_owned();
    }
    if trimmed.len() <= MAX_DISPLAY_PATH_BYTES {
        return trimmed.to_owned();
    }
    let mut boundary = MAX_DISPLAY_PATH_BYTES;
    while boundary > 0 && !trimmed.is_char_boundary(boundary) {
        boundary -= 1;
    }
    let mut bounded = trimmed[..boundary].trim_end().to_owned();
    bounded.push('…');
    bounded
}

fn sanitize_error_copy(raw: &str) -> String {
    let stripped: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .filter(|ch| !is_bidi_or_format_control(*ch))
        .collect();
    let cleaned = sanitize_single_line(&stripped, MAX_ERROR_COPY_BYTES);
    if cleaned.is_empty() {
        "Host git/diff request failed.".to_owned()
    } else {
        cleaned
    }
}

const fn is_bidi_or_format_control(ch: char) -> bool {
    matches!(
        ch,
        '\u{061C}'
            | '\u{200E}'
            | '\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2066}'..='\u{2069}'
            | '\u{FEFF}'
    )
}

#[cfg(test)]
mod tests {
    use gpui_kit::{
        Bounds, Point, TestAppContext, VisualTestContext, WindowBounds, WindowOptions, base::Root,
        component::ThemeMode, size, test::TestWindowExt as _,
    };
    use metis::{
        client::{GitDiffFileResponse, GitStatusEntry},
        session_transport::{WorkspaceDiffMode, WorkspaceDiffOverview},
    };

    use super::*;
    use crate::workbench::theme::theme_definition;

    fn test_callbacks() -> DiffReviewCallbacks {
        DiffReviewCallbacks {
            tokens: Rc::new(|_| theme_definition(ThemeMode::Dark).resolved),
            on_retry_file: None,
            on_retry_overview: None,
            resolve_copy_path: Some(Rc::new(|path, _| format!("/repo/{path}"))),
        }
    }

    #[test]
    fn diff_budget_repairs_multi_hunk_truncated_patch() {
        let patch = concat!(
            "diff --git a/src/lib.rs b/src/lib.rs\n",
            "index 1111111..2222222 100644\n",
            "--- a/src/lib.rs\n",
            "+++ b/src/lib.rs\n",
            "@@ -1,2 +1,2 @@\n",
            "-let a = 1;\n",
            "+let a = 2;\n",
            " let b = 3;\n",
            "@@ -20,8 +20,9 @@\n",
            " fn tail() {\n",
            "-    old_line();\n",
            "+    new_line();\n",
        );

        let repaired = repair_truncated_unified_patch(patch).expect("repaired multi-hunk patch");
        assert!(repaired.contains("@@ -20,2 +20,2 @@"));
        match parse_single_file_patch(patch, true) {
            ParsedSinglePatch::Files(files) => {
                assert_eq!(files.len(), 1);
                assert_eq!(files[0].additions(), 2);
                assert_eq!(files[0].deletions(), 2);
            }
            _ => panic!("expected repaired multi-hunk preview"),
        }
    }

    #[test]
    fn diff_budget_handles_truncation_at_first_and_second_hunk_headers() {
        let first_hunk_zero_body = concat!(
            "diff --git a/src/min.js b/src/min.js\n",
            "index 1111111..2222222 100644\n",
            "--- a/src/min.js\n",
            "+++ b/src/min.js\n",
            "@@ -1,5 +1,5 @@\n",
        );
        assert!(repair_truncated_unified_patch(first_hunk_zero_body).is_none());
        assert!(matches!(
            parse_single_file_patch(first_hunk_zero_body, true),
            ParsedSinglePatch::TruncatedWithoutPreview
        ));

        let cut_inside_first_hunk_header = concat!(
            "diff --git a/src/min.js b/src/min.js\n",
            "--- a/src/min.js\n",
            "+++ b/src/min.js\n",
            "@@ -1,5",
        );
        assert!(matches!(
            parse_single_file_patch(cut_inside_first_hunk_header, true),
            ParsedSinglePatch::TruncatedWithoutPreview
        ));

        let second_hunk_zero_body = concat!(
            "diff --git a/src/lib.rs b/src/lib.rs\n",
            "--- a/src/lib.rs\n",
            "+++ b/src/lib.rs\n",
            "@@ -1,2 +1,2 @@\n",
            "-old();\n",
            "+new();\n",
            " keep();\n",
            "@@ -20,4 +20,4 @@\n",
        );
        match parse_single_file_patch(second_hunk_zero_body, true) {
            ParsedSinglePatch::Files(files) => {
                assert_eq!(files.len(), 1);
                assert_eq!(files[0].additions(), 1);
                assert_eq!(files[0].deletions(), 1);
            }
            _ => panic!("expected prior hunk to remain intact when 2nd hunk has 0 body lines"),
        }

        let cut_inside_second_hunk_header = concat!(
            "diff --git a/src/lib.rs b/src/lib.rs\n",
            "--- a/src/lib.rs\n",
            "+++ b/src/lib.rs\n",
            "@@ -1,2 +1,2 @@\n",
            "-old();\n",
            "+new();\n",
            " keep();\n",
            "@@ -20,4\n",
        );
        match parse_single_file_patch(cut_inside_second_hunk_header, true) {
            ParsedSinglePatch::Files(files) => {
                assert_eq!(files.len(), 1);
                assert_eq!(files[0].additions(), 1);
                assert_eq!(files[0].deletions(), 1);
            }
            _ => panic!("expected prior hunk to remain intact when cut inside 2nd hunk header"),
        }
    }

    #[test]
    fn diff_budget_no_newline_marker_keeps_complete_and_drops_partial() {
        let complete_marker = concat!(
            "diff --git a/src/lib.rs b/src/lib.rs\n",
            "--- a/src/lib.rs\n",
            "+++ b/src/lib.rs\n",
            "@@ -1,5 +1,5 @@\n",
            "-old\n",
            "+new\n",
            "\\ No newline at end of file\n",
        );
        let repaired_complete =
            repair_truncated_unified_patch(complete_marker).expect("repaired complete marker");
        assert!(repaired_complete.contains("\\ No newline at end of file"));
        assert!(matches!(
            parse_single_file_patch(complete_marker, true),
            ParsedSinglePatch::Files(files)
                if files.len() == 1 && files[0].additions() == 1 && files[0].deletions() == 1
        ));

        let partial_marker = concat!(
            "diff --git a/src/lib.rs b/src/lib.rs\n",
            "--- a/src/lib.rs\n",
            "+++ b/src/lib.rs\n",
            "@@ -1,5 +1,5 @@\n",
            "-old\n",
            "+new\n",
            "\\ No new",
        );
        let repaired_partial =
            repair_truncated_unified_patch(partial_marker).expect("repaired partial marker");
        assert!(!repaired_partial.contains("\\ No new"));
        assert!(matches!(
            parse_single_file_patch(partial_marker, true),
            ParsedSinglePatch::Files(files)
                if files.len() == 1 && files[0].additions() == 1 && files[0].deletions() == 1
        ));
    }

    #[test]
    fn diff_budget_header_only_truncated_patch_returns_truncated_without_preview() {
        let header_only = concat!(
            "diff --git a/dist/bundle.min.js b/dist/bundle.min.js\n",
            "index 1111111..2222222 100644\n",
            "--- a/dist/bundle.min.js\n",
            "+++ b/dist/bundle.min.js\n",
        );
        assert!(matches!(
            parse_single_file_patch(header_only, true),
            ParsedSinglePatch::TruncatedWithoutPreview
        ));
    }

    #[test]
    fn diff_budget_sanitizes_error_copy_and_review_paths() {
        assert_eq!(
            sanitize_review_path("src/\u{202E}evil\n\tpath\x07.rs"),
            "src/evil  path.rs"
        );
        assert_eq!(sanitize_review_path(""), "(unnamed file)");
        assert_eq!(
            sanitize_review_path(" \t\r\n\u{202E}\u{2066}\u{FEFF}\x00\x1B "),
            "(unnamed file)"
        );

        let long_path = format!("src/{}.rs", "a".repeat(MAX_DISPLAY_PATH_BYTES + 32));
        let bounded = sanitize_review_path(&long_path);
        assert!(bounded.ends_with('…'));
        assert!(bounded.len() <= MAX_DISPLAY_PATH_BYTES + '…'.len_utf8());

        let dirty_error = "Git patch failed:\n\u{202E}bad\x07\tline\r\ndetails";
        let clean_error = sanitize_error_copy(dirty_error);
        assert!(!clean_error.contains('\n'));
        assert!(!clean_error.contains('\r'));
        assert!(!clean_error.contains('\u{202E}'));
        assert!(!clean_error.contains('\x07'));
        assert!(clean_error.contains("Git patch failed:"));
        assert_eq!(
            sanitize_error_copy("\x00\u{202E}\n\t "),
            "Host git/diff request failed."
        );
    }

    #[gpui_kit::test]
    #[allow(clippy::too_many_lines)]
    fn diff_budget_complete_file_diff_maps_truncated_zero_hunks_and_clears_entries_on_reload(
        cx: &mut TestAppContext,
    ) {
        cx.update(gpui_kit::init);
        let callbacks = test_callbacks();
        let review = cx.new(|cx| DiffReview::new(Some((1, EffectResult::Recorded)), callbacks, cx));

        let overview = WorkspaceDiffOverview {
            mode: WorkspaceDiffMode::BudgetFallback {
                limit_bytes: DEFAULT_DIFF_BUDGET_BYTES,
                actual_bytes: Some(900_000),
            },
            entries: vec![
                GitStatusEntry {
                    path: "dist/minified.js".to_owned(),
                    index_status: '?',
                    worktree_status: '?',
                    orig_path: None,
                },
                GitStatusEntry {
                    path: "notes/empty.txt".to_owned(),
                    index_status: '?',
                    worktree_status: '?',
                    orig_path: None,
                },
            ],
        };

        review.update(cx, |review, cx| {
            let fetch = review.complete_overview(1, Ok(overview), cx);
            assert_eq!(fetch.as_deref(), Some("dist/minified.js"));

            // Truncated empty patch must NOT fall into LoadedFileDiff::Empty.
            review.complete_file_diff(
                1,
                "dist/minified.js",
                Ok(GitDiffFileResponse {
                    patch: String::new(),
                    truncated: true,
                    binary: false,
                    untracked: true,
                    total_bytes: Some(900_000),
                    limit_bytes: Some(DEFAULT_DIFF_BUDGET_BYTES),
                }),
                cx,
            );
            assert!(matches!(
                review.file_load_state("dist/minified.js"),
                FileDiffLoadState::Loaded(LoadedFileDiff::TruncatedWithoutPreview {
                    untracked: true,
                    total_bytes: Some(900_000),
                    limit_bytes: Some(DEFAULT_DIFF_BUDGET_BYTES),
                })
            ));

            // Header-only truncated patch also maps to TruncatedWithoutPreview.
            review.complete_file_diff(
                1,
                "dist/minified.js",
                Ok(GitDiffFileResponse {
                    patch: concat!(
                        "diff --git a/dist/minified.js b/dist/minified.js\n",
                        "--- /dev/null\n",
                        "+++ b/dist/minified.js\n",
                    )
                    .to_owned(),
                    truncated: true,
                    binary: false,
                    untracked: true,
                    total_bytes: Some(900_000),
                    limit_bytes: Some(DEFAULT_DIFF_BUDGET_BYTES),
                }),
                cx,
            );
            assert!(matches!(
                review.file_load_state("dist/minified.js"),
                FileDiffLoadState::Loaded(LoadedFileDiff::TruncatedWithoutPreview { .. })
            ));

            // Non-truncated empty patch still maps to LoadedFileDiff::Empty.
            review.complete_file_diff(
                1,
                "notes/empty.txt",
                Ok(GitDiffFileResponse {
                    patch: String::new(),
                    truncated: false,
                    binary: false,
                    untracked: true,
                    total_bytes: Some(0),
                    limit_bytes: Some(DEFAULT_DIFF_BUDGET_BYTES),
                }),
                cx,
            );
            assert!(matches!(
                review.file_load_state("notes/empty.txt"),
                FileDiffLoadState::Loaded(LoadedFileDiff::Empty { untracked: true })
            ));
        });

        // Render the TruncatedWithoutPreview panel and verify Copy path hit target & feedback.
        let handle = cx.update(|cx| {
            let (window, _) = gpui_kit::open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds {
                        origin: Point::default(),
                        size: size(px(420.), px(600.)),
                    })),
                    ..Default::default()
                },
                cx,
                |_, _| review.clone(),
            )
            .expect("open DiffReview test window");
            window.downcast::<Root>().expect("Base Root")
        });
        let mut vcx = VisualTestContext::from_window(handle.into(), cx);
        vcx.update(|window, cx| {
            window.render_frame(cx);
            window.render_frame(cx);
            assert!(
                window
                    .try_find("worktree-diff-truncated-no-preview")
                    .is_some()
            );
            assert!(window.try_find("worktree-diff-file-empty").is_none());
            let copy_btn = window.find("review-copy-path").bounds();
            assert!(
                copy_btn.size.width >= px(24.) && copy_btn.size.height >= px(24.),
                "Copy path button below 24x24: {copy_btn:?}"
            );
            window.click("review-copy-path", cx);
            window.render_frame(cx);
            assert!(window.try_find("review-copy-path-feedback").is_some());
        });

        // Reloading overview clears stale entries so old rows cannot be clicked while loading.
        review.update(&mut vcx, |review, cx| {
            review.begin_overview_load(2, cx);
            assert!(review.entries().is_empty());
            assert!(!review.select_file("dist/minified.js", cx));
        });
    }
}
