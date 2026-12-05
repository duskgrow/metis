//! Private Host lifetime and per-Session transport ownership for the Workbench.

use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    rc::Rc,
    time::Duration,
};

use gpui_kit::{Context, FocusHandle, SharedString, Task, Window};
use metis::{
    client::{
        ConfigurableProvider, CredentialInfo, DiscoveredModel, ModelDiscoveryRequest, Project,
        SettingsDescription, SettingsNamespaceView, SettingsPathOp,
    },
    runtime::DshSupervisor,
    session_transport::{
        HostConfigError, LocalHostRegistry, LocalProjectClient, LocalSession, LocalSessionConfig,
        LocalSessionError, SessionTransport, TransportCommand, TransportEvent,
    },
};
use serde_json::Value;
use tokio::sync::mpsc;

use super::{
    ConnectionState, EffectHandler, EffectResult, HostAccessState, SessionIntent, SessionKey,
    SessionProjection, Workbench, WorkbenchProjection, bounded_status,
    host_bridge::{GitDiffResult, HostSessionBridge, PromptReceipt},
};
use crate::workbench::identity::{ProjectKey, WorktreeKey};

// Each open Session keeps a transport and an owner subscription to Host events.
const MAX_LOCAL_SESSIONS: usize = 16;
const RECONNECT_MIN_DELAY: Duration = Duration::from_millis(250);
const RECONNECT_MAX_DELAY: Duration = Duration::from_secs(5);

#[cfg(test)]
thread_local! {
    pub(super) static COLD_START_RESULTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

pub(super) struct ActiveSession {
    pub(super) transport: SessionTransport,
    pub(super) bridge: HostSessionBridge,
    // Authenticated transport access can recover before its fresh Session snapshot.
    connection: ConnectionState,
    pump: Option<Task<()>>,
    reconnect: Option<Task<()>>,
    reconnect_attempt: u32,
}

impl ActiveSession {
    #[cfg(test)]
    pub(super) fn replace_bridge_for_test(&mut self, bridge: HostSessionBridge) {
        // Scripted transport events must not race an already scheduled reconnect.
        self.reconnect = None;
        self.bridge = bridge;
    }
}

impl Drop for ActiveSession {
    fn drop(&mut self) {
        self.pump.take();
        self.reconnect.take();
        self.transport.close_and_join();
    }
}

pub(super) struct ActiveHost {
    pub(super) local: LocalSession,
    pub(super) sessions: Rc<RefCell<BTreeMap<SessionKey, ActiveSession>>>,
}

impl ActiveHost {
    pub(super) fn connection(&self) -> ConnectionState {
        if self
            .sessions
            .borrow()
            .values()
            .any(|session| session.connection == ConnectionState::Online)
        {
            ConnectionState::Online
        } else {
            ConnectionState::Offline
        }
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn client(&self) -> LocalProjectClient {
        self.local.project_client()
    }

    /// Ask every live Session bridge owned by this window to re-read the Host
    /// model catalog without reconnecting. Returns the number of local bridges notified.
    #[allow(dead_code)] // Invoked after Host-scoped saves and by broadcast_model_catalog_refresh.
    pub(super) fn broadcast_local_model_catalog_refresh(&self) -> usize {
        let mut notified = 0;
        for active in self.sessions.borrow_mut().values_mut() {
            if active.bridge.request_model_catalog_refresh() {
                notified += 1;
            }
        }
        notified
    }

    /// Ask every live Session bridge on this Host — both in this window and in
    /// any other window sharing the same `SharedHost` — to re-read the Host model
    /// catalog without reconnecting. Returns the number of local bridges notified.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn broadcast_model_catalog_refresh(&self) -> usize {
        self.local.project_client().notify_model_catalog_refresh();
        self.broadcast_local_model_catalog_refresh()
    }

    /// Describe Host settings namespaces (`settings/describe`).
    ///
    /// Blocks the calling thread; GPUI UI callers (such as Models settings)
    /// must use the non-blocking `Workbench::describe_host_settings` `Task` API instead.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn describe_settings(&self) -> Result<SettingsDescription, HostConfigError> {
        self.client().describe_settings()
    }

    /// Merge `patch` into one Host settings namespace (`settings/update`) and
    /// refresh model catalogs across this window and any sibling windows sharing the Host.
    ///
    /// Blocks the calling thread; GPUI UI callers (such as Models settings)
    /// must use the non-blocking `Workbench::update_host_settings` `Task` API instead.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn update_settings(
        &self,
        ns: &str,
        patch: Value,
        expected_revision: Option<u64>,
    ) -> Result<SettingsNamespaceView, HostConfigError> {
        let updated = self
            .client()
            .update_settings(ns, patch, expected_revision)?;
        // `LocalProjectClient::update_settings` already notified sibling windows via the
        // Host-scoped watch channel; notify this window's local bridges directly too.
        self.broadcast_local_model_catalog_refresh();
        Ok(updated)
    }

    /// Apply path-addressed edits to one Host settings namespace (`settings/mutate`) and
    /// refresh model catalogs across this window and any sibling windows sharing the Host.
    ///
    /// Blocks the calling thread; GPUI UI callers (such as Models settings)
    /// must use the non-blocking `Workbench::mutate_host_settings` `Task` API instead.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn mutate_settings(
        &self,
        ns: &str,
        ops: &[SettingsPathOp],
        expected_revision: Option<u64>,
    ) -> Result<SettingsNamespaceView, HostConfigError> {
        let updated = self.client().mutate_settings(ns, ops, expected_revision)?;
        self.broadcast_local_model_catalog_refresh();
        Ok(updated)
    }

    /// Describe masked metadata for Host credential references (`credentials/describe`).
    ///
    /// Blocks the calling thread; GPUI UI callers (such as Models settings)
    /// must use the non-blocking `Workbench::describe_host_credentials` `Task` API instead.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn describe_credentials(
        &self,
        refs: &[&str],
    ) -> Result<HashMap<String, CredentialInfo>, HostConfigError> {
        self.client().describe_credentials(refs)
    }

    /// Store one API key reference in the Host credential store (`credentials/set`) and
    /// refresh model catalogs across this window and any sibling windows sharing the Host.
    ///
    /// Blocks the calling thread; GPUI UI callers (such as Models settings)
    /// must use the non-blocking `Workbench::set_host_credential` `Task` API instead.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn set_credential(
        &self,
        reference: &str,
        value: &str,
    ) -> Result<(), HostConfigError> {
        self.client().set_credential(reference, value)?;
        self.broadcast_local_model_catalog_refresh();
        Ok(())
    }

    /// Remove one stored API key reference from the Host credential store (`credentials/unset`)
    /// and refresh model catalogs across this window and any sibling windows sharing the Host.
    ///
    /// Blocks the calling thread; GPUI UI callers (such as Models settings)
    /// must use the non-blocking `Workbench::unset_host_credential` `Task` API instead.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn unset_credential(&self, reference: &str) -> Result<(), HostConfigError> {
        self.client().unset_credential(reference)?;
        self.broadcast_local_model_catalog_refresh();
        Ok(())
    }

    /// List declared configurable LLM providers on the Host (`llm/listConfigurableProviders`).
    ///
    /// Blocks the calling thread; GPUI UI callers (such as Models settings)
    /// must use the non-blocking `Workbench::list_configurable_providers` `Task` API instead.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn list_configurable_providers(
        &self,
    ) -> Result<Vec<ConfigurableProvider>, HostConfigError> {
        self.client().list_configurable_providers()
    }

    /// Discover candidate models from a draft provider endpoint (`llm/discoverModels`).
    ///
    /// Blocks the calling thread; GPUI UI callers (such as Models settings)
    /// must use the non-blocking `Workbench::discover_host_models` `Task` API instead.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn discover_models(
        &self,
        settings_ns: &str,
        request: &ModelDiscoveryRequest,
    ) -> Result<Vec<DiscoveredModel>, HostConfigError> {
        self.client().discover_models(settings_ns, request)
    }

    fn effect_handler(&self) -> EffectHandler {
        let sessions = Rc::downgrade(&self.sessions);
        Rc::new(RefCell::new(move |intent| {
            let key = match &intent {
                SessionIntent::Send { session, .. } | SessionIntent::Queue { session, .. } => {
                    session
                }
                SessionIntent::Approval { call, .. } => &call.session,
                SessionIntent::GitDiff { origin, .. } => origin,
                SessionIntent::Cancel { session, .. } => session,
            };
            let Some(sessions) = sessions.upgrade() else {
                return EffectResult::Unavailable;
            };
            let mut sessions = sessions.borrow_mut();
            let Some(session) = sessions.get_mut(key) else {
                return EffectResult::Unavailable;
            };
            session.bridge.record(intent)
        }))
    }

    fn follow(
        &self,
        project_title: &str,
        key: SessionKey,
        previous_generation: u64,
        reconnect_attempt: u32,
        window: &mut Window,
        cx: &mut Context<Workbench>,
    ) {
        let mut transport = self.local.project_client().spawn_transport(&key.session_id);
        let events = transport.take_events().expect("new transport events");
        let mut wake = transport.take_wake().expect("new transport wake");
        let commands = transport.commands();
        let session = key.clone();
        let pump = cx.spawn_in(window, async move |this, cx| {
            loop {
                #[cfg(not(test))]
                let awake = wake.recv().await.is_some();
                #[cfg(test)]
                let awake = {
                    // The deterministic GPUI scheduler cannot receive cross-thread wakes.
                    cx.background_executor()
                        .timer(std::time::Duration::from_millis(5))
                        .await;
                    !matches!(
                        wake.try_recv(),
                        Err(tokio::sync::mpsc::error::TryRecvError::Disconnected)
                    )
                };
                // A stopped worker can close the channel without a terminal
                // event; drain once more so the UI can publish Offline.
                if this
                    .update_in(cx, |this, window, cx| {
                        this.drain_session(&session, window, cx);
                    })
                    .is_err()
                    || !awake
                {
                    break;
                }
            }
        });
        let replaced = {
            let mut sessions = self.sessions.borrow_mut();
            let bridge = follow_bridge_from_previous(
                sessions.get_mut(&key).map(|active| &mut active.bridge),
                key.clone(),
                project_title.to_owned(),
                previous_generation,
                commands,
                events,
            );
            sessions.insert(
                key,
                ActiveSession {
                    transport,
                    bridge,
                    connection: ConnectionState::Offline,
                    pump: Some(pump),
                    reconnect: None,
                    reconnect_attempt,
                },
            )
        };
        drop(replaced);
    }
}

/// Build a replacement bridge for a Session, carrying any undismissed user
/// questions from the prior bridge as `Offline` until the new connection
/// transitions them to `Stale`, and preserving retained job output buffers so
/// re-following after reconnect resumes from `next_offset`.
pub(super) fn follow_bridge_from_previous(
    previous: Option<&mut HostSessionBridge>,
    key: SessionKey,
    project_title: String,
    previous_generation: u64,
    commands: mpsc::Sender<TransportCommand>,
    events: mpsc::Receiver<TransportEvent>,
) -> HostSessionBridge {
    let mut bridge =
        HostSessionBridge::new(key, project_title, previous_generation, commands, events);
    if let Some(previous) = previous {
        bridge.carry_user_questions_from(previous);
        bridge.carry_job_outputs_from(previous);
    }
    bridge
}

impl Drop for ActiveHost {
    fn drop(&mut self) {
        // Cancel all UI pumps and signal every worker before joining any of them.
        let mut sessions = self.sessions.borrow_mut();
        for session in sessions.values_mut() {
            session.pump.take();
            session.transport.request_close();
        }
        sessions.clear();
        if let Err(error) = self.local.shutdown() {
            tracing::warn!(%error, "failed to stop the local Workbench Host");
        }
    }
}

pub(super) enum ProjectOpen {
    Idle(Option<SharedString>),
    Opening {
        // Auto-selection is owned by the initiating control. Navigation or
        // moving focus elsewhere leaves the new Session in the sidebar.
        focus: Option<FocusHandle>,
        following: Option<SessionKey>,
    },
}

impl Default for ProjectOpen {
    fn default() -> Self {
        Self::Idle(None)
    }
}

fn reconnect_delay(attempt: u32) -> Duration {
    RECONNECT_MIN_DELAY
        .saturating_mul(1 << attempt.min(5))
        .min(RECONNECT_MAX_DELAY)
}

fn session_key(project: &Project, session_id: impl Into<String>) -> SessionKey {
    SessionKey::new(
        WorktreeKey::new(ProjectKey::new("local", &project.project_id), &project.path),
        session_id,
    )
}

impl Workbench {
    #[cfg(test)]
    pub(crate) fn cold_start(
        config: LocalSessionConfig,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        Self::cold_start_shared(config, &LocalHostRegistry::default(), window, cx)
    }

    pub(crate) fn cold_start_shared(
        config: LocalSessionConfig,
        registry: &LocalHostRegistry,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let effects: EffectHandler = Rc::new(RefCell::new(|_| EffectResult::Unavailable));
        let mut this = Self::new(WorkbenchProjection::default(), &effects, 1.0, window, cx);
        this.host_access = Some(HostAccessState::Starting);
        this.status_notice = Some("Discovering or starting the local Host…".into());
        let view = cx.weak_entity();
        let window_id = window.window_handle().window_id();
        this.close_subscription = Some(cx.on_window_closed(move |cx, closed_id| {
            if closed_id == window_id {
                let _ = view.update(cx, |this, _| {
                    this.host.take();
                });
            }
        }));
        this.quit_subscription = Some(cx.on_app_quit(|this, _| {
            this.host.take();
            async {}
        }));
        // Reserve the current owner before crossing to the background executor;
        // closing this window cancels the reservation through the same slot lock.
        let start = LocalSession::prepare_shared(&config, registry);
        cx.spawn_in(window, async move |this, cx| {
            let prepared = match start {
                Ok(start) => {
                    cx.background_executor()
                        .spawn(async move {
                            LocalSession::start_prepared(&DshSupervisor::system(), &config, start)
                        })
                        .await
                }
                Err(error) => Err(error),
            };
            #[cfg(test)]
            COLD_START_RESULTS.with(|count| count.set(count.get() + 1));
            let _ = this.update_in(cx, |this, window, cx| {
                this.attach_local(prepared, window, cx);
            });
        })
        .detach();
        this
    }

    fn attach_local(
        &mut self,
        prepared: Result<LocalSession, LocalSessionError>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let local = match prepared {
            Ok(local) => local,
            Err(error) => {
                self.host_access = Some(HostAccessState::Offline(None));
                self.status_notice = Some(bounded_status(format!(
                    "Local Host startup failed: {error}"
                )));
                cx.notify();
                return;
            }
        };
        self.host_access = Some(HostAccessState::connected(local.ownership()));
        let key = session_key(local.project(), local.session_id());
        let host = ActiveHost {
            local,
            sessions: Rc::default(),
        };
        host.follow(&host.local.project().title, key.clone(), 0, 0, window, cx);
        self.effects = host.effect_handler();
        self.host = Some(host);
        self.status_notice = Some("Loading the first Session…".into());
        self.drain_session(&key, window, cx);
        cx.notify();
    }

    pub(super) fn project_form_state(&self) -> (bool, bool, Option<SharedString>) {
        match &self.project_open {
            ProjectOpen::Idle(notice) => {
                let notice = if self.projection.sessions.len() >= MAX_LOCAL_SESSIONS {
                    Some(format!("This window has reached its limit of {MAX_LOCAL_SESSIONS} open Sessions.").into())
                } else {
                    notice.clone()
                };
                (false, self.can_open_project(), notice)
            }
            ProjectOpen::Opening { .. } => (true, false, None),
        }
    }

    fn can_open_project(&self) -> bool {
        self.projection.sessions.len() < MAX_LOCAL_SESSIONS
            && self.host.as_ref().is_some_and(|host| {
                // Wait for cold start to resolve, but allow a new request even
                // if all previously followed Sessions have gone offline.
                !self.projection.sessions.is_empty() || host.sessions.borrow().is_empty()
            })
    }

    pub(super) fn open_project_from_navigation(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !matches!(self.project_open, ProjectOpen::Idle(_)) || !self.can_open_project() {
            return;
        }
        let navigation = self.navigation.read(cx);
        let value = navigation.project_path(cx);
        let focus = navigation.project_path_focus(cx);
        focus.focus(window, cx);
        let path = PathBuf::from(value.as_str());
        if !path.is_absolute() || value.contains(['\0', '\n', '\r']) {
            self.set_project_open(
                ProjectOpen::Idle(Some(
                    "Enter an absolute folder path on this Host (without ~).".into(),
                )),
                cx,
            );
            return;
        }
        let client = self
            .host
            .as_ref()
            .expect("ready local Host")
            .local
            .project_client();
        self.set_project_open(
            ProjectOpen::Opening {
                focus: Some(focus),
                following: None,
            },
            cx,
        );
        cx.spawn_in(window, async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { client.open_project(&path) })
                .await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.follow_project(result, window, cx);
            });
        })
        .detach();
    }

    fn set_project_open(&mut self, state: ProjectOpen, cx: &mut Context<Self>) {
        self.project_open = state;
        self.navigation.update(cx, |_, cx| cx.notify());
    }

    fn follow_project(
        &mut self,
        result: Result<(Project, String), LocalSessionError>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let (
            Some(host),
            ProjectOpen::Opening {
                following: None, ..
            },
        ) = (&self.host, &self.project_open)
        else {
            return;
        };
        let (project, id) = match result {
            Ok(project) => project,
            Err(error) => {
                self.project_open_failed(&error.to_string(), cx);
                return;
            }
        };
        let key = session_key(&project, id);
        let cached = self.projection.session(&key);
        if cached.is_some_and(|session| session.connection == ConnectionState::Online) {
            self.project_opened(key, window, cx);
            return;
        }
        let needs_follow = host
            .sessions
            .borrow()
            .get(&key)
            .is_none_or(|active| active.bridge.has_terminated());
        if needs_follow {
            // Explicit reopen retries a failed follow without reusing an
            // approval generation or discarding the cached Session's draft.
            let generation = cached.map_or(0, |session| session.generation);
            host.follow(&project.title, key.clone(), generation, 0, window, cx);
        }
        if let ProjectOpen::Opening { following, .. } = &mut self.project_open {
            *following = Some(key.clone());
        }
        self.drain_session(&key, window, cx);
    }

    fn project_opened(&mut self, key: SessionKey, window: &mut Window, cx: &mut Context<Self>) {
        let ProjectOpen::Opening { focus, .. } = &self.project_open else {
            return;
        };
        let select = focus.as_ref().is_some_and(|focus| focus.is_focused(window));
        self.navigation.update(cx, |navigation, cx| {
            navigation.clear_project_path(window, cx);
        });
        let notice = (!select).then(|| "Project opened. Select its Session in the sidebar.".into());
        self.set_project_open(ProjectOpen::Idle(notice), cx);
        if select {
            self.open_session(key, window, cx);
        }
    }

    fn project_open_failed(&mut self, reason: &str, cx: &mut Context<Self>) {
        self.set_project_open(
            ProjectOpen::Idle(Some(bounded_status(format!(
                "Could not open project: {reason}"
            )))),
            cx,
        );
    }

    pub(super) fn cancel_project_auto_selection(&mut self) {
        if let ProjectOpen::Opening { focus, .. } = &mut self.project_open {
            *focus = None;
        }
    }

    fn schedule_reconnect(
        &mut self,
        key: &SessionKey,
        attempt: u32,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(host) = &self.host else { return };
        let task_key = key.clone();
        let task = cx.spawn_in(window, async move |this, cx| {
            cx.background_executor()
                .timer(reconnect_delay(attempt))
                .await;
            let _ = this.update_in(cx, |this, window, cx| {
                let Some(host) = this.host.as_ref() else {
                    return;
                };
                let Some((project_title, generation)) = this
                    .projection
                    .session(&task_key)
                    .map(|session| (session.project_title.clone(), session.generation))
                else {
                    return;
                };
                if !host
                    .sessions
                    .borrow()
                    .get(&task_key)
                    .is_some_and(|active| active.bridge.has_terminated())
                {
                    return;
                }
                host.follow(
                    &project_title,
                    task_key.clone(),
                    generation,
                    attempt.saturating_add(1),
                    window,
                    cx,
                );
                this.drain_session(&task_key, window, cx);
            });
        });
        if let Some(active) = host.sessions.borrow_mut().get_mut(key) {
            active.reconnect = Some(task);
        }
    }

    fn note_host_connection(&mut self, connection: ConnectionState, cx: &mut Context<Self>) {
        let next = self
            .host_access
            .map(|access| access.with_connection(connection));
        if self.host_access != next {
            self.host_access = next;
            cx.notify();
        }
    }
}

struct PolledSessionBridge {
    projection: Option<SessionProjection>,
    host_connection: Option<ConnectionState>,
    reconnected_online: bool,
    diff: Option<GitDiffResult>,
    receipt: Option<PromptReceipt>,
    cancel_failed: bool,
    reconnect_attempt: Option<u32>,
}

impl Workbench {
    fn poll_session_bridge(
        &self,
        key: &SessionKey,
        allow_reconnect: bool,
        bridge: &mut HostSessionBridge,
        active_connection: &mut ConnectionState,
        reconnect_scheduled: bool,
        reconnect_attempt: &mut u32,
    ) -> PolledSessionBridge {
        // Compare against the last published Session projection rather than socket-level
        // `active_connection`, because `Connected` can arrive one tick before `Snapshot`.
        let was_online = self
            .projection
            .session(key)
            .is_some_and(|session| session.connection == ConnectionState::Online);
        let projection = bridge.poll();
        let host_connection = projection.as_ref().map(|session| session.connection);
        if let Some(connection) = host_connection {
            *active_connection = connection;
        }
        // Only a cached Session can recover in place; first-connect failures
        // keep the explicit startup and project-opening error paths.
        let next_reconnect_attempt =
            (allow_reconnect && bridge.has_terminated() && !reconnect_scheduled).then(|| {
                bridge.note_reconnect();
                *reconnect_attempt
            });
        let projection = projection.filter(|_| bridge.has_snapshot());
        // A socket without a fresh snapshot has not recovered the Session.
        let now_online = projection
            .as_ref()
            .is_some_and(|session| session.connection == ConnectionState::Online);
        if now_online {
            *reconnect_attempt = 0;
        }
        PolledSessionBridge {
            projection,
            host_connection,
            reconnected_online: !was_online && now_online,
            diff: bridge.take_git_diff_result(),
            receipt: bridge.take_prompt_receipt(),
            cancel_failed: bridge.take_cancel_failed(),
            reconnect_attempt: next_reconnect_attempt,
        }
    }

    fn apply_polled_bridge(
        &mut self,
        key: &SessionKey,
        following_project: bool,
        polled: PolledSessionBridge,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if polled.cancel_failed {
            self.stopping.remove(key);
        }
        // Apply an already-fetched patch before reporting a close in the same batch.
        if let Some(diff) = polled.diff {
            self.apply_git_diff_result(diff, cx);
        }
        if let Some(receipt) = polled.receipt
            && let Some(composer) = &self.composer
        {
            composer.update(cx, |composer, cx| {
                composer.settle_prompt(receipt, window, cx);
            });
        }
        if let Some(session) = polled.projection {
            let mut projection = self.projection.clone();
            if let Some(previous) = projection
                .sessions
                .iter_mut()
                .find(|previous| previous.key == session.key)
            {
                *previous = session;
            } else {
                projection.sessions.push(session);
            }
            self.status_notice = None;
            self.replace_projection(projection, Some(key), window, cx);
            if polled.reconnected_online {
                self.resume_expanded_job_follow_if_needed(key, cx);
            }
            if following_project {
                self.project_opened(key.clone(), window, cx);
            }
        }
        if self
            .current_projection()
            .is_some_and(|session| &session.key == key)
        {
            self.show_current_host_notices(cx);
        }
        if let Some(attempt) = polled.reconnect_attempt {
            self.schedule_reconnect(key, attempt, window, cx);
        }
    }

    #[cfg(test)]
    pub(super) fn drain_bridge_for_test(
        &mut self,
        key: &SessionKey,
        active_connection: &mut ConnectionState,
        bridge: &mut HostSessionBridge,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mut reconnect_attempt = 0;
        let polled = self.poll_session_bridge(
            key,
            false,
            bridge,
            active_connection,
            false,
            &mut reconnect_attempt,
        );
        self.apply_polled_bridge(key, false, polled, window, cx);
    }

    pub(super) fn drain_session(
        &mut self,
        key: &SessionKey,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let following_project = matches!(&self.project_open, ProjectOpen::Opening { following: Some(session), .. } if key == session);
        let initial = self.projection.session(key).is_none();
        let Some(host) = &self.host else { return };
        let polled = {
            let mut sessions = host.sessions.borrow_mut();
            let Some(active) = sessions.get_mut(key) else {
                return;
            };
            let polled = self.poll_session_bridge(
                key,
                !initial && !following_project,
                &mut active.bridge,
                &mut active.connection,
                active.reconnect.is_some(),
                &mut active.reconnect_attempt,
            );
            if (initial || following_project) && active.bridge.has_terminated() {
                let reason = active.bridge.take_notices().join("\n");
                sessions.remove(key);
                drop(sessions);
                self.note_host_connection(host.connection(), cx);
                let reason = if reason.is_empty() {
                    "The Session connection closed before its first snapshot."
                } else {
                    &reason
                };
                if following_project {
                    self.project_open_failed(reason, cx);
                } else {
                    self.status_notice = Some(bounded_status(format!(
                        "Local Host Session failed: {reason}"
                    )));
                    self.navigation.update(cx, |_, cx| cx.notify());
                    cx.notify();
                }
                return;
            }
            polled
        };
        if polled.host_connection.is_some() {
            self.note_host_connection(host.connection(), cx);
        }
        self.apply_polled_bridge(key, following_project, polled, window, cx);
    }

    pub(super) fn show_current_host_notices(&self, cx: &mut Context<Self>) {
        let (Some(key), Some(composer), Some(host)) =
            (self.source_session(), &self.composer, &self.host)
        else {
            return;
        };
        let notices = host
            .sessions
            .borrow_mut()
            .get_mut(key)
            .map(|active| active.bridge.take_notices());
        if let Some(notices) = notices.filter(|notices| !notices.is_empty()) {
            composer.update(cx, |composer, cx| composer.show_notices(&notices, cx));
        }
    }

    /// Broadcast `TransportCommand::RefreshModelCatalog` to every active
    /// Session bridge attached to the current Host without reconnecting.
    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn broadcast_model_catalog_refresh(&self) -> usize {
        self.host
            .as_ref()
            .map_or(0, ActiveHost::broadcast_model_catalog_refresh)
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    fn host_config_client(
        &self,
        operation: &'static str,
    ) -> Result<LocalProjectClient, HostConfigError> {
        if let Some(host) = self.host.as_ref() {
            return Ok(host.client());
        }
        let reason = match self.host_access {
            Some(HostAccessState::Starting) => "local Host is still starting",
            Some(HostAccessState::Offline(_)) | None => "local Host is offline",
            Some(HostAccessState::Connected(_)) => "local Host handle is unavailable",
        };
        Err(HostConfigError::Offline {
            operation,
            reason: reason.to_owned(),
        })
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    fn run_host_config<T, F>(
        &self,
        operation: &'static str,
        refresh_on_success: bool,
        call: F,
        cx: &mut Context<Self>,
    ) -> Task<Result<T, HostConfigError>>
    where
        T: Send + 'static,
        F: FnOnce(LocalProjectClient) -> Result<T, HostConfigError> + Send + 'static,
    {
        let client = match self.host_config_client(operation) {
            Ok(client) => client,
            Err(error) => return Task::ready(Err(error)),
        };
        cx.spawn(async move |this, cx| {
            let result = cx
                .background_executor()
                .spawn(async move { call(client) })
                .await;
            if refresh_on_success && result.is_ok() {
                let _ = this.update(cx, |this, cx| {
                    // `LocalProjectClient` already signalled the Host-scoped watch
                    // channel for sibling windows; notify local bridges directly and
                    // surface any queue-full notice immediately.
                    if let Some(host) = this.host.as_ref() {
                        host.broadcast_local_model_catalog_refresh();
                    }
                    this.show_current_host_notices(cx);
                });
            }
            result
        })
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn describe_host_settings(
        &self,
        cx: &mut Context<Self>,
    ) -> Task<Result<SettingsDescription, HostConfigError>> {
        self.run_host_config(
            "settings/describe",
            false,
            |client| client.describe_settings(),
            cx,
        )
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn update_host_settings(
        &self,
        ns: String,
        patch: Value,
        expected_revision: Option<u64>,
        cx: &mut Context<Self>,
    ) -> Task<Result<SettingsNamespaceView, HostConfigError>> {
        self.run_host_config(
            "settings/update",
            true,
            move |client| client.update_settings(&ns, patch, expected_revision),
            cx,
        )
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn mutate_host_settings(
        &self,
        ns: String,
        ops: Vec<SettingsPathOp>,
        expected_revision: Option<u64>,
        cx: &mut Context<Self>,
    ) -> Task<Result<SettingsNamespaceView, HostConfigError>> {
        self.run_host_config(
            "settings/mutate",
            true,
            move |client| client.mutate_settings(&ns, &ops, expected_revision),
            cx,
        )
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn describe_host_credentials(
        &self,
        refs: Vec<String>,
        cx: &mut Context<Self>,
    ) -> Task<Result<HashMap<String, CredentialInfo>, HostConfigError>> {
        self.run_host_config(
            "credentials/describe",
            false,
            move |client| {
                let borrowed: Vec<&str> = refs.iter().map(String::as_str).collect();
                client.describe_credentials(&borrowed)
            },
            cx,
        )
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn set_host_credential(
        &self,
        reference: String,
        value: String,
        cx: &mut Context<Self>,
    ) -> Task<Result<(), HostConfigError>> {
        self.run_host_config(
            "credentials/set",
            true,
            move |client| client.set_credential(&reference, &value),
            cx,
        )
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn unset_host_credential(
        &self,
        reference: String,
        cx: &mut Context<Self>,
    ) -> Task<Result<(), HostConfigError>> {
        self.run_host_config(
            "credentials/unset",
            true,
            move |client| client.unset_credential(&reference),
            cx,
        )
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn list_configurable_providers(
        &self,
        cx: &mut Context<Self>,
    ) -> Task<Result<Vec<ConfigurableProvider>, HostConfigError>> {
        self.run_host_config(
            "llm/listConfigurableProviders",
            false,
            |client| client.list_configurable_providers(),
            cx,
        )
    }

    #[allow(dead_code)] // Host config bridge surface consumed by Workbench settings UI.
    pub(super) fn discover_host_models(
        &self,
        settings_ns: String,
        request: ModelDiscoveryRequest,
        cx: &mut Context<Self>,
    ) -> Task<Result<Vec<DiscoveredModel>, HostConfigError>> {
        self.run_host_config(
            "llm/discoverModels",
            false,
            move |client| client.discover_models(&settings_ns, &request),
            cx,
        )
    }
}
