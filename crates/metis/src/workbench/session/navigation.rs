use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use gpui_kit::{
    App, Context, Entity, FocusHandle, Focusable as _, KeyBinding, Render, Subscription,
    WeakEntity, Window,
    base::{
        Disableable as _, TestSupportExt as _,
        actions::{Confirm, SelectDown, SelectLeft, SelectRight, SelectUp},
        tree_key_context,
    },
    component::{
        button::{Button, ButtonVariants as _},
        input::{Input, InputEvent, InputState},
        label::Label,
        list::ListItem,
        menu::DropdownMenu as _,
        tree::{Tree, TreeEvent, TreeItem, TreeState},
    },
    div,
    prelude::*,
    px,
};

use super::{
    ExecutionState, HostAccessState, SessionKey, Workbench, WorkbenchProjection, logical_id,
    session_catalog::{CatalogWorkspaceGroup, SessionSearchOverlay},
    session_id,
};

use crate::workbench::identity::{ProjectKey, WorktreeKey};

const PROJECT_PATH_LABEL: &str = "Project folder on this Host";
const SEARCH_SESSIONS_LABEL: &str = "Search sessions";
const NAVIGATION_CONTEXT: &str = "MetisSessionNavigation";
const ACTION_BUTTON_MIN_SIZE: f32 = 24.;
const TREE_INDENT_STEP: f32 = 12.;

#[derive(Clone)]
enum ExpansionTarget {
    Project(ProjectKey),
    Worktree(WorktreeKey),
    Subagent(SessionKey),
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum NavigationTarget {
    Live(SessionKey),
    Catalog {
        session_id: String,
        workspace_id: Option<String>,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
#[allow(clippy::struct_excessive_bools)] // Independent display flags mirrored from CatalogSessionEntry.
struct SessionRowMeta {
    session_id: String,
    pinned: bool,
    archived: bool,
    running: bool,
    search_snippet: Option<String>,
    has_catalog_backing: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct WorkspaceRowMeta {
    workspace_id: String,
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
struct CatalogSyncSnapshot {
    groups: Vec<CatalogWorkspaceGroup>,
    query: String,
    include_archived: bool,
    host_filter: Option<String>,
}

#[derive(Clone, Debug, PartialEq, gpui_kit::Action)]
#[action(namespace = metis_workbench, no_json)]
struct SelectHost(Option<String>);

pub(super) struct SessionNavigation {
    tree: Entity<TreeState>,
    targets: BTreeMap<String, NavigationTarget>,
    row_meta: BTreeMap<String, SessionRowMeta>,
    workspace_meta: BTreeMap<String, WorkspaceRowMeta>,
    expansion_targets: BTreeMap<String, ExpansionTarget>,
    expanded_projects: BTreeSet<ProjectKey>,
    expanded_worktrees: BTreeSet<WorktreeKey>,
    expanded_subagents: BTreeSet<SessionKey>,
    seen_catalog_projects: BTreeSet<ProjectKey>,
    last_catalog_sync: CatalogSyncSnapshot,
    host_id: String,
    hosts: BTreeSet<String>,
    host_filter: Option<String>,
    filter_focus: FocusHandle,
    tree_entry_focus: FocusHandle,
    search_input: Entity<InputState>,
    last_search_input_value: String,
    project_path: Entity<InputState>,
    parent: WeakEntity<Workbench>,
    _tree_subscription: Subscription,
    _filter_focus_subscription: Subscription,
    _search_subscription: Subscription,
    _project_path_subscription: Subscription,
}

impl SessionNavigation {
    pub(super) fn new(
        projection: &WorkbenchProjection,
        selected: Option<&SessionKey>,
        host_id: String,
        parent: WeakEntity<Workbench>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        bind_tree_keys(cx);
        let mut expanded_projects = BTreeSet::new();
        let mut expanded_worktrees = BTreeSet::new();
        let expanded_subagents = BTreeSet::new();
        if let Some(selected) = selected {
            reveal_session(selected, &mut expanded_projects, &mut expanded_worktrees);
        }
        let (items, live_targets, expansion_targets) = build_items(
            projection,
            None,
            &expanded_projects,
            &expanded_worktrees,
            &expanded_subagents,
        );
        let targets = live_targets
            .into_iter()
            .map(|(id, key)| (id, NavigationTarget::Live(key)))
            .collect();
        let tree = cx.new(|cx| TreeState::new(cx).items(items));
        if let Some(selected) = selected {
            let id = session_id(selected);
            tree.update(cx, |tree, cx| {
                tree.set_selected_item(Some(&TreeItem::new(id, "")), cx);
            });
        }
        let tree_subscription =
            cx.subscribe(&tree, |this, _, event, _| this.record_expansion(event));
        let filter_focus = cx.focus_handle();
        let tree_entry_focus = cx.focus_handle().tab_stop(true);
        let filter_focus_subscription =
            cx.on_focus_in(&filter_focus, window, |this, window, cx| {
                let focus = this.filter_focus.clone();
                let parent = this.parent.clone();
                window.defer(cx, move |window, cx| {
                    if !focus.contains_focused(window, cx) {
                        return;
                    }
                    if let Some(owner) = parent.upgrade() {
                        owner.update(cx, |owner, cx| owner.host_filter_focused(cx));
                    }
                });
            });
        let (search_input, search_subscription) = Self::create_search_input(&parent, window, cx);
        let project_path =
            cx.new(|cx| InputState::new(window, cx).placeholder("Absolute folder path"));
        let project_parent = parent.clone();
        let project_path_subscription =
            cx.subscribe_in(&project_path, window, move |_, _, event, window, cx| {
                if matches!(event, InputEvent::PressEnter { shift: false, .. }) {
                    let parent = project_parent.clone();
                    window.defer(cx, move |window, cx| {
                        if let Some(parent) = parent.upgrade() {
                            parent.update(cx, |parent, cx| {
                                parent.open_project_from_navigation(window, cx);
                            });
                        }
                    });
                }
            });
        Self {
            tree,
            targets,
            row_meta: BTreeMap::new(),
            workspace_meta: BTreeMap::new(),
            expansion_targets,
            expanded_projects,
            expanded_worktrees,
            expanded_subagents,
            seen_catalog_projects: BTreeSet::new(),
            last_catalog_sync: CatalogSyncSnapshot::default(),
            host_id,
            hosts: collect_hosts(projection),
            host_filter: None,
            filter_focus,
            tree_entry_focus,
            search_input,
            last_search_input_value: String::new(),
            project_path,
            parent,
            _tree_subscription: tree_subscription,
            _filter_focus_subscription: filter_focus_subscription,
            _search_subscription: search_subscription,
            _project_path_subscription: project_path_subscription,
        }
    }

    fn create_search_input(
        parent: &WeakEntity<Workbench>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> (Entity<InputState>, Subscription) {
        let search_input = cx.new(|cx| InputState::new(window, cx).placeholder("Search sessions"));
        let search_parent = parent.clone();
        let subscription =
            cx.subscribe(&search_input, move |this, input, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    let query = input.read(cx).value().to_string();
                    if this.last_search_input_value == query {
                        return;
                    }
                    this.last_search_input_value.clone_from(&query);
                    let parent = search_parent.clone();
                    cx.defer(move |cx| {
                        if let Some(owner) = parent.upgrade() {
                            let unchanged = owner.read(cx).catalog_filter().query == query;
                            if !unchanged {
                                owner.update(cx, |owner, cx| {
                                    owner.dispatch_catalog_query(query, cx);
                                });
                            }
                        }
                    });
                }
            });
        (search_input, subscription)
    }

    fn record_expansion(&mut self, event: &TreeEvent) {
        let (id, expanded) = match event {
            TreeEvent::Expanded(id) => (id, true),
            TreeEvent::Collapsed(id) => (id, false),
        };
        match self.expansion_targets.get(id.as_str()) {
            Some(ExpansionTarget::Project(key)) => {
                set_expansion(&mut self.expanded_projects, key, expanded);
            }
            Some(ExpansionTarget::Worktree(key)) => {
                set_expansion(&mut self.expanded_worktrees, key, expanded);
            }
            Some(ExpansionTarget::Subagent(key)) => {
                set_expansion(&mut self.expanded_subagents, key, expanded);
            }
            None => {}
        }
    }

    pub(super) fn tree_state(&self, _: &App) -> Entity<TreeState> {
        self.tree.clone()
    }

    pub(super) fn filter_focus(&self) -> FocusHandle {
        self.filter_focus.clone()
    }

    pub(super) fn project_path(&self, cx: &App) -> String {
        self.project_path.read(cx).value().to_string()
    }

    pub(super) fn clear_project_path(&self, window: &mut Window, cx: &mut App) {
        self.project_path
            .update(cx, |input, cx| input.set_value("", window, cx));
    }

    pub(super) fn project_path_focus(&self, cx: &App) -> FocusHandle {
        self.project_path.read(cx).focus_handle(cx)
    }

    pub(super) fn search_focus(&self, cx: &App) -> FocusHandle {
        self.search_input.read(cx).focus_handle(cx)
    }

    #[cfg(test)]
    pub(super) fn project_path_input(&self, _: &App) -> Entity<InputState> {
        self.project_path.clone()
    }

    #[cfg(test)]
    pub(super) fn search_input(&self, _: &App) -> Entity<InputState> {
        self.search_input.clone()
    }

    pub(super) fn hosts_changed(&self, projection: &WorkbenchProjection) -> bool {
        self.hosts
            != collect_hosts_with_catalog(projection, &self.last_catalog_sync.groups, &self.host_id)
    }

    fn select_host(&mut self, host: Option<String>, cx: &mut Context<Self>) {
        if self.host_filter == host {
            return;
        }
        self.host_filter.clone_from(&host);
        let owner = self.parent.upgrade().expect("navigation owner is alive");
        owner.update(cx, |owner, cx| owner.set_catalog_host_filter(host, cx));
        let (projection, selected, snapshot, archived_live_ids) = {
            let owner = owner.read(cx);
            let archived_live_ids = owner
                .projection
                .sessions
                .iter()
                .filter(|session| owner.is_catalog_session_archived(&session.key.session_id))
                .map(|session| session.key.session_id.clone())
                .collect::<HashSet<_>>();
            (
                owner.projection.clone(),
                owner.source_session().cloned(),
                CatalogSyncSnapshot {
                    groups: owner.visible_catalog_groups(),
                    query: owner.catalog_filter().query.clone(),
                    include_archived: owner.catalog_filter().include_archived,
                    host_filter: self.host_filter.clone(),
                },
                archived_live_ids,
            )
        };
        self.last_catalog_sync = snapshot;
        self.rebuild_tree(
            &projection,
            selected.as_ref(),
            false,
            true,
            |session_id| archived_live_ids.contains(session_id),
            cx,
        );
    }

    pub(super) fn select_session(
        &mut self,
        projection: &WorkbenchProjection,
        selected: &SessionKey,
        cx: &mut Context<Self>,
    ) {
        reveal_session(
            selected,
            &mut self.expanded_projects,
            &mut self.expanded_worktrees,
        );
        self.rebuild(projection, Some(selected), true, cx);
    }

    pub(super) fn replace_projection(
        &mut self,
        projection: &WorkbenchProjection,
        selected: Option<&SessionKey>,
        reveal_selected: bool,
        cx: &mut Context<Self>,
    ) {
        let mut live_projects = projection
            .sessions
            .iter()
            .map(|session| session.key.worktree.project.clone())
            .collect::<BTreeSet<_>>();
        for group in &self.last_catalog_sync.groups {
            let project_id = group.workspace_id.as_deref().unwrap_or("unassigned");
            live_projects.insert(ProjectKey::new(self.host_id.as_str(), project_id));
        }
        let live_worktrees = projection
            .sessions
            .iter()
            .map(|session| session.key.worktree.clone())
            .collect::<BTreeSet<_>>();
        let live_sessions = projection
            .sessions
            .iter()
            .map(|session| &session.key)
            .collect::<BTreeSet<_>>();
        self.expanded_projects
            .retain(|key| live_projects.contains(key));
        self.expanded_worktrees
            .retain(|key| live_worktrees.contains(key));
        self.expanded_subagents
            .retain(|key| live_sessions.contains(key));
        if reveal_selected && let Some(selected) = selected {
            reveal_session(
                selected,
                &mut self.expanded_projects,
                &mut self.expanded_worktrees,
            );
        }
        self.rebuild(projection, selected, reveal_selected, cx);
    }

    fn sync_catalog_if_needed(&mut self, owner: &Entity<Workbench>, cx: &mut Context<Self>) {
        let current_input = self.search_input.read(cx).value().to_string();
        if current_input != self.last_search_input_value {
            self.last_search_input_value.clone_from(&current_input);
            let parent = self.parent.clone();
            cx.defer(move |cx| {
                if let Some(owner) = parent.upgrade() {
                    let unchanged = owner.read(cx).catalog_filter().query == current_input;
                    if !unchanged {
                        owner.update(cx, |owner, cx| {
                            owner.dispatch_catalog_query(current_input, cx);
                        });
                    }
                }
            });
        }
        let snapshot = {
            let owner = owner.read(cx);
            CatalogSyncSnapshot {
                groups: owner.visible_catalog_groups(),
                query: owner.catalog_filter().query.clone(),
                include_archived: owner.catalog_filter().include_archived,
                host_filter: self.host_filter.clone(),
            }
        };
        if snapshot == self.last_catalog_sync {
            return;
        }
        let (projection, selected, archived_live_ids) = {
            let owner = owner.read(cx);
            let archived_live_ids = owner
                .projection
                .sessions
                .iter()
                .filter(|session| owner.is_catalog_session_archived(&session.key.session_id))
                .map(|session| session.key.session_id.clone())
                .collect::<HashSet<_>>();
            (
                owner.projection.clone(),
                owner.source_session().cloned(),
                archived_live_ids,
            )
        };
        for group in &snapshot.groups {
            let project_id = group.workspace_id.as_deref().unwrap_or("unassigned");
            let project_key = ProjectKey::new(self.host_id.as_str(), project_id);
            if self.seen_catalog_projects.insert(project_key.clone()) && selected.is_none() {
                self.expanded_projects.insert(project_key);
            }
        }
        self.last_catalog_sync = snapshot;
        self.rebuild_tree(
            &projection,
            selected.as_ref(),
            false,
            false,
            |session_id| archived_live_ids.contains(session_id),
            cx,
        );
    }

    fn rebuild(
        &mut self,
        projection: &WorkbenchProjection,
        selected: Option<&SessionKey>,
        reveal_selected: bool,
        cx: &mut Context<Self>,
    ) {
        self.rebuild_tree(projection, selected, reveal_selected, true, |_| false, cx);
    }

    fn rebuild_tree(
        &mut self,
        projection: &WorkbenchProjection,
        selected: Option<&SessionKey>,
        reveal_selected: bool,
        notify: bool,
        is_archived: impl Fn(&str) -> bool,
        cx: &mut Context<Self>,
    ) {
        self.hosts =
            collect_hosts_with_catalog(projection, &self.last_catalog_sync.groups, &self.host_id);
        if self
            .host_filter
            .as_ref()
            .is_some_and(|host| !self.hosts.contains(host))
        {
            self.host_filter = None;
        }
        let built = build_merged_items(
            projection,
            &self.last_catalog_sync.groups,
            &self.host_id,
            self.last_catalog_sync.query.trim(),
            self.last_catalog_sync.include_archived,
            self.host_filter.as_deref(),
            &self.expanded_projects,
            &self.expanded_worktrees,
            &self.expanded_subagents,
            is_archived,
        );
        self.targets = built.targets;
        self.row_meta = built.row_meta;
        self.workspace_meta = built.workspace_meta;
        self.expansion_targets = built.expansion_targets;
        let previous_selected_id = self
            .tree
            .read(cx)
            .selected_item()
            .map(|item| item.id.clone());
        self.tree.update(cx, |tree, cx| {
            tree.set_items(built.items, cx);
            if reveal_selected && let Some(selected) = selected {
                let item = TreeItem::new(session_id(selected), "");
                tree.set_selected_item(Some(&item), cx);
            } else if let Some(prev_id) = previous_selected_id
                && self.targets.contains_key(prev_id.as_str())
                && tree.index_of(&prev_id).is_some()
            {
                tree.set_selected_item(Some(&TreeItem::new(prev_id, "")), cx);
            } else if let Some(selected) = selected {
                let item = TreeItem::new(session_id(selected), "");
                if tree.index_of(&item.id).is_some() {
                    tree.set_selected_item(Some(&item), cx);
                } else {
                    tree.set_selected_index(None, cx);
                }
            } else {
                tree.set_selected_index(None, cx);
            }
        });
        if notify {
            cx.notify();
        }
    }

    fn forward_tree_action(
        &self,
        action: &dyn gpui_kit::Action,
        window: &mut Window,
        cx: &mut App,
    ) {
        if self.tree_entry_focus.is_focused(window) {
            cx.stop_propagation();
            self.tree.update(cx, |tree, cx| tree.focus(window, cx));
            window.dispatch_action(action.boxed_clone(), cx);
        }
    }

    fn confirm_session(&mut self, action: &Confirm, window: &mut Window, cx: &mut Context<Self>) {
        if self.tree_entry_focus.is_focused(window) {
            self.forward_tree_action(action, window, cx);
            return;
        }
        if action.secondary {
            return;
        }
        let Some(target) = self
            .tree
            .read(cx)
            .selected_item()
            .filter(|item| !item.is_folder())
            .and_then(|item| self.targets.get(item.id.as_str()))
            .cloned()
        else {
            // Keep Base Tree's expansion behavior for folders.
            return;
        };
        cx.stop_propagation();
        let parent = self.parent.clone();
        window.defer(cx, move |window, cx| {
            if let Some(parent) = parent.upgrade() {
                parent.update(cx, |parent, cx| match target {
                    NavigationTarget::Live(key) => parent.open_session(key, window, cx),
                    NavigationTarget::Catalog {
                        session_id,
                        workspace_id,
                    } => parent.dispatch_catalog_open_session(session_id, workspace_id, cx),
                });
            }
        });
    }

    fn project_form(
        &self,
        owner: &Entity<Workbench>,
        tokens: &super::ResolvedTokens,
        window: &Window,
        cx: &App,
    ) -> impl IntoElement {
        let (opening, enabled, notice) = owner.read(cx).project_form_state();
        let open_project =
            window.listener_for(owner, |this, _: &gpui_kit::ClickEvent, window, cx| {
                this.open_project_from_navigation(window, cx);
            });
        div()
            .id("project-open-form")
            .test_support()
            .mt_2()
            .flex()
            .flex_col()
            .flex_none()
            .gap_1()
            .child(Label::new(PROJECT_PATH_LABEL))
            .child(
                Input::new(&self.project_path)
                    .id("project-path")
                    .aria_label(PROJECT_PATH_LABEL)
                    .w_full()
                    .readonly(opening),
            )
            .child(
                Button::new("project-open")
                    .label(if opening {
                        "Opening…"
                    } else {
                        "Open Project"
                    })
                    .disabled(!enabled)
                    .on_click(open_project),
            )
            .children(notice.map(|notice| {
                div()
                    .id("project-open-status")
                    .test_support()
                    .max_h(px(96.))
                    .min_w_0()
                    .overflow_y_scroll()
                    .text_color(tokens.metis.foreground_secondary)
                    .text_size(tokens.metis.metadata_font_size)
                    .child(Label::new(notice))
            }))
    }

    fn search_bar(
        &self,
        owner: &Entity<Workbench>,
        tokens: &super::ResolvedTokens,
        cx: &App,
    ) -> impl IntoElement {
        let (has_query, overlay) = {
            let owner = owner.read(cx);
            (
                !owner.catalog_filter().query.is_empty(),
                owner.catalog_search_overlay().clone(),
            )
        };
        let status = search_status_text(&overlay);
        let clear_input = self.search_input.clone();
        let clear_owner = self.parent.clone();
        div()
            .id("session-search-region")
            .test_support()
            .flex()
            .flex_col()
            .flex_none()
            .gap_1()
            .mb_1()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_1()
                    .child(
                        div().flex_1().min_w_0().child(
                            Input::new(&self.search_input)
                                .id("session-search-input")
                                .aria_label(SEARCH_SESSIONS_LABEL)
                                .w_full(),
                        ),
                    )
                    .children(has_query.then(|| {
                        Button::new("session-search-clear")
                            .ghost()
                            .label("Clear")
                            .min_h(px(ACTION_BUTTON_MIN_SIZE))
                            .min_w(px(ACTION_BUTTON_MIN_SIZE))
                            .on_click(move |_, window, cx| {
                                clear_input.update(cx, |input, cx| input.set_value("", window, cx));
                                if let Some(owner) = clear_owner.upgrade() {
                                    owner.update(cx, |owner, cx| {
                                        owner.dispatch_catalog_query(String::new(), cx);
                                    });
                                }
                            })
                    })),
            )
            .children(status.map(|(text, is_error)| {
                div()
                    .id("session-search-status")
                    .test_support()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(if is_error {
                        tokens.metis.status_info
                    } else {
                        tokens.metis.foreground_secondary
                    })
                    .child(Label::new(text))
            }))
    }

    fn selected_session_actions(
        &self,
        meta: &SessionRowMeta,
        host_offline: bool,
        tokens: &super::ResolvedTokens,
    ) -> gpui_kit::AnyElement {
        let session_id = &meta.session_id;
        let archived = meta.archived;
        let pin_id = session_id.clone();
        let archive_id = session_id.clone();
        let stop_archive_id = session_id.clone();
        let fork_id = session_id.clone();

        div()
            .id("session-catalog-actions")
            .test_support()
            .flex()
            .flex_col()
            .flex_none()
            .gap_1()
            .pt_2()
            .border_t_1()
            .border_color(tokens.metis.border_subtle)
            .children(meta.search_snippet.as_ref().map(|snippet| {
                div()
                    .id("session-selected-snippet")
                    .test_support()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.foreground_secondary)
                    .child(Label::new(snippet.clone()))
            }))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap_1()
                    .child(catalog_action_button(
                        format!("session-action-pin-{session_id}"),
                        if meta.pinned { "Unpin" } else { "Pin" },
                        host_offline,
                        self.parent.clone(),
                        move |owner, cx| owner.dispatch_catalog_toggle_pin(pin_id.clone(), cx),
                    ))
                    .child(catalog_action_button(
                        format!("session-action-archive-{session_id}"),
                        if archived { "Restore" } else { "Archive" },
                        host_offline,
                        self.parent.clone(),
                        move |owner, cx| {
                            if archived {
                                owner.dispatch_catalog_unarchive_session(archive_id.clone(), cx);
                            } else {
                                owner.dispatch_catalog_archive_session(
                                    archive_id.clone(),
                                    false,
                                    cx,
                                );
                            }
                        },
                    ))
                    .children((meta.running && !archived).then(|| {
                        catalog_action_button(
                            format!("session-action-stop-archive-{session_id}"),
                            "Stop & archive",
                            host_offline,
                            self.parent.clone(),
                            move |owner, cx| {
                                owner.dispatch_catalog_archive_session(
                                    stop_archive_id.clone(),
                                    true,
                                    cx,
                                );
                            },
                        )
                    }))
                    .child(catalog_action_button(
                        format!("session-action-fork-{session_id}"),
                        "Fork",
                        host_offline,
                        self.parent.clone(),
                        move |owner, cx| owner.dispatch_catalog_fork(fork_id.clone(), None, cx),
                    )),
            )
            .into_any_element()
    }

    fn catalog_footer(
        &self,
        owner: &Entity<Workbench>,
        tokens: &super::ResolvedTokens,
        cx: &App,
    ) -> Option<gpui_kit::AnyElement> {
        let (include_archived, notice, host_offline) = {
            let owner = owner.read(cx);
            (
                owner.catalog_filter().include_archived,
                owner.catalog_notice().map(str::to_owned),
                owner.host_access().is_some_and(HostAccessState::is_offline),
            )
        };
        let archived_count: usize = self
            .last_catalog_sync
            .groups
            .iter()
            .map(|group| group.archived_count)
            .sum();
        let selected_meta = self
            .tree
            .read(cx)
            .selected_item()
            .and_then(|item| self.row_meta.get(item.id.as_str()))
            .filter(|meta| meta.has_catalog_backing);
        let show_archived_toggle = archived_count > 0 || include_archived;
        if selected_meta.is_none() && !show_archived_toggle && notice.is_none() {
            return None;
        }
        let toggle_owner = self.parent.clone();
        let dismiss_owner = self.parent.clone();
        Some(
            div()
                .id("session-catalog-footer")
                .test_support()
                .flex()
                .flex_col()
                .flex_none()
                .gap_1()
                .mt_1()
                .children(
                    selected_meta
                        .map(|meta| self.selected_session_actions(meta, host_offline, tokens)),
                )
                .children(show_archived_toggle.then(|| {
                    let label = if include_archived {
                        "Hide archived".to_owned()
                    } else {
                        format!("Show archived ({archived_count})")
                    };
                    Button::new("session-catalog-archived-toggle")
                        .ghost()
                        .label(label)
                        .min_h(px(ACTION_BUTTON_MIN_SIZE))
                        .min_w(px(ACTION_BUTTON_MIN_SIZE))
                        .on_click(move |_, _, cx| {
                            if let Some(owner) = toggle_owner.upgrade() {
                                owner.update(cx, |owner, cx| {
                                    owner.dispatch_catalog_toggle_archived(cx);
                                });
                            }
                        })
                }))
                .children(notice.map(|notice| {
                    div()
                        .id("session-catalog-notice")
                        .test_support()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_1()
                        .px_2()
                        .py_1()
                        .rounded_md()
                        .bg(tokens.metis.code_surface)
                        .border_1()
                        .border_color(tokens.metis.border_subtle)
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .text_size(tokens.metis.metadata_font_size)
                                .text_color(tokens.metis.status_info)
                                .child(Label::new(notice)),
                        )
                        .child(
                            Button::new("session-catalog-notice-dismiss")
                                .ghost()
                                .label("Dismiss")
                                .min_h(px(ACTION_BUTTON_MIN_SIZE))
                                .min_w(px(ACTION_BUTTON_MIN_SIZE))
                                .on_click(move |_, _, cx| {
                                    if let Some(owner) = dismiss_owner.upgrade() {
                                        owner.update(cx, |owner, cx| {
                                            owner.clear_catalog_notice(cx);
                                        });
                                    }
                                }),
                        )
                }))
                .into_any_element(),
        )
    }

    fn tokens(&self, cx: &App) -> super::ResolvedTokens {
        // Navigation reads the complete Rust snapshot through its owner; no
        // value is recovered from Component or Base's lossy theme projection.
        self.parent
            .upgrade()
            .expect("navigation owner is alive")
            .read(cx)
            .theme
            .resolved()
            .clone()
    }
}

impl Render for SessionNavigation {
    #[allow(clippy::too_many_lines)] // Keep the sidebar layout and its interaction scopes together.
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let owner = self.parent.upgrade().expect("navigation owner is alive");
        self.sync_catalog_if_needed(&owner, cx);
        let tree = self.tree.clone();
        let targets = self.targets.clone();
        let row_meta = self.row_meta.clone();
        let workspace_meta = self.workspace_meta.clone();
        let tokens = self.tokens(cx);
        let row_tokens = tokens.clone();
        let empty = targets.is_empty();
        let searching = !self.last_catalog_sync.query.trim().is_empty();
        let host_offline = owner
            .read(cx)
            .host_access()
            .is_some_and(HostAccessState::is_offline);
        let tree_owner = self.parent.clone();
        let tree_element = Tree::new(&tree, move |_, entry, selected, window, _| {
            let id = entry.item().id.clone();
            let label = entry.item().label.clone();
            let marker = if entry.is_folder() {
                if entry.is_expanded() { "▾" } else { "▸" }
            } else {
                ""
            };
            // UI tree depth stays small; subpixel indentation does not need
            // lossless usize precision.
            #[allow(clippy::cast_precision_loss)]
            let indentation = px(entry.depth() as f32 * TREE_INDENT_STEP);
            let meta = row_meta.get(id.as_str());
            let workspace = workspace_meta.get(id.as_str());
            let row_content = render_tree_row_content(
                marker,
                label,
                meta,
                workspace,
                host_offline,
                &tree_owner,
                &row_tokens,
            );
            let item = ListItem::new(id.clone())
                .w_full()
                .rounded_md()
                .pl(indentation)
                .when(selected, |item| {
                    item.bg(row_tokens.projected.selection)
                        .text_color(row_tokens.projected.foreground)
                })
                .child(row_content);
            let (Some(target), Some(owner)) =
                (targets.get(id.as_str()).cloned(), tree_owner.upgrade())
            else {
                return item;
            };
            let listener =
                window.listener_for(&owner, move |this, _: &gpui_kit::ClickEvent, window, cx| {
                    match target.clone() {
                        NavigationTarget::Live(session) => {
                            this.open_session(session, window, cx);
                        }
                        NavigationTarget::Catalog {
                            session_id,
                            workspace_id,
                        } => {
                            this.dispatch_catalog_open_session(session_id, workspace_id, cx);
                        }
                    }
                });
            item.on_click(move |event, window, cx| listener(event, window, cx))
        });
        let filter_listener = window.listener_for(&owner, |this, open: &bool, window, cx| {
            this.host_filter_changed(*open, window, cx);
        });
        let hosts = self.hosts.clone();
        let host_filter = self.host_filter.clone();
        let action_context = self.filter_focus.clone();
        let filter = Button::new("host-filter")
            .ghost()
            .label(host_filter.as_deref().unwrap_or("All Hosts"))
            .dropdown_caret(true)
            .disabled(hosts.is_empty())
            .track_focus(&self.filter_focus)
            .dropdown_menu(move |menu, _, _| {
                let menu = menu.action_context(action_context.clone()).menu_with_check(
                    "All Hosts",
                    host_filter.is_none(),
                    Box::new(SelectHost(None)),
                );
                hosts.iter().fold(menu, |menu, host| {
                    menu.menu_with_check(
                        host.clone(),
                        host_filter.as_ref() == Some(host),
                        Box::new(SelectHost(Some(host.clone()))),
                    )
                })
            })
            .on_open_change(move |open, window, cx| filter_listener(open, window, cx));
        let footer = self.catalog_footer(&owner, &tokens, cx);
        div()
            .flex()
            .flex_col()
            .size_full()
            .px_2()
            .py(tokens.metis.density_gap)
            .on_action(cx.listener(|this, action: &SelectHost, _, cx| {
                this.select_host(action.0.clone(), cx);
            }))
            .child(self.search_bar(&owner, &tokens, cx))
            .child(filter)
            .child(self.project_form(&owner, &tokens, window, cx))
            .children(empty.then(|| {
                div()
                    .id("session-navigation-empty")
                    .test_support()
                    .text_color(tokens.metis.foreground_secondary)
                    .text_size(tokens.metis.metadata_font_size)
                    .child(if searching {
                        "No matching sessions"
                    } else {
                        "No Sessions"
                    })
            }))
            .child(
                // The absolute inner surface gives the virtualized Tree a
                // definite viewport below the variable-height project form.
                div()
                    .id("session-navigation-tree")
                    .test_support()
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .key_context(NAVIGATION_CONTEXT)
                    .when(!empty, |region| {
                        region
                            .track_focus(&self.tree_entry_focus)
                            .aria_label("Project Sessions")
                            .border_1()
                            .border_color(gpui_kit::transparent_black())
                            .focus(|style| style.border_color(tokens.projected.ring))
                    })
                    .capture_action(cx.listener(|this, action: &SelectUp, window, cx| {
                        this.forward_tree_action(action, window, cx);
                    }))
                    .capture_action(cx.listener(|this, action: &SelectDown, window, cx| {
                        this.forward_tree_action(action, window, cx);
                    }))
                    .capture_action(cx.listener(|this, action: &SelectLeft, window, cx| {
                        this.forward_tree_action(action, window, cx);
                    }))
                    .capture_action(cx.listener(|this, action: &SelectRight, window, cx| {
                        this.forward_tree_action(action, window, cx);
                    }))
                    .capture_action(cx.listener(Self::confirm_session))
                    .child(div().absolute().inset_0().child(tree_element.size_full())),
            )
            .children(footer)
    }
}

fn catalog_action_button(
    id: String,
    label: &'static str,
    disabled: bool,
    owner: WeakEntity<Workbench>,
    action: impl Fn(&mut Workbench, &mut Context<Workbench>) + 'static,
) -> Button {
    Button::new(id)
        .ghost()
        .label(label)
        .min_h(px(ACTION_BUTTON_MIN_SIZE))
        .min_w(px(ACTION_BUTTON_MIN_SIZE))
        .disabled(disabled)
        .on_click(move |_, _, cx| {
            if let Some(owner) = owner.upgrade() {
                owner.update(cx, |owner, cx| action(owner, cx));
            }
        })
}

fn search_status_text(overlay: &SessionSearchOverlay) -> Option<(String, bool)> {
    if overlay.loading {
        Some(("Searching messages…".to_owned(), false))
    } else if let Some(error) = &overlay.error {
        Some((error.clone(), true))
    } else if overlay.has_more {
        Some(("Showing top message matches".to_owned(), false))
    } else {
        None
    }
}

fn render_tree_row_content(
    marker: &'static str,
    label: gpui_kit::SharedString,
    meta: Option<&SessionRowMeta>,
    workspace: Option<&WorkspaceRowMeta>,
    host_offline: bool,
    tree_owner: &WeakEntity<Workbench>,
    tokens: &super::ResolvedTokens,
) -> gpui_kit::AnyElement {
    let mut row = div()
        .flex()
        .items_center()
        .gap_2()
        .w_full()
        .min_w_0()
        .child(div().w(px(12.)).flex_none().child(marker))
        .child(div().flex_1().min_w_0().truncate().child(label));

    if let Some(meta) = meta {
        if meta.pinned {
            row = row.child(
                div()
                    .id(format!("session-badge-pinned-{}", meta.session_id))
                    .test_support()
                    .flex_none()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.foreground_secondary)
                    .child("Pinned"),
            );
        }
        if meta.running {
            row = row.child(
                div()
                    .id(format!("session-badge-running-{}", meta.session_id))
                    .test_support()
                    .flex_none()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.status_info)
                    .child("Running"),
            );
        }
        if meta.archived {
            row = row.child(
                div()
                    .id(format!("session-badge-archived-{}", meta.session_id))
                    .test_support()
                    .flex_none()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.foreground_secondary)
                    .child("Archived"),
            );
        }
        if let Some(snippet) = &meta.search_snippet {
            row = row.child(
                div()
                    .id(format!("session-snippet-{}", meta.session_id))
                    .test_support()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(tokens.metis.metadata_font_size)
                    .text_color(tokens.metis.foreground_secondary)
                    .child(Label::new(snippet.clone())),
            );
        }
    }

    if let Some(workspace) = workspace {
        let create_owner = tree_owner.clone();
        let workspace_id = workspace.workspace_id.clone();
        row = row.child(
            Button::new(format!("workspace-new-session-{workspace_id}"))
                .ghost()
                .label("New session")
                .min_h(px(ACTION_BUTTON_MIN_SIZE))
                .min_w(px(ACTION_BUTTON_MIN_SIZE))
                .disabled(host_offline)
                .on_click(move |_, _, cx| {
                    cx.stop_propagation();
                    if let Some(owner) = create_owner.upgrade() {
                        owner.update(cx, |owner, cx| {
                            owner.dispatch_catalog_create_session(workspace_id.clone(), cx);
                        });
                    }
                }),
        );
    }

    row.into_any_element()
}

fn set_expansion<K: Clone + Ord>(keys: &mut BTreeSet<K>, key: &K, expanded: bool) {
    if expanded {
        keys.insert(key.clone());
    } else {
        keys.remove(key);
    }
}

fn bind_tree_keys(cx: &mut App) {
    // The tab stop forwards to the Base Tree, which owns row movement and
    // folder expansion but does not bind Enter itself.
    let tree_context = format!("{NAVIGATION_CONTEXT} > {}", tree_key_context());
    cx.bind_keys([
        KeyBinding::new("up", SelectUp, Some(NAVIGATION_CONTEXT)),
        KeyBinding::new("down", SelectDown, Some(NAVIGATION_CONTEXT)),
        KeyBinding::new("left", SelectLeft, Some(NAVIGATION_CONTEXT)),
        KeyBinding::new("right", SelectRight, Some(NAVIGATION_CONTEXT)),
        KeyBinding::new(
            "enter",
            Confirm { secondary: false },
            Some(NAVIGATION_CONTEXT),
        ),
        KeyBinding::new("enter", Confirm { secondary: false }, Some(&tree_context)),
    ]);
}

fn reveal_session(
    selected: &SessionKey,
    expanded_projects: &mut BTreeSet<ProjectKey>,
    expanded_worktrees: &mut BTreeSet<WorktreeKey>,
) {
    expanded_projects.insert(selected.worktree.project.clone());
    expanded_worktrees.insert(selected.worktree.clone());
}

fn collect_hosts(projection: &WorkbenchProjection) -> BTreeSet<String> {
    projection
        .sessions
        .iter()
        .map(|session| session.key.worktree.project.host_id.clone())
        .collect()
}

fn collect_hosts_with_catalog(
    projection: &WorkbenchProjection,
    catalog_groups: &[CatalogWorkspaceGroup],
    catalog_host_id: &str,
) -> BTreeSet<String> {
    let mut hosts = collect_hosts(projection);
    if !catalog_groups.is_empty() {
        hosts.insert(catalog_host_id.to_owned());
    }
    hosts
}

pub(super) fn catalog_session_tree_id(workspace_id: &str, session_id: &str) -> String {
    logical_id("catalog-session", &[workspace_id, session_id])
}

struct MergedTreeItems {
    items: Vec<TreeItem>,
    targets: BTreeMap<String, NavigationTarget>,
    row_meta: BTreeMap<String, SessionRowMeta>,
    workspace_meta: BTreeMap<String, WorkspaceRowMeta>,
    expansion_targets: BTreeMap<String, ExpansionTarget>,
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
fn build_merged_items(
    projection: &WorkbenchProjection,
    catalog_groups: &[CatalogWorkspaceGroup],
    catalog_host_id: &str,
    trimmed_query: &str,
    include_archived: bool,
    host_filter: Option<&str>,
    expanded_projects: &BTreeSet<ProjectKey>,
    expanded_worktrees: &BTreeSet<WorktreeKey>,
    expanded_subagents: &BTreeSet<SessionKey>,
    is_archived: impl Fn(&str) -> bool,
) -> MergedTreeItems {
    if catalog_groups.is_empty() && trimmed_query.is_empty() {
        let (items, live_targets, expansion_targets) = build_items(
            projection,
            host_filter,
            expanded_projects,
            expanded_worktrees,
            expanded_subagents,
        );
        let targets = live_targets
            .into_iter()
            .map(|(id, key)| (id, NavigationTarget::Live(key)))
            .collect();
        return MergedTreeItems {
            items,
            targets,
            row_meta: BTreeMap::new(),
            workspace_meta: BTreeMap::new(),
            expansion_targets,
        };
    }

    let live_by_id: HashMap<&str, &super::SessionProjection> = projection
        .sessions
        .iter()
        .map(|session| (session.key.session_id.as_str(), session))
        .collect();
    let mut rendered_live_ids: HashSet<&str> = HashSet::new();
    let mut host_projects: BTreeMap<String, Vec<TreeItem>> = BTreeMap::new();
    let mut targets = BTreeMap::new();
    let mut row_meta = BTreeMap::new();
    let mut workspace_meta = BTreeMap::new();
    let mut expansion_targets = BTreeMap::new();
    let searching = !trimmed_query.is_empty();

    if host_filter.is_none_or(|filter| filter == catalog_host_id) {
        for group in catalog_groups {
            let project_id_str = group.workspace_id.as_deref().unwrap_or("unassigned");
            let project_key = ProjectKey::new(catalog_host_id, project_id_str);
            let tree_project_id = logical_id("project", &[catalog_host_id, project_id_str]);
            expansion_targets.insert(
                tree_project_id.clone(),
                ExpansionTarget::Project(project_key.clone()),
            );
            if let Some(workspace_id) = &group.workspace_id {
                workspace_meta.insert(
                    tree_project_id.clone(),
                    WorkspaceRowMeta {
                        workspace_id: workspace_id.clone(),
                    },
                );
            }
            let mut session_items = Vec::new();
            for entry in &group.sessions {
                let (id, target, item, running) =
                    if let Some(live) = live_by_id.get(entry.session_id.as_str()).copied() {
                        rendered_live_ids.insert(live.key.session_id.as_str());
                        let id = session_id(&live.key);
                        let title = if entry.title.is_empty() {
                            live.title.clone()
                        } else {
                            entry.title.clone()
                        };
                        let item = session_item_with_title(
                            id.clone(),
                            live,
                            title,
                            expanded_subagents,
                            &mut expansion_targets,
                        );
                        let running = entry.running || live.execution == ExecutionState::Running;
                        (id, NavigationTarget::Live(live.key.clone()), item, running)
                    } else {
                        let id = catalog_session_tree_id(project_id_str, &entry.session_id);
                        let item = TreeItem::new(id.clone(), entry.title.clone());
                        (
                            id,
                            NavigationTarget::Catalog {
                                session_id: entry.session_id.clone(),
                                workspace_id: entry.workspace_id.clone(),
                            },
                            item,
                            entry.running,
                        )
                    };
                targets.insert(id.clone(), target);
                row_meta.insert(
                    id,
                    SessionRowMeta {
                        session_id: entry.session_id.clone(),
                        pinned: entry.pinned,
                        archived: entry.archived,
                        running,
                        search_snippet: entry.search_snippet.clone(),
                        has_catalog_backing: true,
                    },
                );
                session_items.push(item);
            }
            if !searching {
                for live in &projection.sessions {
                    if live.key.worktree.project == project_key
                        && !rendered_live_ids.contains(live.key.session_id.as_str())
                        && (include_archived || !is_archived(&live.key.session_id))
                    {
                        rendered_live_ids.insert(live.key.session_id.as_str());
                        let id = session_id(&live.key);
                        targets.insert(id.clone(), NavigationTarget::Live(live.key.clone()));
                        session_items.push(session_item(
                            id,
                            live,
                            expanded_subagents,
                            &mut expansion_targets,
                        ));
                    }
                }
            }
            host_projects
                .entry(catalog_host_id.to_owned())
                .or_default()
                .push(
                    TreeItem::new(tree_project_id, group.title.clone())
                        .expanded(expanded_projects.contains(&project_key) || searching)
                        .children(session_items),
                );
        }
    }

    append_remaining_live_projects(
        projection,
        &rendered_live_ids,
        trimmed_query,
        include_archived,
        host_filter,
        expanded_projects,
        expanded_worktrees,
        expanded_subagents,
        &is_archived,
        &mut host_projects,
        &mut targets,
        &mut expansion_targets,
    );

    let items = host_projects
        .into_iter()
        .map(|(host, project_items)| {
            TreeItem::new(logical_id("host", &[&host]), host)
                .expanded(true)
                .children(project_items)
        })
        .collect();
    MergedTreeItems {
        items,
        targets,
        row_meta,
        workspace_meta,
        expansion_targets,
    }
}

fn build_items(
    projection: &WorkbenchProjection,
    host_filter: Option<&str>,
    expanded_projects: &BTreeSet<ProjectKey>,
    expanded_worktrees: &BTreeSet<WorktreeKey>,
    expanded_subagents: &BTreeSet<SessionKey>,
) -> (
    Vec<TreeItem>,
    BTreeMap<String, SessionKey>,
    BTreeMap<String, ExpansionTarget>,
) {
    let mut groups: BTreeMap<
        String,
        BTreeMap<ProjectKey, BTreeMap<WorktreeKey, Vec<&super::SessionProjection>>>,
    > = BTreeMap::new();
    for session in &projection.sessions {
        groups
            .entry(session.key.worktree.project.host_id.clone())
            .or_default()
            .entry(session.key.worktree.project.clone())
            .or_default()
            .entry(session.key.worktree.clone())
            .or_default()
            .push(session);
    }

    let mut roots = Vec::new();
    let mut targets = BTreeMap::new();
    let mut expansion_targets = BTreeMap::new();
    groups.retain(|host, _| host_filter.is_none_or(|filter| filter == host.as_str()));
    for (host, projects) in groups {
        let mut project_items = Vec::new();
        for (project, worktrees) in projects {
            let project_id = logical_id("project", &[&project.host_id, &project.project_id]);
            expansion_targets.insert(
                project_id.clone(),
                ExpansionTarget::Project(project.clone()),
            );
            let title = worktrees
                .values()
                .flatten()
                .next()
                .map_or(project.project_id.as_str(), |session| {
                    session.project_title.as_str()
                });
            let has_multiple_worktrees = worktrees.len() > 1;
            let mut project_children = Vec::new();
            for (worktree, sessions) in worktrees {
                let worktree_id = logical_id(
                    "worktree",
                    &[
                        &worktree.project.host_id,
                        &worktree.project.project_id,
                        &worktree.worktree_id,
                    ],
                );
                if has_multiple_worktrees {
                    expansion_targets.insert(
                        worktree_id.clone(),
                        ExpansionTarget::Worktree(worktree.clone()),
                    );
                }
                let mut session_items = Vec::new();
                for session in sessions {
                    let id = session_id(&session.key);
                    targets.insert(id.clone(), session.key.clone());
                    session_items.push(session_item(
                        id,
                        session,
                        expanded_subagents,
                        &mut expansion_targets,
                    ));
                }
                if has_multiple_worktrees {
                    project_children.push(
                        TreeItem::new(worktree_id, worktree.worktree_id.clone())
                            .expanded(expanded_worktrees.contains(&worktree))
                            .children(session_items),
                    );
                } else {
                    project_children.extend(session_items);
                }
            }
            project_items.push(
                TreeItem::new(project_id, title.to_owned())
                    .expanded(expanded_projects.contains(&project))
                    .children(project_children),
            );
        }
        roots.push(
            TreeItem::new(logical_id("host", &[&host]), host)
                .expanded(true)
                .children(project_items),
        );
    }
    (roots, targets, expansion_targets)
}

#[allow(clippy::too_many_arguments)]
fn append_remaining_live_projects(
    projection: &WorkbenchProjection,
    rendered_live_ids: &HashSet<&str>,
    trimmed_query: &str,
    include_archived: bool,
    host_filter: Option<&str>,
    expanded_projects: &BTreeSet<ProjectKey>,
    expanded_worktrees: &BTreeSet<WorktreeKey>,
    expanded_subagents: &BTreeSet<SessionKey>,
    is_archived: &impl Fn(&str) -> bool,
    host_projects: &mut BTreeMap<String, Vec<TreeItem>>,
    targets: &mut BTreeMap<String, NavigationTarget>,
    expansion_targets: &mut BTreeMap<String, ExpansionTarget>,
) {
    let query_lower = trimmed_query.to_lowercase();
    let mut remaining: BTreeMap<
        String,
        BTreeMap<ProjectKey, BTreeMap<WorktreeKey, Vec<&super::SessionProjection>>>,
    > = BTreeMap::new();
    for session in &projection.sessions {
        if rendered_live_ids.contains(session.key.session_id.as_str()) {
            continue;
        }
        if host_filter.is_some_and(|filter| filter != session.key.worktree.project.host_id.as_str())
        {
            continue;
        }
        if !include_archived && is_archived(&session.key.session_id) {
            continue;
        }
        if !query_lower.is_empty()
            && !session.title.to_lowercase().contains(&query_lower)
            && !session.project_title.to_lowercase().contains(&query_lower)
        {
            continue;
        }
        remaining
            .entry(session.key.worktree.project.host_id.clone())
            .or_default()
            .entry(session.key.worktree.project.clone())
            .or_default()
            .entry(session.key.worktree.clone())
            .or_default()
            .push(session);
    }
    for (host, projects) in remaining {
        let host_entry = host_projects.entry(host).or_default();
        for (project, worktrees) in projects {
            let project_id = logical_id("project", &[&project.host_id, &project.project_id]);
            expansion_targets.insert(
                project_id.clone(),
                ExpansionTarget::Project(project.clone()),
            );
            let title = worktrees
                .values()
                .flatten()
                .next()
                .map_or(project.project_id.as_str(), |session| {
                    session.project_title.as_str()
                });
            let has_multiple_worktrees = worktrees.len() > 1;
            let mut project_children = Vec::new();
            for (worktree, sessions) in worktrees {
                let worktree_id = logical_id(
                    "worktree",
                    &[
                        &worktree.project.host_id,
                        &worktree.project.project_id,
                        &worktree.worktree_id,
                    ],
                );
                if has_multiple_worktrees {
                    expansion_targets.insert(
                        worktree_id.clone(),
                        ExpansionTarget::Worktree(worktree.clone()),
                    );
                }
                let mut session_items = Vec::new();
                for session in sessions {
                    let id = session_id(&session.key);
                    targets.insert(id.clone(), NavigationTarget::Live(session.key.clone()));
                    session_items.push(session_item(
                        id,
                        session,
                        expanded_subagents,
                        expansion_targets,
                    ));
                }
                if has_multiple_worktrees {
                    project_children.push(
                        TreeItem::new(worktree_id, worktree.worktree_id.clone())
                            .expanded(
                                expanded_worktrees.contains(&worktree) || !query_lower.is_empty(),
                            )
                            .children(session_items),
                    );
                } else {
                    project_children.extend(session_items);
                }
            }
            host_entry.push(
                TreeItem::new(project_id, title.to_owned())
                    .expanded(expanded_projects.contains(&project) || !query_lower.is_empty())
                    .children(project_children),
            );
        }
    }
}

fn session_item(
    id: String,
    session: &super::SessionProjection,
    expanded_subagents: &BTreeSet<SessionKey>,
    expansion_targets: &mut BTreeMap<String, ExpansionTarget>,
) -> TreeItem {
    session_item_with_title(
        id,
        session,
        session.title.clone(),
        expanded_subagents,
        expansion_targets,
    )
}

fn session_item_with_title(
    id: String,
    session: &super::SessionProjection,
    title: String,
    expanded_subagents: &BTreeSet<SessionKey>,
    expansion_targets: &mut BTreeMap<String, ExpansionTarget>,
) -> TreeItem {
    if session.subagents.is_empty() {
        return TreeItem::new(id, title);
    }
    let children = session
        .subagents
        .iter()
        .map(|subagent| {
            TreeItem::new(
                logical_id("subagent", &[&id, &subagent.key.subagent_id]),
                format!("{} · read-only model only", subagent.title),
            )
            .disabled(true)
        })
        .collect::<Vec<_>>();
    expansion_targets.insert(id.clone(), ExpansionTarget::Subagent(session.key.clone()));
    TreeItem::new(id, title)
        .expanded(expanded_subagents.contains(&session.key))
        .children(children)
}

#[cfg(test)]
mod tests {
    use std::rc::Rc;

    use super::*;
    use crate::workbench::{
        identity::SubagentKey,
        session::{
            ConnectionState, ExecutionState, SessionCommandState, SessionPermissionState,
            SessionProjection, SubagentProjection,
        },
        stats::StatsInput,
    };

    fn session(
        host: &str,
        project: &str,
        worktree: &str,
        id: &str,
        title: &str,
    ) -> SessionProjection {
        SessionProjection {
            key: SessionKey::new(
                WorktreeKey::new(ProjectKey::new(host, project), worktree),
                id,
            ),
            connection: ConnectionState::Online,
            project_title: project.to_owned(),
            title: title.to_owned(),
            generation: 1,
            execution: ExecutionState::NotExecuted,
            items: Rc::new(Vec::new()),
            turns: Rc::default(),
            active_turn: None,
            standalone_approvals: Vec::new(),
            queue: Vec::new(),
            permission: SessionPermissionState::default(),
            commands: SessionCommandState::default(),
            image_limits: None,
            models: Rc::default(),
            initial_selection: None,
            loading_models: false,
            prompt_pending: false,
            stats: StatsInput::default(),
            subagents: Vec::new(),
        }
    }

    fn prototype() -> WorkbenchProjection {
        let mut deployment = session("h-local", "p-local-atlas", "w-atlas", "s5", "更新部署手册");
        deployment.subagents = vec![
            SubagentProjection {
                key: SubagentKey::new(deployment.key.clone(), "child-running"),
                title: "检查部署环境".to_owned(),
                continuable: true,
            },
            SubagentProjection {
                key: SubagentKey::new(deployment.key.clone(), "child-complete"),
                title: "核对文档链接".to_owned(),
                continuable: false,
            },
        ];
        WorkbenchProjection {
            sessions: vec![
                session(
                    "h-local",
                    "p-local-metis",
                    "w-main",
                    "s1",
                    "修复重连后的旧审批",
                ),
                session(
                    "h-local",
                    "p-local-metis",
                    "w-main",
                    "s2",
                    "补充重连回归测试",
                ),
                session(
                    "h-build",
                    "p-build-metis",
                    "w-release",
                    "s4",
                    "打包 portable host",
                ),
                deployment,
                session("h-local", "p-local-atlas", "w-atlas", "s6", "检查文档链接"),
                session(
                    "h-local",
                    "p-local-atlas",
                    "w-review",
                    "s3",
                    "审查差异提示文案",
                ),
            ],
        }
    }

    fn project_key(host: &str, project: &str) -> ProjectKey {
        ProjectKey::new(host, project)
    }

    fn worktree_key(host: &str, project: &str, worktree: &str) -> WorktreeKey {
        WorktreeKey::new(project_key(host, project), worktree)
    }

    fn worktree_id(host: &str, project: &str, worktree: &str) -> String {
        logical_id("worktree", &[host, project, worktree])
    }

    fn ids(items: &[TreeItem]) -> Vec<String> {
        items.iter().map(|item| item.id.to_string()).collect()
    }

    fn project<'a>(roots: &'a [TreeItem], host: &str, project: &str) -> &'a TreeItem {
        let host_id = logical_id("host", &[host]);
        let project_id = logical_id("project", &[host, project]);
        roots
            .iter()
            .find(|item| item.id.as_str() == host_id)
            .and_then(|host| {
                host.children
                    .iter()
                    .find(|item| item.id.as_str() == project_id)
            })
            .unwrap_or_else(|| panic!("missing {host}/{project}"))
    }

    fn child<'a>(item: &'a TreeItem, id: &str) -> &'a TreeItem {
        item.children
            .iter()
            .find(|item| item.id.as_str() == id)
            .unwrap_or_else(|| panic!("missing child {id}"))
    }

    #[test]
    fn prototype_flattens_single_worktrees_and_reveals_only_the_selected_path() {
        let projection = prototype();
        let selected = projection
            .sessions
            .iter()
            .find(|session| session.key.session_id == "s3")
            .expect("s3")
            .key
            .clone();
        let mut projects = BTreeSet::new();
        let mut worktrees = BTreeSet::new();
        reveal_session(&selected, &mut projects, &mut worktrees);

        assert_eq!(
            projects,
            BTreeSet::from([project_key("h-local", "p-local-atlas")])
        );
        assert_eq!(
            worktrees,
            BTreeSet::from([worktree_key("h-local", "p-local-atlas", "w-review")])
        );

        let (roots, targets, expansion_targets) =
            build_items(&projection, None, &projects, &worktrees, &BTreeSet::new());
        assert_eq!(roots.len(), 2, "the fixture has two distinct Hosts");
        assert_eq!(targets.len(), 6, "subagents are not domain Sessions");

        let metis = project(&roots, "h-local", "p-local-metis");
        assert!(!metis.is_expanded());
        assert_eq!(
            ids(&metis.children),
            vec![
                session_id(&projection.sessions[0].key),
                session_id(&projection.sessions[1].key)
            ],
            "a single Worktree is flattened into its Project"
        );
        assert!(!expansion_targets.contains_key(&worktree_id(
            "h-local",
            "p-local-metis",
            "w-main"
        )));
        let build = project(&roots, "h-build", "p-build-metis");
        assert_eq!(
            ids(&build.children),
            vec![session_id(&projection.sessions[2].key)]
        );

        let atlas = project(&roots, "h-local", "p-local-atlas");
        assert!(atlas.is_expanded());
        assert_eq!(
            ids(&atlas.children),
            vec![
                worktree_id("h-local", "p-local-atlas", "w-atlas"),
                worktree_id("h-local", "p-local-atlas", "w-review"),
            ]
        );
        assert!(!child(atlas, &worktree_id("h-local", "p-local-atlas", "w-atlas")).is_expanded());
        assert!(child(atlas, &worktree_id("h-local", "p-local-atlas", "w-review")).is_expanded());
    }

    #[test]
    fn revealing_sessions_preserves_independent_project_worktree_and_subagent_expansion() {
        let projection = prototype();
        let selected = |id: &str| {
            projection
                .sessions
                .iter()
                .find(|session| session.key.session_id == id)
                .unwrap_or_else(|| panic!("missing {id}"))
                .key
                .clone()
        };
        let mut projects = BTreeSet::new();
        let mut worktrees = BTreeSet::new();
        for id in ["s3", "s1", "s5"] {
            reveal_session(&selected(id), &mut projects, &mut worktrees);
        }
        let subagents = BTreeSet::from([selected("s5")]);

        assert_eq!(
            projects,
            BTreeSet::from([
                project_key("h-local", "p-local-atlas"),
                project_key("h-local", "p-local-metis"),
            ])
        );
        assert_eq!(
            worktrees,
            BTreeSet::from([
                worktree_key("h-local", "p-local-atlas", "w-atlas"),
                worktree_key("h-local", "p-local-atlas", "w-review"),
                worktree_key("h-local", "p-local-metis", "w-main"),
            ]),
            "revealing a Session must not collapse another Worktree"
        );

        projects.remove(&project_key("h-local", "p-local-atlas"));
        let (roots, _, _) = build_items(&projection, None, &projects, &worktrees, &subagents);
        let atlas = project(&roots, "h-local", "p-local-atlas");
        assert!(!atlas.is_expanded());
        let main = child(atlas, &worktree_id("h-local", "p-local-atlas", "w-atlas"));
        let review = child(atlas, &worktree_id("h-local", "p-local-atlas", "w-review"));
        assert!(main.is_expanded(), "Project collapse hides, not resets");
        assert!(review.is_expanded(), "Project collapse hides, not resets");
        assert!(
            child(main, &session_id(&selected("s5"))).is_expanded(),
            "Subagent expansion is independent of both ancestor sets"
        );
    }
}
