//! Reentrant local Host discovery and desktop single-instance forwarding.
//!
//! The Host lock remains the only ownership state machine: this module probes
//! it, attaches with published credentials, or lets `HostState` acquire it for
//! a desktop-private fallback. Authentication and a post-connect snapshot check
//! are both required before an existing Host is considered attached.

use std::{
    collections::{HashMap, hash_map::RandomState},
    fmt,
    fs::{self, File, TryLockError},
    hash::{BuildHasher as _, Hasher as _},
    io::{self, BufRead as _, Read, Seek as _, Write as _},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard, RwLock, Weak,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};

use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::{
    HostRediscoveryOutcome, LocalHostOwnership, LocalProjectClient, LocalSession,
    LocalSessionConfig, LocalSessionError, LocalSessionStart, PrivateHost, RediscoveryContext,
    ReleaseVersion, SharedHost, lock_host_state, stop_failed_start, write_private,
};
use crate::{
    Error,
    client::{ClientError, DshClient, DshClientConfig, Project, TransportErrorDisposition},
    headless::{
        ConnectionReadError as PublishedConnectionError, HOST_LOCK_FILE_NAME, HostMode, HostState,
        MAX_CONNECTION_BYTES, open_existing_private_lock_file, open_existing_private_readonly_file,
        open_private_lock_file, read_connection_bytes, read_connection_document,
        secure_private_path,
    },
    runtime::{DshRuntimeConfig, DshSupervisor, RuntimePlatform, SystemPlatform},
};

const DISCOVERY_MIN_DELAY: Duration = Duration::from_millis(25);
const DISCOVERY_MAX_DELAY: Duration = Duration::from_millis(250);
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
    pub(super) fn new() -> Self {
        Self {
            operation: Mutex::new(()),
            shared: Mutex::new(Weak::new()),
        }
    }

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
            .or_insert_with(|| Arc::new(HostSlot::new()))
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
        return open_project_on_shared(
            supervisor,
            platform,
            config,
            &start.home,
            &start.slot,
            shared,
        );
    }
    if let Some(shared) = lock(&start.slot.shared).upgrade() {
        return open_project_on_shared(
            supervisor,
            platform,
            config,
            &start.home,
            &start.slot,
            shared,
        );
    }

    let (shared, project, session_id) = discover(
        supervisor,
        platform,
        config,
        &start.home,
        project_path,
        &start.slot,
    )?;
    *lock(&start.slot.shared) = Arc::downgrade(&shared);
    Ok(LocalSession::from_shared(
        shared,
        start.slot.clone(),
        project,
        session_id,
    ))
}

/// Reuse a live cached `SharedHost`, refreshing its endpoint in place if the
/// Host rotated credentials or died since the cached handle was installed.
fn open_project_on_shared(
    supervisor: &DshSupervisor,
    platform: &dyn RuntimePlatform,
    config: &LocalSessionConfig,
    home: &Path,
    slot: &Arc<HostSlot>,
    shared: Arc<SharedHost>,
) -> Result<LocalSession, LocalSessionError> {
    let (project, session_id) = match shared.client.open_project(&config.project_path) {
        Ok(opened) => opened,
        Err(error) if error.classify() == TransportErrorDisposition::RediscoverHost => {
            rediscover_shared_locked(
                supervisor,
                platform,
                &shared,
                home,
                &config.runtime,
                config.client,
                config.started_at,
            )?;
            shared.client.open_project(&config.project_path)?
        }
        Err(error) => return Err(error),
    };
    Ok(LocalSession::from_shared(
        shared,
        Arc::clone(slot),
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
    slot: &Arc<HostSlot>,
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
            (HostLock::Held, Ok(snapshot)) => {
                match attach(config, home, project_path, &snapshot, slot) {
                    Ok(shared) => return Ok(shared),
                    Err(AttachFailure::Retry(reason)) => last_reason = reason,
                    Err(AttachFailure::Session(error)) => return Err(error),
                }
            }
            (HostLock::Held, Err(ConnectionReadError::Incompatible { error, published })) => {
                // Do not attribute a stale incompatibility to a successor Host.
                if published_connection_is_current(home, &published) {
                    return Err(error);
                }
                "connection metadata or lock changed during compatibility check"
                    .clone_into(&mut last_reason);
            }
            (HostLock::Free, _) => match start_private(supervisor, config, home, slot) {
                Ok(shared) => return Ok(shared),
                Err(PrivateFailure::Competed) => {
                    "another Host acquired the lock during private fallback"
                        .clone_into(&mut last_reason);
                    continue;
                }
                Err(PrivateFailure::Session(error)) => return Err(error),
            },
            (HostLock::Held, Err(ConnectionReadError::Retry(reason))) => last_reason = reason,
        }

        let now = platform.now();
        if now >= deadline {
            continue;
        }
        platform.sleep(delay.min(deadline - now));
        delay = (delay * 2).min(DISCOVERY_MAX_DELAY);
    }
}

/// Single-flight Host rediscovery entry point for [`LocalProjectClient`].
/// Concurrent callers serialize on `context.slot.operation()` and coalesce
/// whenever an earlier caller already advanced the endpoint revision.
pub(super) fn rediscover_client(
    context: &RediscoveryContext,
    client: &LocalProjectClient,
    observed_revision: u64,
    supervisor: &DshSupervisor,
    platform: &dyn RuntimePlatform,
) -> Result<HostRediscoveryOutcome, LocalSessionError> {
    let (observed_url, observed_ownership, current_revision) = client.endpoint_snapshot();
    if current_revision != observed_revision {
        return Ok(HostRediscoveryOutcome {
            ownership: observed_ownership,
            endpoint_changed: true,
            revision: current_revision,
        });
    }

    // Lock ordering: `_operation` MUST outlive any temporary strong `Arc<SharedHost>`
    // upgraded from `context.shared` so `LocalSession::shutdown`'s `Arc::try_unwrap`
    // never races a rediscovery guard.
    let _operation = context.slot.operation();
    let (latest_url, latest_ownership, latest_revision) = client.endpoint_snapshot();
    if latest_revision != observed_revision {
        return Ok(HostRediscoveryOutcome {
            ownership: latest_ownership,
            endpoint_changed: latest_url != observed_url || latest_ownership != observed_ownership,
            revision: latest_revision,
        });
    }

    let Some(shared) = context.shared.upgrade() else {
        return Err(LocalSessionError::Discovery {
            home: context.home.clone(),
            reason: "local Host owner has already been closed".to_owned(),
        });
    };

    rediscover_shared_locked(
        supervisor,
        platform,
        &shared,
        &context.home,
        &context.runtime_config,
        client.client_config(),
        context.started_at,
    )
}

/// Perform Host rediscovery while holding the per-slot operation lock, updating
/// `shared.client`'s active endpoint and `shared.private` atomically.
fn rediscover_shared_locked(
    supervisor: &DshSupervisor,
    platform: &dyn RuntimePlatform,
    shared: &SharedHost,
    home: &Path,
    runtime_config: &DshRuntimeConfig,
    client_config: DshClientConfig,
    started_at: std::time::SystemTime,
) -> Result<HostRediscoveryOutcome, LocalSessionError> {
    let timeout = runtime_config.startup_timeout;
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

        let connection = ConnectionSnapshot::read(home);
        let ownership = host_lock(home)?;
        match (ownership, connection) {
            (HostLock::Held, Ok(snapshot)) => {
                match verify_attach_snapshot(client_config, home, &snapshot) {
                    Ok(()) => {
                        return Ok(shared.client.update_endpoint(
                            snapshot.auth_url,
                            LocalHostOwnership::Attached(snapshot.mode),
                        ));
                    }
                    Err(reason) => last_reason = reason,
                }
            }
            (HostLock::Held, Err(ConnectionReadError::Incompatible { error, published })) => {
                // ADR 0021: an incompatible running Host is immediately terminal;
                // never retry as transient and never stop or replace a service Host.
                if published_connection_is_current(home, &published) {
                    return Err(error);
                }
                "connection metadata or lock changed during compatibility check"
                    .clone_into(&mut last_reason);
            }
            (HostLock::Free, _) => {
                reap_dead_private(shared)?;
                match start_private_runtime(supervisor, runtime_config, client_config, started_at) {
                    Ok((auth_url, private_host)) => {
                        let replaced = write_private(&shared.private).replace(private_host);
                        if let Some(mut previous) = replaced
                            && let Err(error) = previous.shutdown()
                        {
                            tracing::warn!(
                                %error,
                                "failed to shut down superseded private Host during rediscovery"
                            );
                        }
                        return Ok(shared
                            .client
                            .update_endpoint(auth_url, LocalHostOwnership::DesktopPrivate));
                    }
                    Err(PrivateFailure::Competed) => {
                        "another Host acquired the lock during private fallback"
                            .clone_into(&mut last_reason);
                        continue;
                    }
                    Err(PrivateFailure::Session(error)) => return Err(error),
                }
            }
            (HostLock::Held, Err(ConnectionReadError::Retry(reason))) => last_reason = reason,
        }

        let now = platform.now();
        if now >= deadline {
            continue;
        }
        platform.sleep(delay.min(deadline - now));
        delay = (delay * 2).min(DISCOVERY_MAX_DELAY);
    }
}

fn reap_dead_private(shared: &SharedHost) -> Result<(), LocalSessionError> {
    let mut slot = write_private(&shared.private);
    let exited = match slot.as_mut() {
        Some(private) => match private.runtime.try_wait() {
            Ok(Some(_)) => true,
            Ok(None) => false,
            Err(error) => return Err(LocalSessionError::Runtime(Box::new(error))),
        },
        None => false,
    };
    if exited
        && let Some(mut dead) = slot.take()
        && let Err(error) = dead.shutdown()
    {
        *slot = Some(dead);
        return Err(LocalSessionError::Runtime(Box::new(error)));
    }
    Ok(())
}

fn verify_attach_snapshot(
    client_config: DshClientConfig,
    home: &Path,
    snapshot: &ConnectionSnapshot,
) -> Result<(), String> {
    let executor = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| format!("cannot create attach executor: {error}"))?;
    executor.block_on(async {
        let connected = DshClient::connect(&snapshot.auth_url, client_config)
            .await
            .map_err(|error| format!("authentication failed: {error}"))?;
        let current = snapshot.is_current(home);
        let _ = connected.close().await;
        if !current {
            return Err("connection metadata or lock changed during authentication".to_owned());
        }
        Ok(())
    })
}

fn start_private_runtime(
    supervisor: &DshSupervisor,
    runtime_config: &DshRuntimeConfig,
    client_config: DshClientConfig,
    started_at: std::time::SystemTime,
) -> Result<(String, PrivateHost), PrivateFailure> {
    let state = match HostState::acquire(&runtime_config.home) {
        Ok(state) => state,
        Err(Error::RuntimeAlreadyRunning { .. }) => return Err(PrivateFailure::Competed),
        Err(error) => {
            return Err(PrivateFailure::Session(LocalSessionError::Runtime(
                Box::new(error),
            )));
        }
    };
    let host_state = Arc::new(Mutex::new(state));
    let mut launch_config = runtime_config.clone();
    lock_host_state(&host_state)
        .home()
        .clone_into(&mut launch_config.home);
    let mut runtime = match supervisor.start_detailed(&launch_config) {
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
        lock_host_state(&host_state).publish(&runtime, HostMode::Private, started_at)
    {
        stop_failed_start(&mut runtime, &host_state);
        return Err(PrivateFailure::Session(LocalSessionError::Runtime(
            Box::new(error),
        )));
    }
    let auth_url = runtime.auth_url().to_owned();
    let executor = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(executor) => executor,
        Err(error) => {
            stop_failed_start(&mut runtime, &host_state);
            return Err(PrivateFailure::Session(LocalSessionError::Executor(error)));
        }
    };
    let verified = executor.block_on(async {
        let connected = DshClient::connect(&auth_url, client_config).await?;
        let _ = connected.close().await;
        Ok::<(), ClientError>(())
    });
    if let Err(source) = verified {
        stop_failed_start(&mut runtime, &host_state);
        return Err(PrivateFailure::Session(LocalSessionError::Client {
            operation: "connection",
            source: Box::new(source),
        }));
    }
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
    Ok((
        auth_url,
        PrivateHost {
            runtime,
            host_state,
        },
    ))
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
    let file = match open_existing_private_lock_file(&path, "the Host ownership lock") {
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

enum ConnectionReadError {
    Retry(String),
    Incompatible {
        error: LocalSessionError,
        published: Vec<u8>,
    },
}

impl fmt::Debug for ConnectionReadError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Retry(reason) => formatter.debug_tuple("Retry").field(reason).finish(),
            Self::Incompatible { error, .. } => formatter
                .debug_struct("Incompatible")
                .field("error", error)
                .finish_non_exhaustive(),
        }
    }
}

impl From<String> for ConnectionReadError {
    fn from(reason: String) -> Self {
        Self::Retry(reason)
    }
}

struct ConnectionSnapshot {
    published: Vec<u8>,
    auth_url: String,
    mode: HostMode,
}

fn published_connection_is_current(home: &Path, published: &[u8]) -> bool {
    read_connection_bytes(home).is_ok_and(|current| current == published)
        && host_lock(home).is_ok_and(|lock| lock == HostLock::Held)
}

impl ConnectionSnapshot {
    fn read(home: &Path) -> Result<Self, ConnectionReadError> {
        let document = read_connection_document(home).map_err(|error| match error {
            PublishedConnectionError::MissingProtocol {
                version,
                mode,
                published,
            } => ConnectionReadError::Incompatible {
                error: LocalSessionError::LegacyHost {
                    home: home.to_owned(),
                    version,
                    mode,
                },
                published,
            },
            PublishedConnectionError::UnsupportedProtocol {
                protocol,
                version,
                mode,
                published,
            } => ConnectionReadError::Incompatible {
                error: LocalSessionError::UnsupportedHostProtocol {
                    home: home.to_owned(),
                    protocol,
                    version,
                    mode,
                },
                published,
            },
            other => ConnectionReadError::Retry(other.reason()),
        })?;
        Ok(Self {
            published: document.published,
            auth_url: document.auth_url,
            mode: document.mode,
        })
    }

    fn is_current(&self, home: &Path) -> bool {
        published_connection_is_current(home, &self.published)
    }
}

enum AttachFailure {
    Retry(String),
    Session(LocalSessionError),
}

fn build_shared_host(
    home: &Path,
    config: &LocalSessionConfig,
    slot: &Arc<HostSlot>,
    auth_url: String,
    ownership: LocalHostOwnership,
    private: Option<PrivateHost>,
) -> Arc<SharedHost> {
    Arc::new_cyclic(|weak| {
        let rediscovery = Arc::new(RediscoveryContext {
            home: home.to_owned(),
            runtime_config: config.runtime.clone(),
            started_at: config.started_at,
            slot: Arc::clone(slot),
            shared: weak.clone(),
        });
        let client =
            LocalProjectClient::with_rediscovery(auth_url, ownership, config.client, rediscovery);
        SharedHost {
            client,
            private: RwLock::new(private),
        }
    })
}

fn attach(
    config: &LocalSessionConfig,
    home: &Path,
    project_path: &str,
    snapshot: &ConnectionSnapshot,
    slot: &Arc<HostSlot>,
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
    let shared = build_shared_host(
        home,
        config,
        slot,
        auth_url.clone(),
        LocalHostOwnership::Attached(*mode),
        None,
    );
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
    home: &Path,
    slot: &Arc<HostSlot>,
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
    let auth_url = runtime.auth_url().to_owned();
    let probe_client = LocalProjectClient::new(auth_url.clone(), config.client);
    let (project, session_id) = match probe_client.open_project(&config.project_path) {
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
    let shared = build_shared_host(
        home,
        config,
        slot,
        auth_url,
        LocalHostOwnership::DesktopPrivate,
        Some(PrivateHost {
            runtime,
            host_state,
        }),
    );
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
#[derive(Debug, thiserror::Error, miette::Diagnostic)]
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
        "the existing Metis desktop at `{}` runs incompatible release {version}; this desktop runs {current_version}; close the existing Metis desktop before starting this release, or use that running desktop",
        .root.display()
    )]
    #[diagnostic(
        code(metis::desktop_release_incompatible),
        help(
            "close the existing Metis desktop yourself, or use that running desktop; forwarding does not stop or replace its private Host"
        )
    )]
    IncompatibleRelease {
        root: PathBuf,
        version: ReleaseVersion,
        current_version: &'static str,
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
            let (lock, created) = open_desktop_lock(&path)?;
            if created {
                secure_private_path(&path).map_err(|source| DesktopInstanceError::Io {
                    path: path.clone(),
                    source,
                })?;
            }
            match lock.try_lock() {
                Ok(()) => {
                    if !created {
                        secure_private_path(&path).map_err(|source| DesktopInstanceError::Io {
                            path: path.clone(),
                            source,
                        })?;
                    }
                    return DesktopInstanceOwner::start(lock, path, platform, token)
                        .map(Self::Owner);
                }
                Err(TryLockError::WouldBlock) => {
                    match ForwardingMetadata::read(&path).and_then(|metadata| {
                        metadata.forward(timeout.min(DESKTOP_OPEN_TIMEOUT), project_path)
                    }) {
                        Ok(()) => return Ok(Self::Forwarded),
                        Err(ForwardFailure::Retry(reason)) => last_reason = reason,
                        Err(ForwardFailure::IncompatibleRelease { version, published }) => {
                            match Self::resolve_incompatible_release(
                                lock,
                                path.clone(),
                                root.clone(),
                                version,
                                &published,
                                Arc::clone(&platform),
                                token,
                            ) {
                                IncompatibleDesktopResolution::Done(result) => return result,
                                IncompatibleDesktopResolution::Retry(reason) => {
                                    last_reason = reason;
                                }
                            }
                        }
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

    // The incompatible owner may have exited or been replaced by a compatible
    // successor after its metadata was read.
    fn resolve_incompatible_release(
        lock: File,
        path: PathBuf,
        root: PathBuf,
        version: ReleaseVersion,
        published: &[u8],
        platform: Arc<dyn RuntimePlatform>,
        token: &str,
    ) -> IncompatibleDesktopResolution {
        match lock.try_lock() {
            Ok(()) => {
                if let Err(source) = secure_private_path(&path) {
                    return IncompatibleDesktopResolution::Done(Err(DesktopInstanceError::Io {
                        path,
                        source,
                    }));
                }
                IncompatibleDesktopResolution::Done(
                    DesktopInstanceOwner::start(lock, path, platform, token).map(Self::Owner),
                )
            }
            Err(TryLockError::WouldBlock) => {
                let Ok(current) = read_forwarding_metadata_bytes(&path) else {
                    return IncompatibleDesktopResolution::Retry(
                        "desktop forwarding metadata changed while rechecking release".to_owned(),
                    );
                };
                if current != published {
                    return IncompatibleDesktopResolution::Retry(
                        "desktop forwarding metadata changed while rechecking release".to_owned(),
                    );
                }
                match lock.try_lock() {
                    Ok(()) => {
                        if let Err(source) = secure_private_path(&path) {
                            return IncompatibleDesktopResolution::Done(Err(
                                DesktopInstanceError::Io { path, source },
                            ));
                        }
                        IncompatibleDesktopResolution::Done(
                            DesktopInstanceOwner::start(lock, path, platform, token)
                                .map(Self::Owner),
                        )
                    }
                    Err(TryLockError::WouldBlock) => IncompatibleDesktopResolution::Done(Err(
                        DesktopInstanceError::IncompatibleRelease {
                            root,
                            version,
                            current_version: env!("CARGO_PKG_VERSION"),
                        },
                    )),
                    Err(TryLockError::Error(source)) => {
                        IncompatibleDesktopResolution::Done(Err(DesktopInstanceError::Io {
                            path,
                            source,
                        }))
                    }
                }
            }
            Err(TryLockError::Error(source)) => {
                IncompatibleDesktopResolution::Done(Err(DesktopInstanceError::Io { path, source }))
            }
        }
    }
}

enum IncompatibleDesktopResolution {
    Done(Result<DesktopInstance, DesktopInstanceError>),
    Retry(String),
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

fn open_desktop_lock(path: &Path) -> Result<(File, bool), DesktopInstanceError> {
    open_private_lock_file(path, "desktop forwarding metadata").map_err(|source| {
        DesktopInstanceError::Io {
            path: path.to_owned(),
            source,
        }
    })
}

fn read_forwarding_metadata_bytes(path: &Path) -> Result<Vec<u8>, String> {
    let file = open_existing_private_readonly_file(path, "desktop forwarding metadata")
        .map_err(|error| format!("cannot inspect desktop forwarding metadata: {error}"))?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("cannot inspect desktop forwarding metadata: {error}"))?;
    if metadata.len() > MAX_CONNECTION_BYTES {
        return Err("desktop forwarding metadata exceeds the size limit".to_owned());
    }
    let mut bytes = Vec::new();
    file.take(MAX_CONNECTION_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("cannot read desktop forwarding metadata: {error}"))?;
    if bytes.len() as u64 > MAX_CONNECTION_BYTES {
        return Err("desktop forwarding metadata exceeds the size limit".to_owned());
    }
    Ok(bytes)
}

struct ForwardingMetadata {
    address: SocketAddr,
    token: String,
}

enum ForwardFailure {
    Retry(String),
    IncompatibleRelease {
        version: ReleaseVersion,
        published: Vec<u8>,
    },
    WindowOpen(String),
}

impl fmt::Debug for ForwardFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Retry(reason) => formatter.debug_tuple("Retry").field(reason).finish(),
            Self::IncompatibleRelease { version, .. } => formatter
                .debug_struct("IncompatibleRelease")
                .field("version", version)
                .finish_non_exhaustive(),
            Self::WindowOpen(reason) => formatter.debug_tuple("WindowOpen").field(reason).finish(),
        }
    }
}

impl From<String> for ForwardFailure {
    fn from(reason: String) -> Self {
        Self::Retry(reason)
    }
}

impl ForwardingMetadata {
    fn read(path: &Path) -> Result<Self, ForwardFailure> {
        let bytes = read_forwarding_metadata_bytes(path)?;
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|_| "desktop forwarding metadata is incomplete".to_owned())?;
        match value.get("version").and_then(Value::as_str) {
            Some(version) if version != env!("CARGO_PKG_VERSION") => {
                return Err(ForwardFailure::IncompatibleRelease {
                    version: ReleaseVersion::from_metadata(value.get("version")),
                    published: bytes,
                });
            }
            Some(_) => {}
            None => return Err("desktop forwarding release is not ready".to_owned().into()),
        }
        if !value
            .get("pid")
            .and_then(Value::as_u64)
            .is_some_and(|pid| pid > 0 && u32::try_from(pid).is_ok())
        {
            return Err("desktop forwarding identity is not ready".to_owned().into());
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
    use crate::headless::CONNECTION_FILE_NAME;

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
            "protocol": 1,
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

    fn write_connection(home: &Path, value: &Value) {
        fs::create_dir_all(home).expect("create Host home");
        write_private(
            &home.join(CONNECTION_FILE_NAME),
            &serde_json::to_vec(value).expect("connection fixture JSON"),
        );
    }

    fn hold_host_lock(root: &Path) -> File {
        let (lock, _) =
            open_desktop_lock(&root.join(HOST_LOCK_FILE_NAME)).expect("create Host lock");
        lock.try_lock().expect("hold Host lock");
        lock
    }

    fn discovery_config(home: &Path, timeout: Duration) -> LocalSessionConfig {
        LocalSessionConfig {
            runtime: crate::runtime::DshRuntimeConfig {
                metis_executable: PathBuf::from("metis"),
                node_executable: PathBuf::from("node"),
                host_entrypoint: PathBuf::from("host.js"),
                home: home.to_owned(),
                startup_timeout: timeout,
                shutdown_timeout: Duration::from_millis(1),
            },
            client: crate::client::DshClientConfig::default(),
            project_path: home.to_owned(),
            started_at: std::time::SystemTime::UNIX_EPOCH,
        }
    }

    fn discover_fixture(
        home: &Path,
    ) -> Result<(Arc<SharedHost>, Project, String), LocalSessionError> {
        let config = discovery_config(home, Duration::from_millis(60));
        let slot = Arc::new(HostSlot::new());
        discover(
            &DshSupervisor::system(),
            &SystemPlatform,
            &config,
            home,
            home.to_str().expect("UTF-8 Host home"),
            &slot,
        )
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
        let (lock, _) =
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
    }

    #[test]
    fn incompatible_snapshot_recheck_rejects_successor_bytes_and_released_lock() {
        let directory = TestDirectory::new("incompatible-snapshot-race");
        let root = directory.0.join("state");
        let home = root.join("host");
        let mut value: Value =
            serde_json::from_slice(&valid_connection()).expect("connection fixture");
        value["protocol"] = json!(2);
        let incompatible = value.clone();
        write_connection(&home, &value);
        let lock = hold_host_lock(&root);
        let Err(ConnectionReadError::Incompatible { published, .. }) =
            ConnectionSnapshot::read(&home)
        else {
            panic!("incompatible fixture was accepted or classified as transient");
        };
        assert!(published_connection_is_current(&home, &published));

        // A successor can own the same lock after the stale document was read.
        value["protocol"] = json!(1);
        write_connection(&home, &value);
        assert!(!published_connection_is_current(&home, &published));
        ConnectionSnapshot::read(&home).expect("rediscovery accepts the successor document");

        write_connection(&home, &incompatible);
        assert!(published_connection_is_current(&home, &published));
        drop(lock);
        assert!(!published_connection_is_current(&home, &published));
    }

    #[test]
    fn connection_protocol_compatibility_ignores_release_and_rechecks_state() {
        let directory = TestDirectory::new("compatible-release");
        let root = directory.0.join("state");
        let home = root.join("host");
        let mut value: Value =
            serde_json::from_slice(&valid_connection()).expect("connection fixture");
        value["version"] = json!("0.0.0");
        write_connection(&home, &value);
        let _lock = hold_host_lock(&root);

        let snapshot = ConnectionSnapshot::read(&home)
            .expect("the same Host protocol remains compatible across releases");
        assert_eq!(snapshot.mode, HostMode::Service);
        assert!(snapshot.is_current(&home));
    }

    #[test]
    fn protocol_one_ignores_missing_empty_and_non_string_release() {
        for (name, version) in [
            ("missing", None),
            ("empty", Some(json!(""))),
            ("non-string", Some(json!({"release": 1}))),
        ] {
            let directory = TestDirectory::new(name);
            let root = directory.0.join("state");
            let home = root.join("host");
            let mut value: Value =
                serde_json::from_slice(&valid_connection()).expect("connection fixture");
            if let Some(version) = version {
                value["version"] = version;
            } else {
                value
                    .as_object_mut()
                    .expect("connection object")
                    .remove("version");
            }
            write_connection(&home, &value);
            let _lock = hold_host_lock(&root);

            let snapshot = ConnectionSnapshot::read(&home)
                .expect("release metadata must not block a protocol 1 attach");
            assert!(snapshot.is_current(&home));
        }
    }

    #[test]
    fn incompatible_host_protocols_are_immediate_actionable_and_redacted() {
        for (name, protocol, mode) in [
            ("legacy-private", None, "private"),
            ("older-service", Some(json!(0)), "service"),
            ("newer-private", Some(json!(2)), "private"),
            ("newer-service", Some(json!(2)), "service"),
            ("unknown-private", Some(json!(-1)), "private"),
            ("unknown-service", Some(json!("bad")), "service"),
        ] {
            let directory = TestDirectory::new(name);
            let root = directory.0.join("state");
            let home = root.join("host");
            let mut value: Value =
                serde_json::from_slice(&valid_connection()).expect("connection fixture");
            value["version"] = json!("0.0.0");
            value["mode"] = json!(mode);
            if let Some(protocol) = &protocol {
                value["protocol"] = protocol.clone();
            } else {
                value
                    .as_object_mut()
                    .expect("connection object")
                    .remove("protocol");
            }
            write_connection(&home, &value);
            let _lock = hold_host_lock(&root);

            let outcome = discover_fixture(&home);
            let Err(error) = outcome else {
                panic!("{name}: incompatible Host unexpectedly attached or started");
            };
            let expected_mode = if mode == "service" {
                HostMode::Service
            } else {
                HostMode::Private
            };
            match (&error, &protocol) {
                (
                    LocalSessionError::LegacyHost {
                        version,
                        mode: actual_mode,
                        ..
                    },
                    None,
                ) => {
                    assert_eq!(version.to_string(), "0.0.0");
                    assert_eq!(*actual_mode, expected_mode);
                }
                (
                    LocalSessionError::UnsupportedHostProtocol {
                        protocol: actual,
                        version,
                        mode: actual_mode,
                        ..
                    },
                    Some(expected),
                ) => {
                    let expected_text = expected
                        .as_number()
                        .map_or_else(|| "non-numeric".to_owned(), ToString::to_string);
                    assert_eq!(actual, &expected_text, "{name}");
                    assert_eq!(version.to_string(), "0.0.0");
                    assert_eq!(*actual_mode, expected_mode);
                }
                _ => panic!("{name}: incompatibility was retried or misclassified: {error}"),
            }

            let diagnostic = error.to_string();
            assert_incompatible_protocol_diagnostic(name, mode, &diagnostic);
        }
    }

    fn assert_incompatible_protocol_diagnostic(name: &str, mode: &str, diagnostic: &str) {
        assert!(diagnostic.contains("0.0.0"), "{name}: {diagnostic}");
        assert!(diagnostic.contains(mode), "{name}: {diagnostic}");
        match name {
            "legacy-private" => {
                assert!(
                    diagnostic.contains("close the old Metis desktop"),
                    "{name}: {diagnostic}"
                );
                assert!(!diagnostic.contains("metis service install"));
            }
            "older-service" => {
                let install = diagnostic
                    .find("metis service install")
                    .expect("service unit update guidance");
                let restart = diagnostic
                    .find("metis service restart")
                    .expect("service restart guidance");
                assert!(install < restart);
            }
            "newer-private" => {
                assert!(
                    diagnostic.contains("use the newer Metis desktop"),
                    "{name}: {diagnostic}"
                );
                assert!(!diagnostic.contains("close the old Metis desktop"));
                assert!(!diagnostic.contains("metis service install"));
            }
            "newer-service" => {
                assert!(
                    diagnostic.contains("upgrade this Metis desktop"),
                    "{name}: {diagnostic}"
                );
                assert!(
                    !diagnostic.contains("metis service install"),
                    "{name}: {diagnostic}"
                );
                assert!(
                    diagnostic.contains("metis service restart"),
                    "{name}: {diagnostic}"
                );
            }
            "unknown-private" => {
                assert!(
                    diagnostic.contains("close the existing Metis desktop"),
                    "{name}: {diagnostic}"
                );
                assert!(!diagnostic.contains("close the old Metis desktop"));
                assert!(!diagnostic.contains("metis service install"));
            }
            "unknown-service" => {
                assert!(
                    diagnostic.contains("inspect the running service"),
                    "{name}: {diagnostic}"
                );
                assert!(diagnostic.contains("metis service install"));
                assert!(diagnostic.contains("metis service restart"));
            }
            _ => unreachable!(),
        }
        for secret in ["secret", "authUrl", "token"] {
            assert!(
                !diagnostic.contains(secret),
                "{name}: diagnostic leaked {secret}: {diagnostic}"
            );
        }
    }

    #[test]
    fn nonnumeric_host_protocol_is_terminal_without_echoing_it() {
        let directory = TestDirectory::new("nonnumeric-protocol");
        let home = directory.0.join("state").join("host");
        let mut value: Value =
            serde_json::from_slice(&valid_connection()).expect("connection fixture");
        value["protocol"] = json!("protocol-secret");
        write_connection(&home, &value);

        let outcome = ConnectionSnapshot::read(&home);
        let Err(ConnectionReadError::Incompatible { error, .. }) = &outcome else {
            panic!("a nonnumeric protocol was accepted or classified as transient");
        };
        assert!(matches!(
            error,
            LocalSessionError::UnsupportedHostProtocol { protocol, .. }
                if protocol == "non-numeric"
        ));
        for diagnostic in [error.to_string(), format!("{error:?}")] {
            assert!(!diagnostic.contains("protocol-secret"), "{diagnostic}");
            assert!(!diagnostic.contains("secret"), "{diagnostic}");
        }
    }

    #[test]
    fn host_protocol_type_matrix_is_exact_and_terminal() {
        for (name, protocol, expected) in [
            ("float", json!(1.0), "1.0"),
            ("string", json!("1"), "non-numeric"),
            ("null", Value::Null, "non-numeric"),
            ("negative", json!(-1), "-1"),
            ("above-u32", json!(u64::from(u32::MAX) + 1), "4294967296"),
        ] {
            let directory = TestDirectory::new(name);
            let home = directory.0.join("state").join("host");
            let mut value: Value =
                serde_json::from_slice(&valid_connection()).expect("connection fixture");
            value["protocol"] = protocol;
            write_connection(&home, &value);

            let Err(ConnectionReadError::Incompatible { error, .. }) =
                ConnectionSnapshot::read(&home)
            else {
                panic!("{name}: protocol was accepted or classified as transient");
            };
            let LocalSessionError::UnsupportedHostProtocol { protocol, .. } = error else {
                panic!("{name}: protocol was misclassified");
            };
            assert_eq!(protocol, expected, "{name}");
        }
    }

    #[test]
    fn host_release_diagnostics_are_bounded_and_redacted() {
        let secret = "host-auth-secret";
        let malicious = format!("0.0.0\r\nauthUrl=http://127.0.0.1/connect?token={secret}\x1b[31m");
        for (name, version, expected) in [
            ("control", Some(json!(malicious)), "redacted"),
            ("overlong", Some(json!("a".repeat(65))), "redacted"),
            ("empty", Some(json!("")), "redacted"),
            ("non-string", Some(json!(42)), "unknown"),
            ("missing", None, "unknown"),
        ] {
            let directory = TestDirectory::new(name);
            let home = directory.0.join("state").join("host");
            let mut value: Value =
                serde_json::from_slice(&valid_connection()).expect("connection fixture");
            value["protocol"] = json!(2);
            if let Some(version) = version {
                value["version"] = version;
            } else {
                value
                    .as_object_mut()
                    .expect("connection object")
                    .remove("version");
            }
            write_connection(&home, &value);

            let Err(ConnectionReadError::Incompatible { error, .. }) =
                ConnectionSnapshot::read(&home)
            else {
                panic!("{name}: incompatible protocol was accepted or retried");
            };
            let LocalSessionError::UnsupportedHostProtocol { version, .. } = &error else {
                panic!("{name}: incompatibility was misclassified");
            };
            assert_eq!(version.to_string(), expected, "{name}");
            for diagnostic in [error.to_string(), format!("{error:?}")] {
                assert!(diagnostic.contains(expected), "{name}: {diagnostic}");
                for leaked in [secret, "secret", "authUrl", "token", "\r", "\n", "\u{1b}"] {
                    assert!(
                        !diagnostic.contains(leaked),
                        "{name}: diagnostic leaked {leaked:?}: {diagnostic}"
                    );
                }
            }
        }
    }

    #[test]
    fn free_host_lock_with_stale_incompatible_metadata_uses_private_fallback() {
        let directory = TestDirectory::new("stale-incompatible-private-fallback");
        let root = directory.0.join("state");
        let home = root.join("host");
        let mut value: Value =
            serde_json::from_slice(&valid_connection()).expect("connection fixture");
        value["protocol"] = json!(2);
        write_connection(&home, &value);
        let mut config = discovery_config(&home, Duration::from_millis(60));
        config.runtime.metis_executable = directory.0.join("missing-metis");
        config.runtime.node_executable = directory.0.join("missing-node");

        let slot = Arc::new(HostSlot::new());
        let outcome = discover(
            &DshSupervisor::system(),
            &SystemPlatform,
            &config,
            &home,
            home.to_str().expect("UTF-8 Host home"),
            &slot,
        );
        match outcome {
            Err(LocalSessionError::Runtime(_)) => {}
            Err(error) => panic!("stale metadata prevented private fallback: {error}"),
            Ok(_) => panic!("private fallback unexpectedly started a missing runtime"),
        }
    }

    #[test]
    fn incomplete_connection_json_remains_a_bounded_retry() {
        let directory = TestDirectory::new("incomplete-connection");
        let root = directory.0.join("state");
        let home = root.join("host");
        fs::create_dir_all(&home).expect("create Host home");
        write_private(&home.join(CONNECTION_FILE_NAME), br#"{"protocol":"#);
        let _lock = hold_host_lock(&root);

        let outcome = discover_fixture(&home);
        match outcome {
            Err(LocalSessionError::DiscoveryTimeout { reason, .. }) => {
                assert!(reason.contains("not complete JSON"), "{reason}");
            }
            Err(error) => panic!("incomplete metadata became terminal: {error}"),
            Ok(_) => panic!("incomplete metadata unexpectedly attached or started"),
        }
    }

    #[test]
    fn legacy_connection_without_control_address_is_terminal_and_partial_objects_retry() {
        let legacy_dir = TestDirectory::new("legacy-without-control-address");
        let legacy_home = legacy_dir.0.join("state").join("host");
        let mut legacy: Value =
            serde_json::from_slice(&valid_connection()).expect("connection fixture");
        let object = legacy.as_object_mut().expect("connection object");
        object.remove("protocol");
        object.remove("controlAddress");
        write_connection(&legacy_home, &legacy);

        let Err(ConnectionReadError::Incompatible {
            error: LocalSessionError::LegacyHost { mode, .. },
            ..
        }) = ConnectionSnapshot::read(&legacy_home)
        else {
            panic!(
                "legacy connection file without controlAddress was not classified as LegacyHost"
            );
        };
        assert_eq!(mode, HostMode::Service);

        let mut v1_missing_control: Value =
            serde_json::from_slice(&valid_connection()).expect("connection fixture");
        v1_missing_control
            .as_object_mut()
            .expect("connection object")
            .remove("controlAddress");

        for (name, fixture) in [
            ("partial-private", json!({"mode": "private"})),
            (
                "partial-service-v2",
                json!({"mode": "service", "protocol": 2}),
            ),
            ("v1-missing-control-address", v1_missing_control),
        ] {
            let directory = TestDirectory::new(name);
            let home = directory.0.join("state").join("host");
            write_connection(&home, &fixture);
            match ConnectionSnapshot::read(&home) {
                Err(ConnectionReadError::Retry(_)) => {}
                Err(error) => panic!("{name}: partial object became terminal: {error:?}"),
                Ok(_) => panic!("{name}: partial object was accepted"),
            }
        }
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
    fn incompatible_desktop_release_is_immediate_actionable_and_redacted() {
        for (name, release) in [("lower-release", "0.0.0"), ("higher-release", "99.0.0")] {
            let directory = TestDirectory::new(name);
            let root = directory.0.join("state");
            fs::create_dir_all(&root).expect("create desktop root");
            let path = root.join(DESKTOP_LOCK_FILE_NAME);
            let forwarding_token = "ffffffffffffffffffffffffffffffff";
            write_private(
                &path,
                &serde_json::to_vec(&json!({
                    "version": release,
                    "pid": 4242,
                    "address": "127.0.0.1:12345",
                    "token": forwarding_token,
                    "authUrl": "http://127.0.0.1:1234/connect?token=desktop-auth-secret",
                }))
                .expect("desktop metadata fixture"),
            );
            let (lock, _) = open_desktop_lock(&path).expect("create desktop lock");
            lock.try_lock().expect("hold desktop lock");

            let outcome = DesktopInstance::acquire_with(
                &root,
                &root,
                Arc::new(SystemPlatform),
                Duration::from_millis(60),
                "00000000000000000000000000000007",
            );
            let Err(error) = outcome else {
                panic!("{name}: incompatible desktop unexpectedly became an owner or forwarded");
            };
            match &error {
                DesktopInstanceError::IncompatibleRelease {
                    version,
                    current_version,
                    ..
                } => {
                    assert_eq!(version.to_string(), release);
                    assert_eq!(*current_version, env!("CARGO_PKG_VERSION"));
                }
                _ => {
                    panic!("{name}: desktop release mismatch was retried or misclassified: {error}")
                }
            }
            let diagnostic = error.to_string();
            assert!(
                diagnostic.contains("close the existing Metis desktop"),
                "{name}: {diagnostic}"
            );
            assert!(
                !diagnostic.contains("old Metis desktop"),
                "{name}: diagnostic should not call an incompatible desktop old: {diagnostic}"
            );
            assert!(diagnostic.contains(release), "{name}: {diagnostic}");
            for secret in [forwarding_token, "desktop-auth-secret", "authUrl"] {
                assert!(
                    !diagnostic.contains(secret),
                    "{name}: desktop diagnostic leaked {secret}: {diagnostic}"
                );
            }
        }
    }

    #[test]
    fn desktop_incompatible_release_recheck_acquires_released_lock() {
        let directory = TestDirectory::new("desktop-incompatible-lock-race");
        let root = directory.0.join("state");
        fs::create_dir_all(&root).expect("create desktop root");
        let path = root.join(DESKTOP_LOCK_FILE_NAME);
        let stale = serde_json::to_vec(&json!({
            "version": "0.0.0",
            "pid": 4242,
            "address": "127.0.0.1:12345",
            "token": "ffffffffffffffffffffffffffffffff",
        }))
        .expect("stale desktop metadata fixture");
        write_private(&path, &stale);
        let (lock, _) = open_desktop_lock(&path).expect("open released desktop lock");

        let outcome = DesktopInstance::resolve_incompatible_release(
            lock,
            path.clone(),
            root,
            ReleaseVersion::from("0.0.0"),
            &stale,
            Arc::new(SystemPlatform),
            "00000000000000000000000000000007",
        );
        let IncompatibleDesktopResolution::Done(Ok(DesktopInstance::Owner(owner))) = outcome else {
            panic!("a released desktop lock reported the stale release as active");
        };
        let published: Value =
            serde_json::from_slice(&fs::read(&path).expect("read replacement desktop metadata"))
                .expect("replacement desktop metadata JSON");
        assert_eq!(published["version"], json!(env!("CARGO_PKG_VERSION")));
        drop(owner);
    }

    #[test]
    fn desktop_incompatible_release_recheck_retries_when_successor_replaces_metadata() {
        let directory = TestDirectory::new("desktop-incompatible-successor-race");
        let root = directory.0.join("state");
        fs::create_dir_all(&root).expect("create desktop root");
        let path = root.join(DESKTOP_LOCK_FILE_NAME);
        let stale = serde_json::to_vec(&json!({
            "version": "0.0.0",
            "pid": 4242,
            "address": "127.0.0.1:12345",
            "token": "ffffffffffffffffffffffffffffffff",
        }))
        .expect("stale desktop metadata fixture");
        let successor = serde_json::to_vec(&json!({
            "version": env!("CARGO_PKG_VERSION"),
            "pid": 4243,
            "address": "127.0.0.1:12346",
            "token": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
        }))
        .expect("successor desktop metadata fixture");
        write_private(&path, &successor);
        let (holder, _) = open_desktop_lock(&path).expect("open holder desktop lock");
        holder.try_lock().expect("hold successor desktop lock");
        let (probe, _) = open_desktop_lock(&path).expect("open probe desktop lock");

        let outcome = DesktopInstance::resolve_incompatible_release(
            probe,
            path,
            root,
            ReleaseVersion::from("0.0.0"),
            &stale,
            Arc::new(SystemPlatform),
            "00000000000000000000000000000007",
        );
        assert!(
            matches!(outcome, IncompatibleDesktopResolution::Retry(_)),
            "successor metadata replacement should trigger a retry instead of stale IncompatibleRelease"
        );
        drop(holder);
    }

    #[test]
    fn desktop_release_diagnostics_redact_display_debug_and_miette() {
        let directory = TestDirectory::new("desktop-release-diagnostic-redaction");
        let root = directory.0.join("state");
        fs::create_dir_all(&root).expect("create desktop root");
        let path = root.join(DESKTOP_LOCK_FILE_NAME);
        let secret = "desktop-release-secret";
        let malicious = format!("0.0.0\r\nauthUrl=http://127.0.0.1/connect?token={secret}\x1b[31m");
        write_private(
            &path,
            &serde_json::to_vec(&json!({
                "version": malicious,
                "pid": 4242,
                "address": "127.0.0.1:12345",
                "token": "ffffffffffffffffffffffffffffffff",
            }))
            .expect("desktop metadata fixture"),
        );
        let (lock, _) = open_desktop_lock(&path).expect("create desktop lock");
        lock.try_lock().expect("hold desktop lock");

        let Err(error) = DesktopInstance::acquire_with(
            &root,
            &root,
            Arc::new(SystemPlatform),
            Duration::from_millis(60),
            "00000000000000000000000000000007",
        ) else {
            panic!("malformed incompatible release was accepted or retried");
        };
        let display = error.to_string();
        let debug = format!("{error:?}");
        let report: miette::Report = error.into();
        let rendered = format!("{report:?}");
        for diagnostic in [&display, &debug, &rendered] {
            assert!(diagnostic.contains("redacted"), "{diagnostic}");
            for leaked in [secret, "authUrl", "token"] {
                assert!(
                    !diagnostic.contains(leaked),
                    "diagnostic leaked {leaked}: {diagnostic}"
                );
            }
        }
        for diagnostic in [display, debug] {
            for control in ["\r", "\n", "\u{1b}"] {
                assert!(!diagnostic.contains(control), "{diagnostic}");
            }
        }
    }

    #[test]
    fn desktop_forwarding_metadata_has_a_size_limit() {
        let directory = TestDirectory::new("desktop-metadata-size");
        let root = directory.0.join("state");
        fs::create_dir_all(&root).expect("create desktop root");
        let path = root.join(DESKTOP_LOCK_FILE_NAME);
        let oversized =
            usize::try_from(MAX_CONNECTION_BYTES + 1).expect("max connection size fits usize");
        write_private(&path, &vec![b' '; oversized]);

        let Err(ForwardFailure::Retry(reason)) = ForwardingMetadata::read(&path) else {
            panic!("oversized desktop metadata was not a bounded retry");
        };
        assert!(reason.contains("size limit"), "{reason}");
    }

    #[test]
    fn live_desktop_lock_without_a_listener_has_a_bounded_error() {
        let directory = TestDirectory::new("desktop-live-lock");
        let root = directory.0.join("state");
        fs::create_dir_all(&root).expect("create desktop root");
        let (lock, _) =
            open_desktop_lock(&root.join(DESKTOP_LOCK_FILE_NAME)).expect("create desktop lock");
        lock.try_lock().expect("hold desktop lock");
        let outcome = DesktopInstance::acquire_with(
            &root,
            &root,
            Arc::new(SystemPlatform),
            Duration::from_millis(60),
            "00000000000000000000000000000007",
        );
        match outcome {
            Err(DesktopInstanceError::ForwardingTimeout { reason, .. }) => {
                assert!(reason.contains("incomplete"), "{reason}");
            }
            Err(error) => panic!("transient desktop metadata became terminal: {error}"),
            Ok(_) => panic!("a desktop without a listener unexpectedly accepted forwarding"),
        }
    }

    #[cfg(unix)]
    #[test]
    fn host_security_desktop_and_host_locks_fail_closed_on_wide_mode_and_symlinks() {
        use std::os::unix::fs::{PermissionsExt as _, symlink};

        let directory = TestDirectory::new("desktop-lock-mode");
        let root = directory.0.join("state");
        fs::create_dir_all(&root).expect("create desktop root");
        let lock_path = root.join(DESKTOP_LOCK_FILE_NAME);
        let owner = DesktopInstance::acquire_with(
            &root,
            &root,
            Arc::new(SystemPlatform),
            Duration::from_millis(60),
            "00000000000000000000000000000008",
        )
        .expect("acquire desktop lock");
        assert_eq!(
            fs::symlink_metadata(&lock_path)
                .expect("desktop.lock metadata")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        drop(owner);

        // Wide 0644 desktop.lock must be rejected on acquire and read.
        fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o644))
            .expect("widen desktop.lock");
        assert!(matches!(
            DesktopInstance::acquire_with(
                &root,
                &root,
                Arc::new(SystemPlatform),
                Duration::from_millis(60),
                "00000000000000000000000000000009",
            ),
            Err(DesktopInstanceError::Io { .. })
        ));
        assert!(ForwardingMetadata::read(&lock_path).is_err());

        // Symlinked desktop.lock must be rejected on acquire and read.
        fs::remove_file(&lock_path).expect("remove desktop.lock");
        let decoy = directory.0.join("decoy");
        write_private(&decoy, b"{}");
        symlink(&decoy, &lock_path).expect("symlink desktop.lock");
        assert!(matches!(
            DesktopInstance::acquire_with(
                &root,
                &root,
                Arc::new(SystemPlatform),
                Duration::from_millis(60),
                "0000000000000000000000000000000a",
            ),
            Err(DesktopInstanceError::Io { .. })
        ));
        assert!(ForwardingMetadata::read(&lock_path).is_err());

        // Owner-read-only (0400) forwarding metadata remains readable.
        fs::remove_file(&lock_path).expect("remove symlink desktop.lock");
        fs::write(&lock_path, b"{\"ok\":true}").expect("write readonly desktop.lock");
        fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o400))
            .expect("set 0400 desktop.lock");
        assert_eq!(
            read_forwarding_metadata_bytes(&lock_path).expect("read 0400 forwarding metadata"),
            b"{\"ok\":true}"
        );
        fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o600))
            .expect("restore 0600 desktop.lock");

        // Wide 0644 and symlinked host.lock must fail closed in host_lock probe.
        let host_home = root.join("host");
        fs::create_dir_all(&host_home).expect("create host home");
        let host_lock_path = root.join(HOST_LOCK_FILE_NAME);
        fs::write(&host_lock_path, "").expect("write wide host.lock");
        fs::set_permissions(&host_lock_path, fs::Permissions::from_mode(0o644))
            .expect("widen host.lock");
        assert!(matches!(
            host_lock(&host_home),
            Err(LocalSessionError::Discovery { .. })
        ));
        fs::remove_file(&host_lock_path).expect("remove wide host.lock");
        symlink(&decoy, &host_lock_path).expect("symlink host.lock");
        assert!(matches!(
            host_lock(&host_home),
            Err(LocalSessionError::Discovery { .. })
        ));
    }

    async fn handle_stub_ws_mux(mut stream: tokio::net::TcpStream, head: &str) {
        use futures_util::{SinkExt as _, StreamExt as _};
        use tokio::io::AsyncWriteExt as _;
        use tokio_tungstenite::tungstenite::Message;

        let ws_key = head
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                k.eq_ignore_ascii_case("sec-websocket-key")
                    .then(|| v.trim().to_owned())
            })
            .unwrap_or_default();
        let accept =
            tokio_tungstenite::tungstenite::handshake::derive_accept_key(ws_key.as_bytes());
        let response = format!(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
        );
        if stream.write_all(response.as_bytes()).await.is_err() {
            return;
        }
        let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(
            stream,
            tokio_tungstenite::tungstenite::protocol::Role::Server,
            None,
        )
        .await;
        while let Some(Ok(Message::Text(text))) = ws.next().await {
            let Ok(frame) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if frame.get("type").and_then(Value::as_str) == Some("open")
                && let Some(stream_id) = frame.get("streamId").and_then(Value::as_str)
            {
                let ready = json!({
                    "type": "item",
                    "streamId": stream_id,
                    "value": { "type": "ready", "clientId": "stub-rediscover-1" }
                });
                let _ = ws.send(Message::Text(ready.to_string().into())).await;
            }
        }
    }

    async fn handle_stub_attach_connection(
        mut stream: tokio::net::TcpStream,
        expected_token: String,
        connect_hits: Arc<AtomicU64>,
        project_path: String,
    ) {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        let header_end = loop {
            match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => {
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break pos + 4;
                    }
                }
            }
        };
        let head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
        let request_line = head.lines().next().unwrap_or_default().to_owned();
        if request_line.starts_with("GET /connect") {
            connect_hits.fetch_add(1, Ordering::AcqRel);
            let valid = request_line.contains(&format!("token={expected_token}"));
            let response = if valid {
                "HTTP/1.1 302 Found\r\nLocation: /\r\nSet-Cookie: dsh_session=stub-ok; Path=/; HttpOnly\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            } else {
                "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            };
            let _ = stream.write_all(response.as_bytes()).await;
            return;
        }
        if request_line.starts_with("GET /api/remote.mux ") {
            handle_stub_ws_mux(stream, &head).await;
            return;
        }
        let content_length = head
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                k.eq_ignore_ascii_case("content-length")
                    .then(|| v.trim().parse::<usize>().ok())?
            })
            .unwrap_or(0);
        while buf.len() < header_end + content_length {
            match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
            }
        }
        let Ok(envelope) =
            serde_json::from_slice::<Value>(&buf[header_end..header_end + content_length])
        else {
            return;
        };
        let rpc_id = envelope["rpcId"].as_str().unwrap_or_default();
        let path = request_line.split_whitespace().nth(1).unwrap_or_default();
        let result = if path == "/api/project/open" {
            json!({
                "ok": true,
                "value": {
                    "projectId": "proj-refreshed",
                    "path": project_path,
                    "title": "Refreshed Project",
                    "recentSessionIds": ["sess-refreshed"],
                    "hasMoreSessions": false
                }
            })
        } else {
            json!({
                "ok": false,
                "error": { "code": "gateway/not-found", "message": path, "details": {} }
            })
        };
        let body = json!({
            "type": "server-response",
            "rpcId": rpc_id,
            "result": result,
        })
        .to_string();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(response.as_bytes()).await;
    }

    async fn spawn_stub_attach_host(
        expected_token: String,
        connect_hits: Arc<AtomicU64>,
        project_path: String,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind stub attach host");
        let addr = listener.local_addr().expect("stub attach host addr");
        let auth_url = format!("http://{addr}/connect?token={expected_token}");
        let handle = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(handle_stub_attach_connection(
                    stream,
                    expected_token.clone(),
                    Arc::clone(&connect_hits),
                    project_path.clone(),
                ));
            }
        });
        (auth_url, handle)
    }

    fn connection_json_for(auth_url: &str, mode: &str, protocol: u32) -> Value {
        json!({
            "webUrl": "http://127.0.0.1:1234/",
            "authUrl": auth_url,
            "controlAddress": "127.0.0.1:12345",
            "protocol": protocol,
            "version": env!("CARGO_PKG_VERSION"),
            "pid": 4242,
            "instance": 42,
            "mode": mode,
            "startedAt": 1234,
        })
    }

    #[test]
    fn rediscovery_updates_client_endpoint_and_coalesces_concurrent_callers() {
        let directory = TestDirectory::new("rediscover-service-rotate");
        let root = directory.0.join("state");
        let home = root.join("host");
        fs::create_dir_all(&home).expect("create Host home");
        let _lock = hold_host_lock(&root);

        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("stub host runtime");
        let connect_hits = Arc::new(AtomicU64::new(0));
        let (new_auth_url, server_handle) = rt.block_on(spawn_stub_attach_host(
            "rotated-token-2".to_owned(),
            Arc::clone(&connect_hits),
            home.to_string_lossy().into_owned(),
        ));
        write_connection(&home, &connection_json_for(&new_auth_url, "service", 1));

        let config = discovery_config(&home, Duration::from_secs(2));
        let slot = Arc::new(HostSlot::new());
        let shared = build_shared_host(
            &home,
            &config,
            &slot,
            "http://127.0.0.1:1/connect?token=stale-token-1".to_owned(),
            LocalHostOwnership::Attached(HostMode::Service),
            None,
        );
        let client = shared.client.clone();
        assert_eq!(client.endpoint_revision(), 0);

        let barrier = Arc::new(Barrier::new(4));
        let mut handles = Vec::new();
        for _ in 0..4 {
            let client = client.clone();
            let barrier = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                let observed = client.endpoint_revision();
                barrier.wait();
                client.rediscover_if_stale(observed)
            }));
        }
        let outcomes: Vec<HostRediscoveryOutcome> = handles
            .into_iter()
            .map(|h| h.join().expect("thread join").expect("rediscovery ok"))
            .collect();

        for outcome in &outcomes {
            assert_eq!(
                outcome.ownership,
                LocalHostOwnership::Attached(HostMode::Service)
            );
            assert!(outcome.endpoint_changed);
            assert_eq!(outcome.revision, 1);
        }
        assert_eq!(client.current_auth_url(), new_auth_url);
        assert_eq!(client.endpoint_revision(), 1);
        assert_eq!(
            connect_hits.load(Ordering::Acquire),
            1,
            "concurrent rediscovery callers must coalesce into one auth probe"
        );

        // Stale caller arriving after rediscovery finishes returns immediately without dialing.
        let fast = client
            .rediscover_if_stale(0)
            .expect("stale revision short-circuits");
        assert_eq!(fast.revision, 1);
        assert!(fast.endpoint_changed);
        assert_eq!(connect_hits.load(Ordering::Acquire), 1);

        // Unary RPCs now transparently use the refreshed endpoint.
        let (project, session_id) = client
            .open_project(&home)
            .expect("open_project uses refreshed auth_url");
        assert_eq!(project.project_id, "proj-refreshed");
        assert_eq!(session_id, "sess-refreshed");

        server_handle.abort();
    }

    #[test]
    fn rediscovery_rejects_incompatible_service_protocol_without_falling_back() {
        let directory = TestDirectory::new("rediscover-incompatible-protocol");
        let root = directory.0.join("state");
        let home = root.join("host");
        fs::create_dir_all(&home).expect("create Host home");
        let _lock = hold_host_lock(&root);

        write_connection(
            &home,
            &connection_json_for("http://127.0.0.1:9999/connect?token=new", "service", 99),
        );

        // Long startup_timeout proves incompatible protocol fails immediately
        // instead of retrying as transient until deadline.
        let mut config = discovery_config(&home, Duration::from_secs(30));
        config.runtime.metis_executable = directory.0.join("missing-metis");
        config.runtime.node_executable = directory.0.join("missing-node");
        let slot = Arc::new(HostSlot::new());
        let shared = build_shared_host(
            &home,
            &config,
            &slot,
            "http://127.0.0.1:1/connect?token=old".to_owned(),
            LocalHostOwnership::Attached(HostMode::Service),
            None,
        );

        let started = std::time::Instant::now();
        let error = shared
            .client
            .rediscover()
            .expect_err("incompatible protocol must fail immediately");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "incompatible protocol must not retry until startup_timeout: {:?}",
            started.elapsed()
        );
        assert!(matches!(
            error,
            LocalSessionError::UnsupportedHostProtocol {
                ref protocol,
                mode: HostMode::Service,
                ..
            } if protocol == "99"
        ));
        assert!(error.is_terminal());
        // Endpoint and revision stay unchanged on failure.
        assert_eq!(shared.client.endpoint_revision(), 0);
        assert_eq!(
            shared.client.current_auth_url(),
            "http://127.0.0.1:1/connect?token=old"
        );
    }

    #[test]
    fn start_prepared_refreshes_stale_cached_shared_host_when_service_rotates() {
        let directory = TestDirectory::new("start-prepared-refresh");
        let root = directory.0.join("state");
        let home = root.join("host");
        fs::create_dir_all(&home).expect("create Host home");
        let _lock = hold_host_lock(&root);

        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("stub host runtime");
        let connect_hits = Arc::new(AtomicU64::new(0));
        let canonical = canonical_home(&home).expect("canonical home");
        let (new_auth_url, server_handle) = rt.block_on(spawn_stub_attach_host(
            "fresh-service-token".to_owned(),
            Arc::clone(&connect_hits),
            canonical.to_string_lossy().into_owned(),
        ));
        write_connection(&home, &connection_json_for(&new_auth_url, "service", 1));

        let registry = LocalHostRegistry::default();
        let slot = registry.slot(&canonical);
        let config = discovery_config(&canonical, Duration::from_secs(2));
        // Seed registry with a cached SharedHost pointing to a dead port.
        let cached = build_shared_host(
            &canonical,
            &config,
            &slot,
            "http://127.0.0.1:1/connect?token=dead-service-token".to_owned(),
            LocalHostOwnership::Attached(HostMode::Service),
            None,
        );
        *lock(&slot.shared) = Arc::downgrade(&cached);

        let prepared = prepare(&config, &registry).expect("prepare shared start");
        let session = start_prepared(&DshSupervisor::system(), &SystemPlatform, &config, prepared)
            .expect("start_prepared refreshes stale cached SharedHost");
        assert_eq!(session.project().project_id, "proj-refreshed");
        assert_eq!(session.session_id(), "sess-refreshed");
        assert_eq!(session.endpoint_revision(), 1);
        assert_eq!(cached.client.current_auth_url(), new_auth_url);

        drop(session);
        drop(cached);
        server_handle.abort();
    }
}
