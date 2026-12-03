//! Reentrant local Host discovery and desktop single-instance forwarding.
//!
//! The Host lock remains the only ownership state machine: this module probes
//! it, attaches with published credentials, or lets `HostState` acquire it for
//! a desktop-private fallback. Authentication and a post-connect snapshot check
//! are both required before an existing Host is considered attached.

use std::{
    collections::{HashMap, hash_map::RandomState},
    fs::{self, File, OpenOptions, TryLockError},
    hash::{BuildHasher as _, Hasher as _},
    io::{self, BufRead as _, Read, Seek as _, Write as _},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard, Weak,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};

use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::{
    LocalHostOwnership, LocalProjectClient, LocalSession, LocalSessionConfig, LocalSessionError,
    LocalSessionStart, PrivateHost, SharedHost, lock_host_state, stop_failed_start,
};
use crate::{
    Error,
    client::{ClientError, DshClient, Project},
    headless::{CONNECTION_FILE_NAME, HOST_LOCK_FILE_NAME, HostMode, HostState},
    runtime::{DshSupervisor, RuntimePlatform, SystemPlatform},
};

const DISCOVERY_MIN_DELAY: Duration = Duration::from_millis(25);
const DISCOVERY_MAX_DELAY: Duration = Duration::from_millis(250);
const MAX_CONNECTION_BYTES: u64 = 64 * 1024;
const DESKTOP_LOCK_FILE_NAME: &str = "desktop.lock";
const DESKTOP_POLL_INTERVAL: Duration = Duration::from_millis(10);
const DESKTOP_IO_TIMEOUT: Duration = Duration::from_millis(100);
const DESKTOP_OPEN_TIMEOUT: Duration = Duration::from_secs(5);
const DESKTOP_JOIN_TIMEOUT: Duration = Duration::from_secs(1);
const DESKTOP_REQUEST_PREFIX: &str = "METIS_OPEN_WINDOW ";
const MAX_DESKTOP_REQUEST_BYTES: usize = 64 * 1024;

/// Sharing scopes are injected by the desktop entry point. The map retains no
/// strong Host owner, so the last window still controls private Host shutdown.
#[derive(Clone, Default)]
pub struct LocalHostRegistry {
    slots: Arc<Mutex<HashMap<PathBuf, Arc<HostSlot>>>>,
}

pub(super) struct HostSlot {
    operation: Mutex<()>,
    shared: Mutex<Weak<SharedHost>>,
}

impl HostSlot {
    pub(super) fn operation(&self) -> MutexGuard<'_, ()> {
        lock(&self.operation)
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl LocalHostRegistry {
    fn slot(&self, home: &Path) -> Arc<HostSlot> {
        lock(&self.slots)
            .entry(home.to_owned())
            .or_insert_with(|| {
                Arc::new(HostSlot {
                    operation: Mutex::new(()),
                    shared: Mutex::new(Weak::new()),
                })
            })
            .clone()
    }
}

pub(super) fn prepare(
    config: &LocalSessionConfig,
    registry: &LocalHostRegistry,
) -> Result<LocalSessionStart, LocalSessionError> {
    config
        .project_path
        .to_str()
        .ok_or(LocalSessionError::ProjectPathNotUtf8)?;
    let home = canonical_home(&config.runtime.home)?;
    let slot = registry.slot(&home);
    let operation = slot.operation();
    let reserved = lock(&slot.shared).upgrade();
    drop(operation);
    Ok(LocalSessionStart {
        home,
        slot,
        reserved,
        armed: true,
    })
}

pub(super) fn start_prepared(
    supervisor: &DshSupervisor,
    platform: &dyn RuntimePlatform,
    config: &LocalSessionConfig,
    mut start: LocalSessionStart,
) -> Result<LocalSession, LocalSessionError> {
    let project_path = config
        .project_path
        .to_str()
        .ok_or(LocalSessionError::ProjectPathNotUtf8)?;
    // Pending reservation, discovery, lease installation and last-owner
    // retirement all participate in this one per-slot lifecycle protocol.
    let _operation = start.slot.operation();
    start.armed = false;
    if let Some(shared) = start.reserved.take() {
        let (project, session_id) = shared.client.open_project(&config.project_path)?;
        return Ok(LocalSession::from_shared(
            shared,
            start.slot.clone(),
            project,
            session_id,
        ));
    }
    if let Some(shared) = lock(&start.slot.shared).upgrade() {
        let (project, session_id) = shared.client.open_project(&config.project_path)?;
        return Ok(LocalSession::from_shared(
            shared,
            start.slot.clone(),
            project,
            session_id,
        ));
    }

    let (shared, project, session_id) =
        discover(supervisor, platform, config, &start.home, project_path)?;
    *lock(&start.slot.shared) = Arc::downgrade(&shared);
    Ok(LocalSession::from_shared(
        shared,
        start.slot.clone(),
        project,
        session_id,
    ))
}

fn canonical_home(home: &Path) -> Result<PathBuf, LocalSessionError> {
    fs::create_dir_all(home).map_err(|error| LocalSessionError::Discovery {
        home: home.to_owned(),
        reason: format!("cannot create the Host home: {error}"),
    })?;
    fs::canonicalize(home).map_err(|error| LocalSessionError::Discovery {
        home: home.to_owned(),
        reason: format!("cannot canonicalize the Host home: {error}"),
    })
}

fn discover(
    supervisor: &DshSupervisor,
    platform: &dyn RuntimePlatform,
    config: &LocalSessionConfig,
    home: &Path,
    project_path: &str,
) -> Result<(Arc<SharedHost>, Project, String), LocalSessionError> {
    let timeout = config.runtime.startup_timeout;
    let started = platform.now();
    let deadline = started + timeout;
    let mut delay = DISCOVERY_MIN_DELAY;
    let mut last_reason = "connection metadata is not ready".to_owned();
    loop {
        if platform.now() >= deadline {
            return Err(LocalSessionError::DiscoveryTimeout {
                home: home.to_owned(),
                timeout,
                reason: last_reason,
            });
        }

        // Read credentials first, then probe ownership. Every authentication
        // attempt repeats both reads afterwards before accepting the Host.
        let connection = ConnectionSnapshot::read(home);
        let ownership = host_lock(home)?;
        match (ownership, connection) {
            (HostLock::Held, Ok(snapshot)) => match attach(config, home, project_path, &snapshot) {
                Ok(shared) => return Ok(shared),
                Err(AttachFailure::Retry(reason)) => last_reason = reason,
                Err(AttachFailure::Session(error)) => return Err(error),
            },
            (HostLock::Free, _) => match start_private(supervisor, config) {
                Ok(shared) => return Ok(shared),
                Err(PrivateFailure::Competed) => {
                    "another Host acquired the lock during private fallback"
                        .clone_into(&mut last_reason);
                    continue;
                }
                Err(PrivateFailure::Session(error)) => return Err(error),
            },
            (HostLock::Held, Err(reason)) => last_reason = reason,
        }

        let now = platform.now();
        if now >= deadline {
            continue;
        }
        platform.sleep(delay.min(deadline - now));
        delay = (delay * 2).min(DISCOVERY_MAX_DELAY);
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum HostLock {
    Free,
    Held,
}

fn host_lock(home: &Path) -> Result<HostLock, LocalSessionError> {
    let path = home
        .parent()
        .expect("the fixed Host home has a state root")
        .join(HOST_LOCK_FILE_NAME);
    let file = match OpenOptions::new().read(true).write(true).open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(HostLock::Free),
        Err(error) => {
            return Err(LocalSessionError::Discovery {
                home: home.to_owned(),
                reason: format!("cannot inspect the Host ownership lock: {error}"),
            });
        }
    };
    match file.try_lock() {
        Ok(()) => Ok(HostLock::Free),
        Err(TryLockError::WouldBlock) => Ok(HostLock::Held),
        Err(TryLockError::Error(error)) => Err(LocalSessionError::Discovery {
            home: home.to_owned(),
            reason: format!("cannot probe the Host ownership lock: {error}"),
        }),
    }
}

struct ConnectionSnapshot {
    published: Vec<u8>,
    auth_url: String,
    mode: HostMode,
}

impl ConnectionSnapshot {
    fn read(home: &Path) -> Result<Self, String> {
        let path = home.join(CONNECTION_FILE_NAME);
        let metadata = fs::symlink_metadata(&path)
            .map_err(|error| format!("cannot read connection metadata: {error}"))?;
        if !metadata.file_type().is_file() || metadata.file_type().is_symlink() {
            return Err("connection metadata is not a regular file".to_owned());
        }
        if metadata.len() > MAX_CONNECTION_BYTES {
            return Err("connection metadata exceeds the size limit".to_owned());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            if metadata.permissions().mode() & 0o077 != 0 {
                return Err("connection metadata is accessible by other users".to_owned());
            }
        }
        let published =
            fs::read(&path).map_err(|error| format!("cannot read connection metadata: {error}"))?;
        let value: Value = serde_json::from_slice(&published)
            .map_err(|_| "connection metadata is not complete JSON".to_owned())?;
        let object = value
            .as_object()
            .ok_or_else(|| "connection metadata is not an object".to_owned())?;
        let text = |key: &str| {
            object
                .get(key)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| format!("connection field `{key}` is missing"))
        };
        let mode = match text("mode")? {
            "service" => HostMode::Service,
            "private" => HostMode::Private,
            _ => return Err("connection lifecycle mode is unknown".to_owned()),
        };
        if text("version")? != env!("CARGO_PKG_VERSION") {
            return Err("connection version does not match this desktop".to_owned());
        }
        let number = |key: &str| {
            object
                .get(key)
                .and_then(Value::as_u64)
                .and_then(|value| u32::try_from(value).ok())
                .filter(|value| *value > 0)
                .ok_or_else(|| format!("connection field `{key}` is not a process identity"))
        };
        number("pid")?;
        number("instance")?;
        if object.get("startedAt").and_then(Value::as_u64).is_none() {
            return Err("connection field `startedAt` is missing".to_owned());
        }
        let control = text("controlAddress")?
            .parse::<SocketAddr>()
            .map_err(|_| "connection control address is invalid".to_owned())?;
        if !control.ip().is_loopback() || control.port() == 0 {
            return Err("connection control address is not loopback".to_owned());
        }
        validate_loopback_url(text("webUrl")?, false)?;
        let auth_url = text("authUrl")?;
        if auth_url.len() > 8 * 1024
            || auth_url
                .bytes()
                .any(|byte| matches!(byte, b'\t' | b'\r' | b'\n'))
        {
            return Err("connection authentication URL is invalid".to_owned());
        }
        validate_loopback_url(auth_url, true)?;
        Ok(Self {
            published,
            auth_url: auth_url.to_owned(),
            mode,
        })
    }

    fn is_current(&self, home: &Path) -> bool {
        Self::read(home).is_ok_and(|current| current.published == self.published)
            && host_lock(home).is_ok_and(|lock| lock == HostLock::Held)
    }
}

fn validate_loopback_url(value: &str, authentication: bool) -> Result<(), String> {
    let url = reqwest::Url::parse(value).map_err(|_| "connection URL is invalid".to_owned())?;
    let loopback = url.host_str().is_some_and(|host| {
        host == "127.0.0.1"
            || host == "::1"
            || host == "[::1]"
            || host.eq_ignore_ascii_case("localhost")
    });
    if url.scheme() != "http" || !loopback || !url.username().is_empty() || url.password().is_some()
    {
        return Err("connection URL is not a loopback HTTP endpoint".to_owned());
    }
    if authentication
        && (url.path() != "/connect"
            || !url
                .query_pairs()
                .any(|(name, value)| name == "token" && !value.is_empty()))
    {
        return Err("connection authentication URL has no launch token".to_owned());
    }
    Ok(())
}

enum AttachFailure {
    Retry(String),
    Session(LocalSessionError),
}

fn attach(
    config: &LocalSessionConfig,
    home: &Path,
    project_path: &str,
    snapshot: &ConnectionSnapshot,
) -> Result<(Arc<SharedHost>, Project, String), AttachFailure> {
    let executor = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| AttachFailure::Retry(format!("cannot create attach executor: {error}")))?;
    let client_config = config.client;
    let ConnectionSnapshot {
        auth_url,
        mode,
        published: _,
    } = &snapshot;
    let client = LocalProjectClient::new(auth_url.clone(), client_config);
    let opened = executor.block_on(async {
        let connected = DshClient::connect(auth_url, client_config)
            .await
            .map_err(|error| AttachFailure::Retry(format!("authentication failed: {error}")))?;
        if !snapshot.is_current(home) {
            let _ = connected.close().await;
            return Err(AttachFailure::Retry(
                "connection metadata or lock changed during authentication".to_owned(),
            ));
        }
        let opened = match LocalProjectClient::open_with_client(&connected, project_path).await {
            Ok(opened) => opened,
            Err(error) => {
                let _ = connected.close().await;
                return Err(classify_attach_session(error));
            }
        };
        if !snapshot.is_current(home) {
            let _ = connected.close().await;
            return Err(AttachFailure::Retry(
                "connection metadata or lock changed while preparing the Session".to_owned(),
            ));
        }
        let _ = connected.close().await;
        Ok(opened)
    })?;
    let (project, session_id) = opened;
    let shared = Arc::new(SharedHost {
        client,
        ownership: LocalHostOwnership::Attached(*mode),
        private: None,
    });
    Ok((shared, project, session_id))
}

fn classify_attach_session(error: LocalSessionError) -> AttachFailure {
    match &error {
        LocalSessionError::Client { source, .. }
            if matches!(
                **source,
                ClientError::Remote { .. } | ClientError::HttpStatus { .. }
            ) =>
        {
            AttachFailure::Session(error)
        }
        _ => AttachFailure::Retry(error.to_string()),
    }
}

enum PrivateFailure {
    Competed,
    Session(LocalSessionError),
}

fn start_private(
    supervisor: &DshSupervisor,
    config: &LocalSessionConfig,
) -> Result<(Arc<SharedHost>, Project, String), PrivateFailure> {
    let state = match HostState::acquire(&config.runtime.home) {
        Ok(state) => state,
        Err(Error::RuntimeAlreadyRunning { .. }) => return Err(PrivateFailure::Competed),
        Err(error) => {
            return Err(PrivateFailure::Session(LocalSessionError::Runtime(
                Box::new(error),
            )));
        }
    };
    let host_state = Arc::new(Mutex::new(state));
    let mut runtime_config = config.runtime.clone();
    lock_host_state(&host_state)
        .home()
        .clone_into(&mut runtime_config.home);
    let mut runtime = match supervisor.start_detailed(&runtime_config) {
        Ok(runtime) => runtime,
        Err(failure) => {
            let cleanup_failed = failure.cleanup_failed();
            let error = failure.into_error();
            let mut state = lock_host_state(&host_state);
            if cleanup_failed {
                state.retain_failed_cleanup();
            } else {
                let _ = state.retire_and_release();
            }
            return Err(PrivateFailure::Session(LocalSessionError::Runtime(
                Box::new(error),
            )));
        }
    };
    if let Err(error) =
        lock_host_state(&host_state).publish(&runtime, HostMode::Private, config.started_at)
    {
        stop_failed_start(&mut runtime, &host_state);
        return Err(PrivateFailure::Session(LocalSessionError::Runtime(
            Box::new(error),
        )));
    }
    let client = LocalProjectClient::new(runtime.auth_url().to_owned(), config.client);
    let (project, session_id) = match client.open_project(&config.project_path) {
        Ok(opened) => opened,
        Err(error) => {
            stop_failed_start(&mut runtime, &host_state);
            return Err(PrivateFailure::Session(error));
        }
    };
    runtime.subscribe_cleanup({
        let state = Arc::clone(&host_state);
        move || {
            let mut state = lock_host_state(&state);
            if state.should_monitor()
                && let Err(error) = state.retire_and_release()
            {
                tracing::warn!(%error, "failed to retire a cleaned private Host");
            }
        }
    });
    let shared = Arc::new(SharedHost {
        client,
        ownership: LocalHostOwnership::DesktopPrivate,
        private: Some(PrivateHost {
            runtime,
            host_state,
        }),
    });
    Ok((shared, project, session_id))
}

/// Result of desktop single-instance negotiation for one canonical state root.
pub enum DesktopInstance {
    Owner(DesktopInstanceOwner),
    Forwarded,
}

/// A forwarded window remains pending until the UI opener explicitly finishes.
/// Dropping an unfinished request reports cancellation to the caller.
pub struct DesktopWindowRequest {
    project_path: PathBuf,
    completion: Option<std::sync::mpsc::Sender<Result<(), String>>>,
}

impl DesktopWindowRequest {
    #[must_use]
    pub fn project_path(&self) -> &Path {
        &self.project_path
    }

    pub fn complete(mut self, outcome: Result<(), String>) {
        self.finish(outcome);
    }

    fn finish(&mut self, outcome: Result<(), String>) {
        if let Some(completion) = self.completion.take() {
            let _ = completion.send(outcome);
        }
    }
}

impl Drop for DesktopWindowRequest {
    fn drop(&mut self) {
        self.finish(Err("the desktop window opener was cancelled".to_owned()));
    }
}

/// Errors are limited to paths and protocol state; forwarding tokens are never
/// included in diagnostics.
#[derive(Debug, thiserror::Error)]
pub enum DesktopInstanceError {
    #[error("failed to determine the project directory for desktop forwarding: {source}")]
    ProjectDirectory {
        #[source]
        source: io::Error,
    },
    #[error("the project path for desktop forwarding is not valid UTF-8")]
    ProjectPathNotUtf8,
    #[error("the project path for desktop forwarding is invalid: {reason}")]
    InvalidProjectPath { reason: String },
    #[error("failed to prepare desktop instance state at `{}`: {source}", .path.display())]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error(
        "another Metis desktop owns `{}` but window forwarding did not become available within {timeout:?}: {reason}",
        .root.display()
    )]
    ForwardingTimeout {
        root: PathBuf,
        timeout: Duration,
        reason: String,
    },
    #[error("the existing Metis desktop at `{}` could not open a window: {reason}", .root.display())]
    WindowOpen { root: PathBuf, reason: String },
}

impl DesktopInstance {
    pub fn acquire(state_root: &Path, timeout: Duration) -> Result<Self, DesktopInstanceError> {
        let project_path = std::env::current_dir()
            .map_err(|source| DesktopInstanceError::ProjectDirectory { source })?;
        Self::acquire_project(state_root, &project_path, timeout)
    }

    pub fn acquire_project(
        state_root: &Path,
        project_path: &Path,
        timeout: Duration,
    ) -> Result<Self, DesktopInstanceError> {
        Self::acquire_with(
            state_root,
            project_path,
            Arc::new(SystemPlatform),
            timeout,
            &forwarding_token(),
        )
    }

    fn acquire_with(
        state_root: &Path,
        project_path: &Path,
        platform: Arc<dyn RuntimePlatform>,
        timeout: Duration,
        token: &str,
    ) -> Result<Self, DesktopInstanceError> {
        fs::create_dir_all(state_root).map_err(|source| DesktopInstanceError::Io {
            path: state_root.to_owned(),
            source,
        })?;
        let root = fs::canonicalize(state_root).map_err(|source| DesktopInstanceError::Io {
            path: state_root.to_owned(),
            source,
        })?;
        validate_project_path(project_path)?;
        let path = root.join(DESKTOP_LOCK_FILE_NAME);
        let deadline = platform.now() + timeout;
        let mut last_reason: String;
        loop {
            let lock = open_desktop_lock(&path)?;
            match lock.try_lock() {
                Ok(()) => {
                    return DesktopInstanceOwner::start(lock, path, platform, token)
                        .map(Self::Owner);
                }
                Err(TryLockError::WouldBlock) => {
                    drop(lock);
                    match ForwardingMetadata::read(&path)
                        .map_err(ForwardFailure::from)
                        .and_then(|metadata| {
                            metadata.forward(timeout.min(DESKTOP_OPEN_TIMEOUT), project_path)
                        }) {
                        Ok(()) => return Ok(Self::Forwarded),
                        Err(ForwardFailure::Retry(reason)) => last_reason = reason,
                        Err(ForwardFailure::WindowOpen(reason)) => {
                            return Err(DesktopInstanceError::WindowOpen { root, reason });
                        }
                    }
                }
                Err(TryLockError::Error(source)) => {
                    return Err(DesktopInstanceError::Io {
                        path: path.clone(),
                        source,
                    });
                }
            }
            let now = platform.now();
            if now >= deadline {
                return Err(DesktopInstanceError::ForwardingTimeout {
                    root,
                    timeout,
                    reason: last_reason,
                });
            }
            platform.sleep(DISCOVERY_MIN_DELAY.min(deadline - now));
        }
    }
}

/// Shared close decision between GPUI and the forwarding listener. Once set,
/// no later opener may report a newly created window as a successful forward.
#[derive(Clone)]
pub struct DesktopClosing {
    closed: Arc<AtomicBool>,
}

impl DesktopClosing {
    pub fn close(&self) {
        self.closed.store(true, Ordering::Release);
    }

    #[must_use]
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }
}

/// The owner lives in the UI forwarding task. Its listener thread is stopped and
/// joined with a bound before the OS lock is released.
pub struct DesktopInstanceOwner {
    path: PathBuf,
    lock: File,
    stop: Arc<AtomicBool>,
    join: Option<thread::JoinHandle<()>>,
    requests: mpsc::Receiver<DesktopWindowRequest>,
    address: SocketAddr,
    platform: Arc<dyn RuntimePlatform>,
}

impl DesktopInstanceOwner {
    fn start(
        mut lock: File,
        path: PathBuf,
        platform: Arc<dyn RuntimePlatform>,
        token: &str,
    ) -> Result<Self, DesktopInstanceError> {
        let listener = platform
            .bind_control()
            .and_then(|listener| {
                listener.set_nonblocking(true)?;
                Ok(listener)
            })
            .map_err(|source| DesktopInstanceError::Io {
                path: path.clone(),
                source,
            })?;
        let address = listener
            .local_addr()
            .map_err(|source| DesktopInstanceError::Io {
                path: path.clone(),
                source,
            })?;
        publish_forwarding_metadata(&mut lock, address, token).map_err(|source| {
            DesktopInstanceError::Io {
                path: path.clone(),
                source,
            }
        })?;
        let (sender, receiver) = mpsc::channel(16);
        let stop = Arc::new(AtomicBool::new(false));
        let join = spawn_forwarding_listener(
            listener,
            Arc::clone(&platform),
            Arc::clone(&stop),
            token.to_owned(),
            sender,
        )
        .map_err(|source| DesktopInstanceError::Io {
            path: path.clone(),
            source,
        })?;
        Ok(Self {
            path,
            lock,
            stop,
            join: Some(join),
            requests: receiver,
            address,
            platform,
        })
    }

    #[must_use]
    pub fn closing(&self) -> DesktopClosing {
        DesktopClosing {
            closed: Arc::clone(&self.stop),
        }
    }

    pub async fn next_window(&mut self) -> Option<DesktopWindowRequest> {
        self.requests.recv().await
    }

    #[cfg(test)]
    fn next_window_blocking(&mut self) -> Option<DesktopWindowRequest> {
        self.requests.blocking_recv()
    }
}

impl Drop for DesktopInstanceOwner {
    fn drop(&mut self) {
        self.requests.close();
        while let Ok(request) = self.requests.try_recv() {
            drop(request);
        }
        self.closing().close();
        let _ = TcpStream::connect_timeout(&self.address, DESKTOP_IO_TIMEOUT);
        if let Some(join) = self.join.take() {
            let deadline = self.platform.now() + DESKTOP_JOIN_TIMEOUT;
            while !join.is_finished() && self.platform.now() < deadline {
                self.platform.sleep(DESKTOP_POLL_INTERVAL);
            }
            if join.is_finished() {
                let _ = join.join();
            }
        }
        if let Err(error) = self.lock.set_len(0) {
            tracing::warn!(%error, path = %self.path.display(), "failed to retire desktop forwarding metadata");
        }
    }
}

fn publish_forwarding_metadata(
    lock: &mut File,
    address: SocketAddr,
    token: &str,
) -> io::Result<()> {
    let metadata = serde_json::to_vec(&json!({
        "version": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id(),
        "address": address.to_string(),
        "token": token,
    }))
    .map_err(io::Error::other)?;
    lock.set_len(0)
        .and_then(|()| lock.seek(io::SeekFrom::Start(0)).map(|_| ()))
        .and_then(|()| lock.write_all(&metadata))
        .and_then(|()| lock.write_all(b"\n"))
        .and_then(|()| lock.sync_all())
}

fn spawn_forwarding_listener(
    listener: std::net::TcpListener,
    platform: Arc<dyn RuntimePlatform>,
    stop: Arc<AtomicBool>,
    token: String,
    sender: mpsc::Sender<DesktopWindowRequest>,
) -> io::Result<thread::JoinHandle<()>> {
    thread::Builder::new()
        .name("metis-desktop-forwarding".into())
        .spawn(move || {
            while !stop.load(Ordering::Acquire) {
                match platform.accept_control(&listener) {
                    Ok((stream, _)) => {
                        let _ = forward_one(stream, &token, &sender);
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                        platform.sleep(DESKTOP_POLL_INTERVAL);
                    }
                    Err(_) => platform.sleep(DESKTOP_POLL_INTERVAL),
                }
            }
        })
}

fn forward_one(
    mut stream: TcpStream,
    token: &str,
    sender: &mpsc::Sender<DesktopWindowRequest>,
) -> io::Result<()> {
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(DESKTOP_IO_TIMEOUT))?;
    stream.set_write_timeout(Some(DESKTOP_IO_TIMEOUT))?;
    let mut request = Vec::new();
    io::BufReader::new(Read::by_ref(&mut stream).take(MAX_DESKTOP_REQUEST_BYTES as u64))
        .read_until(b'\n', &mut request)?;
    if !request.ends_with(b"\n") {
        return stream.write_all(b"ERR\n");
    }
    request.pop();
    if request.ends_with(b"\r") {
        request.pop();
    }
    let Some(payload) = request
        .as_slice()
        .strip_prefix(DESKTOP_REQUEST_PREFIX.as_bytes())
    else {
        return Ok(());
    };
    let token_end = payload
        .iter()
        .position(|byte| *byte == b' ')
        .unwrap_or(payload.len());
    // Authenticate before touching the path so malformed payloads cannot probe it.
    if payload.get(..token_end) != Some(token.as_bytes()) {
        return Ok(());
    }
    let Some(encoded_path) = payload.get(token_end + 1..) else {
        return stream.write_all(b"ERR\n");
    };
    let project_path = serde_json::from_slice::<String>(encoded_path)
        .ok()
        .map(PathBuf::from)
        .filter(|path| validate_project_path(path).is_ok());
    let Some(project_path) = project_path else {
        return stream.write_all(b"ERR\n");
    };
    let (completion, outcome) = std::sync::mpsc::channel();
    let request = DesktopWindowRequest {
        project_path,
        completion: Some(completion),
    };
    if sender.try_send(request).is_err() {
        return stream.write_all(b"BUSY\n");
    }
    let opened = outcome
        .recv_timeout(DESKTOP_OPEN_TIMEOUT)
        .is_ok_and(|result| result.is_ok());
    if opened {
        stream.write_all(b"OK\n")
    } else {
        stream.write_all(b"ERR\n")
    }
}

fn validate_project_path(path: &Path) -> Result<(), DesktopInstanceError> {
    path.to_str()
        .ok_or(DesktopInstanceError::ProjectPathNotUtf8)?;
    if !path.is_absolute() {
        return Err(DesktopInstanceError::InvalidProjectPath {
            reason: "the path is not absolute".to_owned(),
        });
    }
    let metadata =
        fs::metadata(path).map_err(|error| DesktopInstanceError::InvalidProjectPath {
            reason: format!("cannot access the directory: {error}"),
        })?;
    if !metadata.is_dir() {
        return Err(DesktopInstanceError::InvalidProjectPath {
            reason: "the path is not a directory".to_owned(),
        });
    }
    Ok(())
}

fn open_desktop_lock(path: &Path) -> Result<File, DesktopInstanceError> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    options
        .open(path)
        .map_err(|source| DesktopInstanceError::Io {
            path: path.to_owned(),
            source,
        })
}

struct ForwardingMetadata {
    address: SocketAddr,
    token: String,
}

enum ForwardFailure {
    Retry(String),
    WindowOpen(String),
}

impl From<String> for ForwardFailure {
    fn from(reason: String) -> Self {
        Self::Retry(reason)
    }
}

impl ForwardingMetadata {
    fn read(path: &Path) -> Result<Self, String> {
        let metadata = fs::symlink_metadata(path)
            .map_err(|error| format!("cannot inspect desktop forwarding metadata: {error}"))?;
        if !metadata.file_type().is_file() || metadata.file_type().is_symlink() {
            return Err("desktop forwarding metadata is not a regular file".to_owned());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            if metadata.permissions().mode() & 0o077 != 0 {
                return Err("desktop forwarding metadata is accessible by other users".to_owned());
            }
        }
        let bytes = fs::read(path)
            .map_err(|error| format!("cannot read desktop forwarding metadata: {error}"))?;
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|_| "desktop forwarding metadata is incomplete".to_owned())?;
        if value.get("version").and_then(Value::as_str) != Some(env!("CARGO_PKG_VERSION"))
            || !value
                .get("pid")
                .and_then(Value::as_u64)
                .is_some_and(|pid| pid > 0 && u32::try_from(pid).is_ok())
        {
            return Err("desktop forwarding identity is incompatible".to_owned());
        }
        let address = value
            .get("address")
            .and_then(Value::as_str)
            .and_then(|address| address.parse::<SocketAddr>().ok())
            .filter(|address| address.ip().is_loopback() && address.port() != 0)
            .ok_or_else(|| "desktop forwarding address is invalid".to_owned())?;
        let token = value
            .get("token")
            .and_then(Value::as_str)
            .filter(|token| token.len() == 32 && token.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .ok_or_else(|| "desktop forwarding token is invalid".to_owned())?;
        Ok(Self {
            address,
            token: token.to_owned(),
        })
    }

    fn forward(&self, timeout: Duration, project_path: &Path) -> Result<(), ForwardFailure> {
        let project_path = serde_json::to_string(
            project_path
                .to_str()
                .expect("the project path was validated as UTF-8"),
        )
        .expect("serializing a UTF-8 string cannot fail");
        let request = format!("{DESKTOP_REQUEST_PREFIX}{} {project_path}\n", self.token);
        if request.len() > MAX_DESKTOP_REQUEST_BYTES {
            return Err(ForwardFailure::WindowOpen(
                "the project path exceeds the desktop forwarding limit".to_owned(),
            ));
        }
        let mut stream = TcpStream::connect_timeout(&self.address, timeout)
            .map_err(|error| format!("cannot connect to the existing desktop: {error}"))?;
        stream
            .set_read_timeout(Some(timeout + DESKTOP_IO_TIMEOUT))
            .and_then(|()| stream.set_write_timeout(Some(DESKTOP_IO_TIMEOUT)))
            .and_then(|()| stream.write_all(request.as_bytes()))
            .map_err(|error| format!("cannot request a desktop window: {error}"))?;
        let mut response = String::new();
        io::BufReader::new(stream.take(16))
            .read_line(&mut response)
            .map_err(|error| format!("existing desktop did not acknowledge the window: {error}"))?;
        match response.trim_end() {
            "OK" => Ok(()),
            "ERR" => Err(ForwardFailure::WindowOpen(
                "the request was invalid, or the UI opener failed, was cancelled, or timed out"
                    .to_owned(),
            )),
            "BUSY" => Err(ForwardFailure::Retry(
                "the existing desktop window queue is full".to_owned(),
            )),
            _ => Err(ForwardFailure::Retry(
                "existing desktop rejected the window request".to_owned(),
            )),
        }
    }
}

fn forwarding_token() -> String {
    // RandomState obtains fresh per-instance keys from the OS through std. Two
    // independent states provide the opaque 128-bit bearer used only on loopback.
    let first = RandomState::new().build_hasher().finish();
    let second = RandomState::new().build_hasher().finish();
    format!("{first:016x}{second:016x}")
}

#[cfg(test)]
mod tests {
    use std::{
        fs,
        path::PathBuf,
        sync::{
            Arc, Barrier,
            atomic::{AtomicU64, Ordering},
        },
        thread,
        time::Duration,
    };

    use super::*;

    static NEXT_DIRECTORY: AtomicU64 = AtomicU64::new(0);

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new(name: &str) -> Self {
            let sequence = NEXT_DIRECTORY.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "metis-host-discovery-{name}-{}-{sequence}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create discovery test directory");
            Self(path)
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn valid_connection() -> Vec<u8> {
        serde_json::to_vec(&json!({
            "webUrl": "http://127.0.0.1:1234/",
            "authUrl": "http://127.0.0.1:1234/connect?token=secret",
            "controlAddress": "127.0.0.1:12345",
            "version": env!("CARGO_PKG_VERSION"),
            "pid": 4242,
            "instance": 42,
            "mode": "service",
            "startedAt": 1234,
        }))
        .expect("connection fixture JSON")
    }

    fn write_private(path: &Path, contents: &[u8]) {
        fs::write(path, contents).expect("write private fixture");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            fs::set_permissions(path, fs::Permissions::from_mode(0o600))
                .expect("secure private fixture");
        }
    }

    #[test]
    fn connection_validation_and_snapshot_recheck_reject_stale_credentials() {
        let directory = TestDirectory::new("snapshot");
        let root = directory.0.join("state");
        let home = root.join("host");
        fs::create_dir_all(&home).expect("create Host home");
        let connection = home.join(CONNECTION_FILE_NAME);
        let valid = valid_connection();
        write_private(&connection, &valid);
        let lock =
            open_desktop_lock(&root.join(HOST_LOCK_FILE_NAME)).expect("create Host lock fixture");
        lock.try_lock().expect("hold Host lock");
        let snapshot = ConnectionSnapshot::read(&home).expect("valid connection");
        assert!(snapshot.is_current(&home));

        let changed = String::from_utf8(valid.clone())
            .expect("connection UTF-8")
            .replace("secret", "successor");
        write_private(&connection, changed.as_bytes());
        assert!(!snapshot.is_current(&home));
        write_private(&connection, &valid);
        assert!(snapshot.is_current(&home));
        drop(lock);
        assert!(!snapshot.is_current(&home));

        let incompatible = String::from_utf8(valid)
            .expect("connection UTF-8")
            .replace(env!("CARGO_PKG_VERSION"), "0.0.0");
        write_private(&connection, incompatible.as_bytes());
        let Err(error) = ConnectionSnapshot::read(&home) else {
            panic!("incompatible connection version was accepted");
        };
        assert!(error.contains("version"));
    }

    #[tokio::test]
    async fn desktop_forwarding_is_single_per_root_and_allows_distinct_roots() {
        let directory = TestDirectory::new("desktop-forwarding");
        let first_root = directory.0.join("first");
        let second_root = directory.0.join("second");
        let project_path = directory.0.join("forwarded project 路径");
        fs::create_dir_all(&project_path).expect("create forwarded project");
        let platform = Arc::new(SystemPlatform);
        let first = DesktopInstance::acquire_with(
            &first_root,
            &first_root,
            platform.clone(),
            Duration::from_secs(1),
            "00000000000000000000000000000001",
        )
        .expect("acquire first desktop");
        let DesktopInstance::Owner(mut owner) = first else {
            panic!("first desktop unexpectedly forwarded");
        };
        let forwarding = {
            let root = first_root.clone();
            let project_path = project_path.clone();
            let platform = platform.clone();
            thread::spawn(move || {
                DesktopInstance::acquire_with(
                    &root,
                    &project_path,
                    platform,
                    Duration::from_secs(1),
                    "00000000000000000000000000000002",
                )
            })
        };
        let request = tokio::time::timeout(Duration::from_secs(1), owner.next_window())
            .await
            .expect("forwarded window notification")
            .expect("window request");
        assert_eq!(request.project_path(), project_path.as_path());
        request.complete(Ok(()));
        let forwarded = forwarding.join().expect("join forwarded desktop");
        assert!(matches!(forwarded, Ok(DesktopInstance::Forwarded)));

        let other = DesktopInstance::acquire_with(
            &second_root,
            &second_root,
            platform.clone(),
            Duration::from_secs(1),
            "00000000000000000000000000000003",
        )
        .expect("different state root remains independent");
        assert!(matches!(other, DesktopInstance::Owner(_)));
        drop(owner);
        let restarted = DesktopInstance::acquire_with(
            &first_root,
            &first_root,
            platform,
            Duration::from_secs(1),
            "00000000000000000000000000000004",
        )
        .expect("released desktop lock is reusable");
        assert!(matches!(restarted, DesktopInstance::Owner(_)));
    }

    #[test]
    fn concurrent_desktop_starts_have_one_owner_and_one_forward() {
        let directory = TestDirectory::new("desktop-single-flight");
        let root = directory.0.join("state");
        let start = Arc::new(Barrier::new(3));
        let finish = Arc::new(Barrier::new(3));
        let launch = |token: &'static str| {
            let root = root.clone();
            let start = Arc::clone(&start);
            let finish = Arc::clone(&finish);
            thread::spawn(move || {
                start.wait();
                let mut outcome = DesktopInstance::acquire_with(
                    &root,
                    &root,
                    Arc::new(SystemPlatform),
                    Duration::from_secs(2),
                    token,
                )
                .expect("concurrent desktop negotiation");
                if let DesktopInstance::Owner(owner) = &mut outcome {
                    let request = owner
                        .next_window_blocking()
                        .expect("concurrent forwarded window request");
                    request.complete(Ok(()));
                }
                finish.wait();
                outcome
            })
        };
        let first = launch("00000000000000000000000000000005");
        let second = launch("00000000000000000000000000000006");
        start.wait();
        finish.wait();
        let first = first.join().expect("join first desktop");
        let second = second.join().expect("join second desktop");
        assert_eq!(
            usize::from(matches!(&first, DesktopInstance::Owner(_)))
                + usize::from(matches!(&second, DesktopInstance::Owner(_))),
            1
        );
        assert_eq!(
            usize::from(matches!(&first, DesktopInstance::Forwarded))
                + usize::from(matches!(&second, DesktopInstance::Forwarded)),
            1
        );
    }

    #[tokio::test]
    async fn desktop_forwarding_reports_opener_failure_to_the_caller() {
        let directory = TestDirectory::new("desktop-opener-failure");
        let root = directory.0.join("state");
        let first = DesktopInstance::acquire_with(
            &root,
            &root,
            Arc::new(SystemPlatform),
            Duration::from_secs(1),
            "00000000000000000000000000000008",
        )
        .expect("acquire desktop owner");
        let DesktopInstance::Owner(mut owner) = first else {
            panic!("first desktop unexpectedly forwarded");
        };
        let forwarding = thread::spawn(move || {
            DesktopInstance::acquire_with(
                &root,
                &root,
                Arc::new(SystemPlatform),
                Duration::from_secs(1),
                "00000000000000000000000000000009",
            )
        });
        let request = tokio::time::timeout(Duration::from_secs(1), owner.next_window())
            .await
            .expect("forward request")
            .expect("window request");
        request.complete(Err("injected opener failure".to_owned()));
        let outcome = forwarding.join().expect("join opener failure caller");
        assert!(matches!(
            outcome,
            Err(DesktopInstanceError::WindowOpen { .. })
        ));
    }

    #[tokio::test]
    async fn desktop_forwarding_last_window_close_cancels_without_hanging() {
        let directory = TestDirectory::new("desktop-close-race");
        let root = directory.0.join("state");
        let first = DesktopInstance::acquire_with(
            &root,
            &root,
            Arc::new(SystemPlatform),
            Duration::from_secs(1),
            "0000000000000000000000000000000a",
        )
        .expect("acquire desktop owner");
        let DesktopInstance::Owner(mut owner) = first else {
            panic!("first desktop unexpectedly forwarded");
        };
        let (outcome_sender, outcome_receiver) = std::sync::mpsc::channel();
        let forwarding = thread::spawn(move || {
            let outcome = DesktopInstance::acquire_with(
                &root,
                &root,
                Arc::new(SystemPlatform),
                Duration::from_secs(1),
                "0000000000000000000000000000000b",
            );
            let _ = outcome_sender.send(outcome);
        });
        let request = tokio::time::timeout(Duration::from_secs(1), owner.next_window())
            .await
            .expect("forward request before close")
            .expect("window request");
        // GPUI drops the in-flight opener before its owner when the last window
        // closes. Cancellation must reach the caller, never become a false OK.
        drop(request);
        drop(owner);
        let outcome = outcome_receiver
            .recv_timeout(Duration::from_secs(2))
            .expect("bounded close-race result");
        forwarding.join().expect("join close-race caller");
        assert!(matches!(
            outcome,
            Err(DesktopInstanceError::WindowOpen { .. })
        ));
    }

    #[test]
    fn desktop_forwarding_rejects_invalid_project_paths() {
        let directory = TestDirectory::new("desktop-invalid-project");
        let root = directory.0.join("state");
        let relative = DesktopInstance::acquire_project(
            &root,
            Path::new("relative-project"),
            Duration::from_millis(10),
        );
        assert!(matches!(
            relative,
            Err(DesktopInstanceError::InvalidProjectPath { .. })
        ));

        let missing = DesktopInstance::acquire_project(
            &root,
            &directory.0.join("missing"),
            Duration::from_millis(10),
        );
        assert!(matches!(
            missing,
            Err(DesktopInstanceError::InvalidProjectPath { .. })
        ));

        #[cfg(unix)]
        {
            use std::ffi::OsString;
            use std::os::unix::ffi::OsStringExt as _;

            let project_path = PathBuf::from(OsString::from_vec(vec![b'/', b'\xff']));
            let non_utf8 =
                DesktopInstance::acquire_project(&root, &project_path, Duration::from_millis(10));
            assert!(matches!(
                non_utf8,
                Err(DesktopInstanceError::ProjectPathNotUtf8)
            ));
        }
    }

    fn raw_desktop_request_is_rejected(frame: &[u8], token: &str) {
        use std::{
            io::{BufRead as _, Write as _},
            net::TcpListener,
        };

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind raw forwarding listener");
        let mut client = TcpStream::connect(listener.local_addr().expect("listener address"))
            .expect("connect raw forwarding client");
        client
            .set_read_timeout(Some(Duration::from_secs(1)))
            .expect("set raw response timeout");
        let (server, _) = listener.accept().expect("accept raw forwarding client");
        let (sender, mut requests) = mpsc::channel(1);
        let expected_token = token.to_owned();
        let receiver = thread::spawn(move || {
            forward_one(server, &expected_token, &sender).expect("process raw forwarding request");
        });
        client.write_all(frame).expect("write raw forwarding frame");
        client
            .shutdown(std::net::Shutdown::Write)
            .expect("finish raw forwarding frame");
        let mut response = String::new();
        io::BufReader::new(client)
            .read_line(&mut response)
            .expect("read raw forwarding response");
        receiver.join().expect("join raw forwarding receiver");

        assert_eq!(response, "ERR\n");
        assert!(!response.contains(token), "the forwarding token leaked");
        assert!(
            requests.try_recv().is_err(),
            "an invalid raw frame produced a window request"
        );
    }

    #[test]
    fn desktop_receiver_rejects_invalid_raw_project_frames() {
        let directory = TestDirectory::new("desktop-invalid-raw-project");
        let token = "0000000000000000000000000000000c";
        let frame = |path: &str| {
            format!(
                "{DESKTOP_REQUEST_PREFIX}{token} {}\n",
                serde_json::to_string(path).expect("encode raw project path")
            )
            .into_bytes()
        };
        raw_desktop_request_is_rejected(&frame("relative-project"), token);
        raw_desktop_request_is_rejected(
            &frame(
                directory
                    .0
                    .join("missing")
                    .to_str()
                    .expect("missing test path is UTF-8"),
            ),
            token,
        );

        let fixed_bytes = format!("{DESKTOP_REQUEST_PREFIX}{token} \n").len();
        for frame_bytes in [MAX_DESKTOP_REQUEST_BYTES, MAX_DESKTOP_REQUEST_BYTES + 1] {
            // The two JSON quotes and absolute-path slash complete the encoded path.
            let path = format!("/{}", "a".repeat(frame_bytes - fixed_bytes - 3));
            let frame = frame(&path);
            assert_eq!(frame.len(), frame_bytes);
            raw_desktop_request_is_rejected(&frame, token);
        }
    }

    #[test]
    fn live_desktop_lock_without_a_listener_has_a_bounded_error() {
        let directory = TestDirectory::new("desktop-live-lock");
        let root = directory.0.join("state");
        fs::create_dir_all(&root).expect("create desktop root");
        let lock =
            open_desktop_lock(&root.join(DESKTOP_LOCK_FILE_NAME)).expect("create desktop lock");
        lock.try_lock().expect("hold desktop lock");
        let outcome = DesktopInstance::acquire_with(
            &root,
            &root,
            Arc::new(SystemPlatform),
            Duration::from_millis(60),
            "00000000000000000000000000000007",
        );
        assert!(matches!(
            outcome,
            Err(DesktopInstanceError::ForwardingTimeout { .. })
        ));
    }
}
