//! Supervision for service and desktop-private dsh runtimes.
//!
//! The Node Host assembles dsh through its public profile-boot API. Line-based
//! stdout events carry readiness without copying launch credentials into logs;
//! stdin carries application shutdown and doubles as the Host lifetime pipe.
//! Child stdout/stderr are drained by dedicated threads on both sides: the
//! watchdog forwards them upward, and the supervisor parses stdout for ready
//! while retaining all output for diagnostics.
//!
//! The watchdog is a hidden mode of the Metis executable. Its stdin is a
//! lifetime pipe: if the workbench disappears, EOF tells the watchdog to stop
//! the dsh process tree. Windows uses nested job objects so either the parent or
//! the watchdog can explicitly terminate the complete tree. Unix shares one
//! process group; dsh gets a grace period to clean up its deliberately detached
//! systemd scopes before the shared group receives its final signal. The Host
//! PID also identifies those scopes, so either layer can reclaim them when Host
//! disposal fails or the watchdog itself must be killed.

use std::{
    collections::BTreeSet,
    io::{self, BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Command, ExitStatus, Stdio},
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use process_wrap::std::{ChildWrapper, CommandWrap};

use crate::{Error, Result};

const MAX_OUTPUT_BYTES: usize = 64 * 1024;
/// Exact Host connection and readiness protocol supported by this Metis build.
pub const SUPPORTED_HOST_PROTOCOL: u32 = 1;
const POLL_INTERVAL: Duration = Duration::from_millis(10);
const DSH_GRACE_PERIOD: Duration = Duration::from_secs(10);
const OUTPUT_DRAIN_GRACE: Duration = Duration::from_millis(100);
const CONTROL_IO_TIMEOUT: Duration = Duration::from_millis(250);
const CONTROL_ACCEPT_MAX_BACKOFF: Duration = Duration::from_millis(250);
const MAX_CONTROL_REQUEST_BYTES: usize = 16 * 1024;
const CONTROL_STOP_ACCEPTED: &[u8] = b"METIS_STOP_ACCEPTED\n";
const CONTROL_STOP_REJECTED: &[u8] = b"METIS_STOP_REJECTED\n";
const DSH_EXIT_STATUS_FILE_NAME: &str = "dsh-exit-status";
#[cfg(target_os = "linux")]
use std::process::Output;

#[cfg(target_os = "linux")]
const COMMAND_GROUP_OWNER_ENV: &str = "METIS_COMMAND_GROUP_OWNER";
#[cfg(target_os = "linux")]
const SYSTEMCTL_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(target_os = "linux")]
const SCOPE_CLEANUP_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(target_os = "linux")]
const SCOPE_CLEANUP_POLL: Duration = Duration::from_millis(50);
#[doc(hidden)]
pub const WATCHDOG_COMMAND: &str = "__dsh-watchdog";

/// Paths and timeouts needed to start an isolated, extended dsh runtime.
#[derive(Clone, Debug)]
pub struct DshRuntimeConfig {
    /// Metis executable used for the hidden watchdog mode.
    pub metis_executable: PathBuf,
    /// Pinned Node.js executable.
    pub node_executable: PathBuf,
    /// Built JavaScript entry point of the private Metis Host; the caller owns
    /// its packaged location.
    pub host_entrypoint: PathBuf,
    /// Stable dsh state directory, passed as `DSH_HOME`. The Host creates its
    /// profile here, and the watchdog records an early Host exit beside it.
    pub home: PathBuf,
    /// Maximum time to wait for the Host's authenticated ready event.
    pub startup_timeout: Duration,
    /// Maximum time to wait for the watchdog to clean up dsh on shutdown.
    /// Normal configurations should exceed the watchdog's internal grace period;
    /// shorter values are useful to exercise forced escalation.
    pub shutdown_timeout: Duration,
}

/// Startup failure with explicit cleanup ownership. A retained cleanup guard
/// means cleanup was attempted but not proven complete; callers must not release
/// a higher-level state lock in that case.
pub struct DshStartError {
    error: Error,
    cleanup: Option<StartupGuard>,
}

struct StartupGuard {
    child: Option<Box<dyn ChildWrapper>>,
    runtime: Option<Box<DshRuntime>>,
    cleaned: bool,
}

impl StartupGuard {
    fn new(child: Box<dyn ChildWrapper>) -> Self {
        Self {
            child: Some(child),
            runtime: None,
            cleaned: false,
        }
    }

    fn runtime_mut(&mut self) -> &mut DshRuntime {
        self.runtime
            .as_deref_mut()
            .expect("startup runtime present")
    }

    fn fail(mut self, error: Error) -> DshStartError {
        let cleanup = self.cleanup();
        self.into_failure(error, cleanup.is_err())
    }

    fn fail_startup(mut self, error: Error) -> DshStartError {
        use std::fmt::Write as _;

        let cleanup = self.cleanup();
        let mut output = self
            .runtime
            .as_ref()
            .map_or_else(String::new, |runtime| runtime.output_snapshot());
        if let Err(cleanup_error) = &cleanup {
            let _ = write!(
                output,
                "\nHost startup cleanup was not proven complete: {cleanup_error}"
            );
        }
        let error = match error {
            Error::RuntimeStartupExit { status, .. } => {
                Error::RuntimeStartupExit { status, output }
            }
            Error::RuntimeStartupTimeout { timeout, .. } => {
                Error::RuntimeStartupTimeout { timeout, output }
            }
            Error::RuntimeStartupProtocol { message, .. } => {
                Error::RuntimeStartupProtocol { message, output }
            }
            error => error,
        };
        self.into_failure(error, cleanup.is_err())
    }

    fn into_failure(self, error: Error, cleanup_failed: bool) -> DshStartError {
        DshStartError {
            error,
            cleanup: if cleanup_failed { Some(self) } else { None },
        }
    }

    fn cleanup(&mut self) -> Result<()> {
        if self.cleaned {
            return Ok(());
        }
        let result = if let Some(runtime) = self.runtime.as_deref_mut() {
            runtime.shutdown()
        } else if let Some(child) = self.child.as_mut() {
            child
                .start_kill()
                .map_err(Error::RuntimeKill)
                .and_then(|()| child.wait().map(|_| ()).map_err(Error::RuntimeWait))
        } else {
            Ok(())
        };
        if result.is_ok() {
            self.cleaned = true;
            self.child.take();
        }
        result
    }

    fn into_runtime(mut self) -> DshRuntime {
        *self
            .runtime
            .take()
            .expect("successful startup has a runtime")
    }
}

impl Drop for StartupGuard {
    fn drop(&mut self) {
        if !self.cleaned
            && (self.child.is_some() || self.runtime.is_some())
            && let Err(error) = self.cleanup()
        {
            tracing::warn!(%error, "startup cleanup retry did not prove runtime shutdown");
        }
    }
}

impl DshStartError {
    #[must_use]
    pub fn cleanup_failed(&self) -> bool {
        self.cleanup.is_some()
    }

    #[must_use]
    pub fn into_error(self) -> Error {
        let Self { error, cleanup } = self;
        drop(cleanup);
        error
    }
}

impl std::fmt::Debug for DshStartError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("DshStartError")
            .field("error", &self.error)
            .field("cleanup_failed", &self.cleanup_failed())
            .finish_non_exhaustive()
    }
}

impl From<Error> for DshStartError {
    fn from(error: Error) -> Self {
        Self {
            error,
            cleanup: None,
        }
    }
}

/// Starts local dsh runtimes using injected platform services.
pub struct DshSupervisor {
    platform: Arc<dyn RuntimePlatform>,
}

impl DshSupervisor {
    pub fn new(platform: Arc<dyn RuntimePlatform>) -> Self {
        Self { platform }
    }

    #[must_use]
    pub fn system() -> Self {
        Self::new(Arc::new(SystemPlatform))
    }

    pub fn start(&self, config: &DshRuntimeConfig) -> Result<DshRuntime> {
        self.start_detailed(config)
            .map_err(DshStartError::into_error)
    }

    pub fn start_detailed(
        &self,
        config: &DshRuntimeConfig,
    ) -> std::result::Result<DshRuntime, DshStartError> {
        self.start_detailed_with_reader_hook(config, |_| Ok(()))
    }

    fn start_detailed_with_reader_hook(
        &self,
        config: &DshRuntimeConfig,
        reader_hook: impl Fn(usize) -> io::Result<()>,
    ) -> std::result::Result<DshRuntime, DshStartError> {
        self.platform
            .create_dir_all(&config.home)
            .map_err(|source| Error::RuntimePrepare {
                path: config.home.clone(),
                source,
            })?;

        let dsh_exit_status = config.home.join(DSH_EXIT_STATUS_FILE_NAME);
        let _ = self.platform.remove_file(&dsh_exit_status);

        let mut command = Command::new(&config.metis_executable);
        command
            .arg(WATCHDOG_COMMAND)
            .arg("--node")
            .arg(&config.node_executable)
            .arg("--host")
            .arg(&config.host_entrypoint)
            .arg("--home")
            .arg(&config.home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let child = self
            .platform
            .spawn(command, ProcessContainment::OwnedTree)
            .map_err(|source| Error::RuntimeSpawn {
                program: config.metis_executable.clone(),
                source,
            })?;
        let id = child.id();
        let mut guard = StartupGuard::new(child);
        let watchdog_identity = match host_identity(self.platform.as_ref(), id) {
            Ok(identity) => identity,
            Err(error) => return Err(guard.fail(error)),
        };
        let (stdout, stderr) = {
            let child = guard.child.as_mut().expect("startup child present");
            (child.stdout().take(), child.stderr().take())
        };
        let (Some(stdout), Some(stderr)) = (stdout, stderr) else {
            return Err(guard.fail(Error::RuntimeOutputCapture));
        };
        let output = Arc::new(Mutex::new(String::new()));
        let (host_events, events) = mpsc::sync_channel(4);
        let runtime = DshRuntime {
            id,
            web_url: None,
            auth_url: None,
            protocol: None,
            output: Arc::clone(&output),
            process: Arc::new(Mutex::new(RuntimeProcess {
                watchdog_identity,
                host_identity: None,
                pending_scope_cleanup: None,
                watchdog_cleanup_done: false,
                child: Some(guard.child.take().expect("startup child present")),
                readers: Vec::new(),
                events,
                platform: Arc::clone(&self.platform),
                shutdown_timeout: config.shutdown_timeout,
                exit_status: None,
                watchdog_reaped: false,
                cleanup_complete: false,
            })),
            platform: Arc::clone(&self.platform),
            shutdown_timeout: config.shutdown_timeout,
            monitor: None,
            cleanup: Arc::new(Mutex::new(CleanupState::default())),
            control_address: None,
            stop_requested: Arc::new(AtomicBool::new(false)),
        };
        guard.runtime = Some(Box::new(runtime));
        // Construct the cleanup guard before spawning reader threads: a thread
        // creation failure must not strand the already-spawned runtime.
        if reader_hook(0).is_err() {
            return Err(guard.fail(Error::RuntimeOutputCapture));
        }
        let Ok(reader) =
            spawn_host_reader(stdout, Arc::clone(&output), "dsh-host-stdout", host_events)
        else {
            return Err(guard.fail(Error::RuntimeOutputCapture));
        };
        lock_shared(&guard.runtime_mut().process)
            .readers
            .push(reader);
        if reader_hook(1).is_err() {
            return Err(guard.fail(Error::RuntimeOutputCapture));
        }
        let Ok(reader) = spawn_output_reader(stderr, output, "dsh-stderr") else {
            return Err(guard.fail(Error::RuntimeOutputCapture));
        };
        lock_shared(&guard.runtime_mut().process)
            .readers
            .push(reader);

        let ready = guard.runtime_mut().wait_until_ready(config);
        if let Err(error) = ready {
            return Err(guard.fail_startup(error));
        }
        let monitor = guard.runtime_mut().start_monitor(&config.home);
        if let Err(error) = monitor {
            return Err(guard.fail(error));
        }
        Ok(guard.into_runtime())
    }
}

type CleanupCallback = Box<dyn FnOnce() + Send + 'static>;

/// A running local dsh instance. Dropping it performs the same cleanup as
/// [`DshRuntime::shutdown`].
pub struct DshRuntime {
    id: u32,
    web_url: Option<String>,
    auth_url: Option<String>,
    protocol: Option<u32>,
    output: Arc<Mutex<String>>,
    process: Arc<Mutex<RuntimeProcess>>,
    platform: Arc<dyn RuntimePlatform>,
    shutdown_timeout: Duration,
    monitor: Option<RuntimeMonitor>,
    cleanup: Arc<Mutex<CleanupState>>,
    control_address: Option<SocketAddr>,
    stop_requested: Arc<AtomicBool>,
}

#[derive(Default)]
struct CleanupState {
    complete: bool,
    callbacks: Vec<CleanupCallback>,
}

struct RuntimeProcess {
    watchdog_identity: HostIdentity,
    host_identity: Option<HostIdentity>,
    pending_scope_cleanup: Option<PendingScopeCleanup>,
    watchdog_cleanup_done: bool,
    child: Option<Box<dyn ChildWrapper>>,
    readers: Vec<JoinHandle<()>>,
    events: mpsc::Receiver<std::result::Result<HostControl, String>>,
    platform: Arc<dyn RuntimePlatform>,
    shutdown_timeout: Duration,
    exit_status: Option<ExitStatus>,
    watchdog_reaped: bool,
    cleanup_complete: bool,
}

struct RuntimeMonitor {
    stop: Arc<AtomicBool>,
    join: JoinHandle<()>,
}

impl DshRuntime {
    /// PID of the watchdog, not the Node.js process.
    #[must_use]
    pub fn id(&self) -> u32 {
        self.id
    }

    /// PID of the Node.js Host, once its identity has been reported during startup.
    #[must_use]
    pub fn host_process_id(&self) -> Option<u32> {
        lock_shared(&self.process)
            .host_identity
            .map(|identity| identity.pid)
    }

    /// The local dsh Host root.
    #[must_use]
    pub fn web_url(&self) -> &str {
        self.web_url.as_deref().expect("runtime is ready")
    }

    /// Public dsh authentication URL for this Host instance.
    #[must_use]
    pub fn auth_url(&self) -> &str {
        self.auth_url.as_deref().expect("runtime is ready")
    }

    #[must_use]
    pub(crate) fn protocol(&self) -> u32 {
        self.protocol.expect("runtime is ready")
    }

    /// Return the watchdog exit status when it has exited, or `None` while the
    /// runtime is still active. The caller retains ownership for cleanup.
    pub fn try_wait(&mut self) -> Result<Option<ExitStatus>> {
        let mut process = self.lock_process_bounded()?;
        try_wait_process(&mut process)
    }

    /// Recent combined stdout/stderr for diagnostics. The buffer is bounded;
    /// this is not a durable log or an event stream.
    #[must_use]
    pub fn output_snapshot(&self) -> String {
        lock_output(&self.output).clone()
    }

    fn lock_process_bounded(&self) -> Result<MutexGuard<'_, RuntimeProcess>> {
        let timeout = self.shutdown_timeout + Duration::from_secs(5);
        let deadline = self.platform.now() + timeout;
        loop {
            match self.process.try_lock() {
                Ok(process) => return Ok(process),
                Err(std::sync::TryLockError::Poisoned(error)) => {
                    return Ok(error.into_inner());
                }
                Err(std::sync::TryLockError::WouldBlock) => {
                    let now = self.platform.now();
                    if now >= deadline {
                        return Err(Error::RuntimeShutdownTimeout(timeout));
                    }
                    self.platform.sleep(POLL_INTERVAL.min(deadline - now));
                }
            }
        }
    }

    fn stop_monitor(&self) {
        if let Some(monitor) = &self.monitor {
            monitor.stop.store(true, Ordering::Release);
        }
    }

    fn join_monitor(&mut self) {
        let Some(monitor) = self.monitor.take() else {
            return;
        };
        monitor.stop.store(true, Ordering::Release);
        let deadline = self.platform.now() + Duration::from_secs(1);
        while !monitor.join.is_finished() && self.platform.now() < deadline {
            self.platform.sleep(POLL_INTERVAL);
        }
        if monitor.join.is_finished() {
            let _ = monitor.join.join();
        }
        // An unfinished handle is dropped and detached; UI shutdown is bounded.
    }

    fn notify_cleanup(cleanup: &Arc<Mutex<CleanupState>>) {
        notify_cleanup_state(cleanup);
    }

    pub(crate) fn subscribe_cleanup(&self, callback: impl FnOnce() + Send + 'static) {
        subscribe_cleanup_state(&self.cleanup, callback, || {});
    }

    pub(crate) fn control_address(&self) -> SocketAddr {
        self.control_address
            .expect("a ready runtime has a control listener")
    }

    pub(crate) fn stop_requested(&self) -> bool {
        self.stop_requested.load(Ordering::Acquire)
    }

    fn start_monitor(&mut self, home: &Path) -> Result<()> {
        if self.monitor.is_some() {
            return Ok(());
        }
        let control_error = |source| Error::RuntimePrepare {
            path: home.to_owned(),
            source,
        };
        let listener = self
            .platform
            .bind_control()
            .and_then(|listener| {
                listener.set_nonblocking(true)?;
                Ok(listener)
            })
            .map_err(control_error)?;
        let address = listener.local_addr().map_err(control_error)?;
        let identity = ControlIdentity {
            home: home.to_owned(),
            host_pid: lock_shared(&self.process)
                .host_identity
                .expect("a ready Host has an identity")
                .pid,
            watchdog_pid: self.id,
            auth_url: self.auth_url.clone().expect("a ready Host has auth"),
        };
        let stop = Arc::new(AtomicBool::new(false));
        let monitor_stop = Arc::clone(&stop);
        let stop_requested = Arc::clone(&self.stop_requested);
        let process = Arc::clone(&self.process);
        let platform = Arc::clone(&self.platform);
        let cleanup_state = Arc::clone(&self.cleanup);
        let join = thread::Builder::new()
            .name("metis-runtime-cleanup-monitor".into())
            .spawn(move || {
                let mut accept_backoff = POLL_INTERVAL;
                loop {
                    if monitor_stop.load(Ordering::Acquire) {
                        return;
                    }
                    let mut delay = POLL_INTERVAL;
                    let mut control_failed = false;
                    match platform.accept_control(&listener) {
                        Ok((stream, _)) => {
                            accept_backoff = POLL_INTERVAL;
                            if handle_control_connection(stream, &identity) {
                                stop_requested.store(true, Ordering::Release);
                            }
                        }
                        Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                            accept_backoff = POLL_INTERVAL;
                        }
                        Err(error) => match control_accept_disposition(&error) {
                            ControlAcceptDisposition::Retry => {
                                accept_backoff = POLL_INTERVAL;
                            }
                            ControlAcceptDisposition::Backoff => {
                                delay = accept_backoff;
                                accept_backoff =
                                    (accept_backoff * 2).min(CONTROL_ACCEPT_MAX_BACKOFF);
                            }
                            ControlAcceptDisposition::Fatal => {
                                tracing::warn!(%error, "Host stop control listener failed irrecoverably; stopping the runtime");
                                control_failed = true;
                            }
                        },
                    }
                    let cleanup = {
                        let mut process = lock_shared(&process);
                        if process.cleanup_complete {
                            Some(Ok(()))
                        } else if control_failed || stop_requested.load(Ordering::Acquire) {
                            Some(shutdown_process(&mut process))
                        } else {
                            match try_wait_process(&mut process) {
                                Ok(Some(_)) => Some(shutdown_process(&mut process)),
                                Ok(None) => None,
                                Err(error) => {
                                    tracing::warn!(%error, "failed to inspect the supervised watchdog");
                                    return;
                                }
                            }
                        }
                    };
                    if let Some(cleanup) = cleanup {
                        monitor_stop.store(true, Ordering::Release);
                        match cleanup {
                            Ok(()) => Self::notify_cleanup(&cleanup_state),
                            Err(error) => {
                                tracing::warn!(%error, "supervised runtime cleanup failed; no completion handoff published");
                            }
                        }
                        return;
                    }
                    platform.sleep(delay);
                }
            })
            .map_err(Error::RuntimeExecutor)?;
        self.control_address = Some(address);
        self.monitor = Some(RuntimeMonitor { stop, join });
        Ok(())
    }

    /// Stop and reap the runtime, then publish exactly one successful cleanup
    /// handoff. Failure never publishes completion and remains retryable.
    pub fn shutdown(&mut self) -> Result<()> {
        self.stop_monitor();
        let result = self
            .lock_process_bounded()
            .and_then(|mut process| shutdown_process(&mut process));
        if result.is_ok() {
            Self::notify_cleanup(&self.cleanup);
        }
        self.join_monitor();
        result
    }
}

impl RuntimeProcess {
    /// Stop the supervised process group/job and wait for its watchdog. Host
    /// disposal runs first; failed scope cleanup remains retryable after the
    /// final process-group/job kill.
    fn shutdown_process(&mut self) -> Result<()> {
        if self.cleanup_complete {
            return Ok(());
        }
        let Some(mut child) = self.child.take() else {
            if self.watchdog_reaped {
                self.finish_cleanup_after_reap()?;
                self.cleanup_complete = true;
                return Ok(());
            }
            let result = self.cleanup_pending_scopes();
            if result.is_ok() {
                self.cleanup_complete = true;
            }
            return result;
        };

        // Closing the lifetime pipe asks the watchdog to signal dsh and clean
        // its tree. The outer group/job is also killed below as a backstop and
        // to cover descendants which outlived an already-exited watchdog.
        drop(child.stdin().take());
        let deadline = self.platform.now() + self.shutdown_timeout;
        let mut timed_out = false;
        let mut monitor_error = None;
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    self.exit_status = Some(status);
                    break;
                }
                Ok(None) => {}
                Err(error) => {
                    monitor_error = Some(error);
                    break;
                }
            }
            let now = self.platform.now();
            if now >= deadline {
                timed_out = true;
                break;
            }
            self.platform.sleep(POLL_INTERVAL.min(deadline - now));
        }

        // The watchdog normally leaves an empty Unix group, for which killpg
        // reports POSIX ESRCH (3). Any other failure is actionable: do not
        // pretend that a still-running runtime was cleaned up.
        if let Err(error) = child.start_kill() {
            let already_stopped = cfg!(unix) && error.raw_os_error() == Some(3);
            if !already_stopped {
                self.child = Some(child);
                return Err(Error::RuntimeKill(error));
            }
        }
        match child.wait() {
            Ok(status) => {
                self.exit_status = Some(status);
                self.watchdog_reaped = true;
            }
            Err(error) => {
                self.child = Some(child);
                return Err(Error::RuntimeWait(error));
            }
        }
        self.finish_cleanup_after_reap()?;
        if let Some(error) = monitor_error {
            return Err(Error::RuntimeWait(error));
        }
        if timed_out {
            return Err(Error::RuntimeShutdownTimeout(self.shutdown_timeout));
        }
        self.cleanup_complete = true;
        Ok(())
    }

    fn finish_cleanup_after_reap(&mut self) -> Result<()> {
        // Repeat this verification on every retry after a post-reap failure.
        // `child=None` alone is not proof that detached cleanup completed.
        let command_group_cleanup = kill_detached_command_groups(self.watchdog_identity).err();
        self.finish_readers();

        // Only an explicit handoff proves scope cleanup. In particular, the
        // watchdog's own Unix group kill makes its exit status non-successful.
        while let Ok(event) = self.events.try_recv() {
            match event {
                Ok(HostControl::CleanupDone) => self.watchdog_cleanup_done = true,
                Ok(HostControl::HostIdentity(identity)) => {
                    self.host_identity.get_or_insert(identity);
                }
                _ => {}
            }
        }
        let scope_cleanup_required =
            self.pending_scope_cleanup.is_some() || !self.watchdog_cleanup_done;
        if scope_cleanup_required
            && self.pending_scope_cleanup.is_none()
            && let Some(identity) = self.host_identity
        {
            self.pending_scope_cleanup = Some(PendingScopeCleanup {
                identity,
                units: None,
            });
        }
        if scope_cleanup_required {
            self.cleanup_pending_scopes()?;
        }
        if let Some(error) = command_group_cleanup {
            return Err(error);
        }
        Ok(())
    }

    fn cleanup_pending_scopes(&mut self) -> Result<()> {
        let Some(pending) = self.pending_scope_cleanup.as_mut() else {
            return Ok(());
        };
        let platform = Arc::clone(&self.platform);
        if pending.units.is_none() {
            pending.units = Some(discover_systemd_scopes(
                platform.as_ref(),
                pending.identity,
            )?);
        }
        let result = cleanup_scopes(
            platform.as_ref(),
            pending
                .units
                .as_ref()
                .expect("scope snapshot was initialized above"),
        );
        if result.is_ok() {
            self.pending_scope_cleanup = None;
        }
        result
    }

    fn finish_readers(&mut self) {
        for reader in self.readers.drain(..) {
            let _ = reader.join();
        }
    }
}

impl DshRuntime {
    fn wait_until_ready(&mut self, config: &DshRuntimeConfig) -> Result<()> {
        let deadline = self.platform.now() + config.startup_timeout;
        let mut process = lock_shared(&self.process);
        let mut control_closed = false;
        loop {
            if !control_closed {
                match process.events.try_recv() {
                    Ok(Ok(HostControl::HostIdentity(identity))) => {
                        if process.host_identity.is_some() {
                            return Err(Error::RuntimeStartupProtocol {
                                message: "the Host sent duplicate identity events".to_owned(),
                                output: self.output_snapshot(),
                            });
                        }
                        process.host_identity = Some(identity);
                    }
                    Ok(Ok(HostControl::CleanupDone)) => {
                        process.watchdog_cleanup_done = true;
                    }
                    Ok(Ok(HostControl::Ready(HostReady {
                        web_url,
                        auth_url,
                        protocol,
                    }))) => {
                        self.web_url = Some(web_url);
                        self.auth_url = Some(auth_url);
                        self.protocol = Some(protocol);
                        return Ok(());
                    }

                    Ok(Err(message)) => {
                        return Err(Error::RuntimeStartupProtocol {
                            message,
                            output: self.output_snapshot(),
                        });
                    }
                    Err(mpsc::TryRecvError::Empty) => {}
                    Err(mpsc::TryRecvError::Disconnected) => control_closed = true,
                }
            }
            // stdout EOF can become visible before waitpid reports the Host's
            // exit. Always give process status priority over a protocol error.
            if let Some(status) = try_wait_process(&mut process)? {
                let status = self
                    .platform
                    .read(&config.home.join(DSH_EXIT_STATUS_FILE_NAME))
                    .map_or_else(
                        |_| status.to_string(),
                        |status| String::from_utf8_lossy(&status).into_owned(),
                    );
                return Err(Error::RuntimeStartupExit {
                    status,
                    output: self.output_snapshot(),
                });
            }

            let now = self.platform.now();
            if now >= deadline {
                if control_closed {
                    return Err(Error::RuntimeStartupProtocol {
                        message: "the Host closed its control output before becoming ready"
                            .to_owned(),
                        output: self.output_snapshot(),
                    });
                }
                return Err(Error::RuntimeStartupTimeout {
                    timeout: config.startup_timeout,
                    output: self.output_snapshot(),
                });
            }
            self.platform.sleep(POLL_INTERVAL.min(deadline - now));
        }
    }
}

fn try_wait_process(process: &mut RuntimeProcess) -> Result<Option<ExitStatus>> {
    if let Some(status) = process.exit_status {
        return Ok(Some(status));
    }
    let Some(child) = process.child.as_mut() else {
        return Ok(None);
    };
    let status = child.try_wait().map_err(Error::RuntimeWait)?;
    if let Some(status) = status {
        process.exit_status = Some(status);
        Ok(Some(status))
    } else {
        Ok(None)
    }
}

fn shutdown_process(process: &mut RuntimeProcess) -> Result<()> {
    process.shutdown_process()
}

fn lock_shared<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}
fn subscribe_cleanup_state(
    cleanup: &Arc<Mutex<CleanupState>>,
    callback: impl FnOnce() + Send + 'static,
    before_register: impl FnOnce(),
) {
    let mut callback: Option<CleanupCallback> = Some(Box::new(callback));
    let mut state = lock_shared(cleanup);
    if state.complete {
        drop(state);
        callback.take().expect("cleanup callback present")();
        return;
    }
    // The check and registration are one critical section. Tests can pause at
    // this exact point to prove a concurrent notify cannot lose the callback.
    before_register();
    state
        .callbacks
        .push(callback.take().expect("cleanup callback present"));
}

fn notify_cleanup_state(cleanup: &Arc<Mutex<CleanupState>>) {
    let callbacks = {
        let mut state = lock_shared(cleanup);
        if state.complete {
            return;
        }
        state.complete = true;
        std::mem::take(&mut state.callbacks)
    };
    // Callbacks can subscribe again or otherwise reenter runtime code.
    for callback in callbacks {
        callback();
    }
}

impl Drop for DshRuntime {
    fn drop(&mut self) {
        if let Err(error) = self.shutdown() {
            tracing::warn!(%error, "failed to stop the dsh runtime during drop");
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct HostIdentity {
    pid: u32,
    start_time: u64,
}

struct PendingScopeCleanup {
    identity: HostIdentity,
    units: Option<ScopeSnapshot>,
}

enum HostControl {
    HostIdentity(HostIdentity),
    Ready(HostReady),
    CleanupDone,
}

struct HostReady {
    web_url: String,
    auth_url: String,
    protocol: u32,
}

struct ControlIdentity {
    home: PathBuf,
    host_pid: u32,
    watchdog_pid: u32,
    auth_url: String,
}

/// Authenticated identity of one supervised runtime. The selected canonical
/// home is supplied by the stopper rather than trusted from connection metadata.
pub(crate) struct RuntimeControlTarget {
    pub(crate) address: SocketAddr,
    pub(crate) home: PathBuf,
    pub(crate) host_pid: u32,
    pub(crate) watchdog_pid: u32,
    pub(crate) auth_url: String,
}

/// Clock, filesystem, network, and process creation used by runtime supervision.
/// Production uses [`SystemPlatform`]; tests can inject deterministic clocks or
/// filesystem failures without global state.
pub trait RuntimePlatform: Send + Sync + 'static {
    fn now(&self) -> Instant;
    fn sleep(&self, duration: Duration);
    fn create_dir_all(&self, path: &Path) -> io::Result<()>;
    fn read(&self, path: &Path) -> io::Result<Vec<u8>>;
    fn read_dir(&self, path: &Path) -> io::Result<Vec<PathBuf>>;
    fn write(&self, path: &Path, contents: &[u8]) -> io::Result<()>;
    fn remove_file(&self, path: &Path) -> io::Result<()>;
    fn bind_control(&self) -> io::Result<TcpListener>;
    fn accept_control(&self, listener: &TcpListener) -> io::Result<(TcpStream, SocketAddr)> {
        listener.accept()
    }
    fn connect_control(&self, address: SocketAddr, timeout: Duration) -> io::Result<TcpStream>;

    fn spawn(
        &self,
        command: Command,
        containment: ProcessContainment,
    ) -> io::Result<Box<dyn ChildWrapper>>;
}

/// Whether the new process is the outer watchdog or its dsh child. Unix places
/// both in the watchdog's group using std's safe `process_group`; Windows nests
/// a dsh job inside the watchdog job so both sides can terminate the whole tree.
#[derive(Clone, Copy, Debug)]
pub enum ProcessContainment {
    OwnedTree,
    ChildTree,
}

/// Real operating-system services for runtime supervision.
pub struct SystemPlatform;

impl RuntimePlatform for SystemPlatform {
    fn now(&self) -> Instant {
        Instant::now()
    }

    fn sleep(&self, duration: Duration) {
        thread::sleep(duration);
    }

    fn create_dir_all(&self, path: &Path) -> io::Result<()> {
        std::fs::create_dir_all(path)
    }

    fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
        std::fs::read(path)
    }

    fn read_dir(&self, path: &Path) -> io::Result<Vec<PathBuf>> {
        std::fs::read_dir(path)?
            .map(|entry| entry.map(|entry| entry.path()))
            .collect()
    }

    fn write(&self, path: &Path, contents: &[u8]) -> io::Result<()> {
        std::fs::write(path, contents)
    }

    fn remove_file(&self, path: &Path) -> io::Result<()> {
        std::fs::remove_file(path)
    }

    fn bind_control(&self) -> io::Result<TcpListener> {
        TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0))
    }

    fn connect_control(&self, address: SocketAddr, timeout: Duration) -> io::Result<TcpStream> {
        TcpStream::connect_timeout(&address, timeout)
    }

    fn spawn(
        &self,
        command: Command,
        containment: ProcessContainment,
    ) -> io::Result<Box<dyn ChildWrapper>> {
        #[cfg(unix)]
        {
            match containment {
                ProcessContainment::OwnedTree => CommandWrap::from(command)
                    .wrap(process_wrap::std::ProcessGroup::leader())
                    .spawn(),
                ProcessContainment::ChildTree => {
                    use std::os::unix::process::CommandExt as _;

                    let mut command = command;
                    let group = i32::try_from(std::process::id()).map_err(io::Error::other)?;
                    command.process_group(group);
                    let child = command.spawn()?;
                    Ok(Box::new(child))
                }
            }
        }
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;

            let _ = containment;
            // `CreationFlags` must be registered through `process-wrap` so
            // `JobObject::pre_spawn` preserves `CREATE_NO_WINDOW` instead of
            // overwriting creation flags with 0.
            CommandWrap::from(command)
                .wrap(process_wrap::std::CreationFlags(CREATE_NO_WINDOW))
                .wrap(process_wrap::std::JobObject)
                .spawn()
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = containment;
            let child = command.spawn()?;
            Ok(Box::new(child))
        }
    }
}

enum ControlAcceptDisposition {
    Retry,
    Backoff,
    Fatal,
}

#[cfg(unix)]
fn control_resource_error(error: &io::Error) -> bool {
    use nix::errno::Errno;
    matches!(
        error.raw_os_error().map(Errno::from_raw),
        Some(Errno::EMFILE | Errno::ENFILE | Errno::ENOBUFS | Errno::ENOMEM)
    )
}

#[cfg(windows)]
fn control_resource_error(error: &io::Error) -> bool {
    // WSAENOMEM, WSAEMFILE and WSAENOBUFS can clear after other sockets close.
    matches!(error.raw_os_error(), Some(10008 | 10024 | 10055))
}

#[cfg(not(any(unix, windows)))]
fn control_resource_error(_error: &io::Error) -> bool {
    false
}

fn control_accept_disposition(error: &io::Error) -> ControlAcceptDisposition {
    if matches!(
        error.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted | io::ErrorKind::ConnectionAborted
    ) {
        ControlAcceptDisposition::Retry
    } else if error.kind() == io::ErrorKind::OutOfMemory || control_resource_error(error) {
        ControlAcceptDisposition::Backoff
    } else {
        ControlAcceptDisposition::Fatal
    }
}

fn control_home_identity(home: &Path) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let bytes = home.as_os_str().as_encoded_bytes();
    let mut encoded = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        encoded.push(char::from(HEX[usize::from(byte >> 4)]));
        encoded.push(char::from(HEX[usize::from(byte & 0x0f)]));
    }
    encoded
}

fn control_request(home: &Path, host_pid: u32, watchdog_pid: u32, auth_url: &str) -> Vec<u8> {
    format!(
        "METIS_STOP\t{}\t{host_pid}\t{watchdog_pid}\t{auth_url}\n",
        control_home_identity(home)
    )
    .into_bytes()
}

fn handle_control_connection(mut stream: TcpStream, identity: &ControlIdentity) -> bool {
    // macOS/BSD inherit O_NONBLOCK from a nonblocking listener; switch the
    // accepted socket back to blocking before relying on read/write timeouts.
    if stream
        .set_nonblocking(false)
        .and_then(|()| stream.set_read_timeout(Some(CONTROL_IO_TIMEOUT)))
        .and_then(|()| stream.set_write_timeout(Some(CONTROL_IO_TIMEOUT)))
        .is_err()
    {
        return false;
    }
    let mut request = Vec::new();
    let mut buffer = [0_u8; 512];
    let complete = loop {
        match stream.read(&mut buffer) {
            Ok(0) => break false,
            Ok(read) => {
                if request.len() + read > MAX_CONTROL_REQUEST_BYTES {
                    break false;
                }
                request.extend_from_slice(&buffer[..read]);
                if request.contains(&b'\n') {
                    break true;
                }
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(_) => return false,
        }
    };
    let expected = control_request(
        &identity.home,
        identity.host_pid,
        identity.watchdog_pid,
        &identity.auth_url,
    );
    let accepted = complete && request == expected;
    let response = if accepted {
        CONTROL_STOP_ACCEPTED
    } else {
        CONTROL_STOP_REJECTED
    };
    // A disconnected requester must not cancel an authenticated stop.
    let _ = stream.write_all(response).and_then(|()| stream.flush());
    accepted
}

fn control_io_timeout(platform: &dyn RuntimePlatform, deadline: Instant) -> io::Result<Duration> {
    let now = platform.now();
    let remaining = deadline.checked_duration_since(now).unwrap_or_default();
    if remaining.is_zero() {
        return Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "Host stop control request exceeded its end-to-end deadline",
        ));
    }
    Ok(remaining.min(CONTROL_IO_TIMEOUT))
}

pub(crate) fn request_runtime_stop(
    platform: &dyn RuntimePlatform,
    target: &RuntimeControlTarget,
    deadline: Instant,
) -> io::Result<()> {
    let timeout = control_io_timeout(platform, deadline)?;
    let mut stream = platform.connect_control(target.address, timeout)?;
    stream.set_write_timeout(Some(control_io_timeout(platform, deadline)?))?;
    stream.write_all(&control_request(
        &target.home,
        target.host_pid,
        target.watchdog_pid,
        &target.auth_url,
    ))?;
    stream.flush()?;
    stream.set_read_timeout(Some(control_io_timeout(platform, deadline)?))?;
    let mut response = Vec::new();
    stream.take(64).read_to_end(&mut response)?;
    control_io_timeout(platform, deadline)?;
    if response == CONTROL_STOP_ACCEPTED {
        return Ok(());
    }
    Err(io::Error::new(
        io::ErrorKind::PermissionDenied,
        "the Host rejected stop credentials or process identity; reload connection metadata",
    ))
}

/// Arguments for the binary's hidden watchdog mode. Not a stable user-facing
/// interface; the supervisor and watchdog are always shipped together.
#[doc(hidden)]
#[derive(Clone, Debug)]
pub struct WatchdogConfig {
    pub node_executable: PathBuf,
    pub host_entrypoint: PathBuf,
    pub home: PathBuf,
}

/// Run the Host side of the lifetime pipe. Called only by the hidden binary
/// subcommand, never by the workbench in-process.
#[doc(hidden)]
pub fn run_watchdog(config: &WatchdogConfig) -> Result<()> {
    let platform = SystemPlatform;
    let mut command = Command::new(&config.node_executable);
    command
        .arg(&config.host_entrypoint)
        .env("DSH_HOME", &config.home)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = platform
        .spawn(command, ProcessContainment::ChildTree)
        .map_err(|source| Error::RuntimeSpawn {
            program: config.node_executable.clone(),
            source,
        })?;

    let identity = match host_identity(&platform, child.id()) {
        Ok(identity) => identity,
        Err(error) => {
            let _ = force_stop_dsh(child.as_mut());
            return Err(error);
        }
    };
    if write_host_identity(identity).is_err() {
        let _ = force_stop_dsh(child.as_mut());
        return Err(Error::RuntimeOutputCapture);
    }

    let (Some(stdout), Some(stderr)) = (child.stdout().take(), child.stderr().take()) else {
        if let Err(error) = force_stop_dsh(child.as_mut()) {
            tracing::warn!(%error, "failed to stop dsh after output capture failed");
        }
        return Err(Error::RuntimeOutputCapture);
    };
    let mut forwarders = match spawn_output_forwarders(stdout, stderr) {
        Ok(forwarders) => forwarders,
        Err(error) => {
            tracing::warn!(%error, "failed to spawn dsh output forwarding");
            if let Err(cleanup_error) = force_stop_dsh(child.as_mut()) {
                tracing::warn!(%cleanup_error, "dsh cleanup also failed after output forwarding failed");
            }
            return Err(Error::RuntimeOutputCapture);
        }
    };

    let (parent_events, parent_closed) = mpsc::channel();
    thread::spawn(move || {
        parent_events.send(read_parent_pipe()).ok();
    });

    match monitor_dsh(child.as_mut(), &platform, &parent_closed) {
        Ok(None) => {
            let graceful_result = terminate_dsh(child.as_mut(), &platform);
            if let Err(error) = &graceful_result {
                tracing::warn!(%error, "graceful dsh shutdown failed; escalating to a group kill");
            }
            let cleanup_result = cleanup_dsh(child.as_mut(), &platform, &mut forwarders, identity);
            graceful_result?;
            cleanup_result
        }
        Ok(Some(status)) => {
            // The record is closed before cleanup can terminate the watchdog,
            // so the supervisor can recover dsh's status after reaping it.
            publish_dsh_exit_status(&platform, config, status);
            cleanup_dsh(child.as_mut(), &platform, &mut forwarders, identity)?;

            if status.success() {
                Ok(())
            } else {
                Err(Error::RuntimeDshExit(status))
            }
        }
        Err(error) => {
            // Unix's successful group kill prevents the normal error return,
            // so leave the cause in the captured output before terminating.
            #[cfg(unix)]
            tracing::warn!(%error, "watchdog failed; terminating the dsh process group");
            // Once dsh has spawned, no watchdog error may bypass containment.
            if let Err(cleanup_error) =
                cleanup_dsh(child.as_mut(), &platform, &mut forwarders, identity)
            {
                tracing::warn!(%error, %cleanup_error, "watchdog failed and dsh cleanup also failed");
            }
            Err(error)
        }
    }
}

fn publish_dsh_exit_status(platform: &SystemPlatform, config: &WatchdogConfig, status: ExitStatus) {
    let path = config.home.join(DSH_EXIT_STATUS_FILE_NAME);
    if let Err(error) = platform.write(&path, status.to_string().as_bytes()) {
        // A diagnostics failure must never skip process-tree cleanup.
        tracing::warn!(%error, path = %path.display(), "failed to record the dsh exit status");
    }
}

fn spawn_output_forwarders(
    stdout: impl Read + Send + 'static,
    stderr: impl Read + Send + 'static,
) -> io::Result<Vec<JoinHandle<()>>> {
    Ok(vec![
        spawn_output_forwarder(stdout, io::stdout(), "dsh-stdout-forwarder")?,
        spawn_output_forwarder(stderr, io::stderr(), "dsh-stderr-forwarder")?,
    ])
}

fn spawn_output_forwarder(
    reader: impl Read + Send + 'static,
    writer: impl Write + Send + 'static,
    name: &'static str,
) -> io::Result<JoinHandle<()>> {
    thread::Builder::new()
        .name(name.to_owned())
        .spawn(move || forward_output(reader, writer))
}

fn forward_output(mut reader: impl Read, mut writer: impl Write) {
    let mut buffer = [0_u8; 8192];
    let mut sink_open = true;
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => return,
            Ok(read) => {
                // If the supervisor disappeared, keep draining dsh's pipe so
                // output backpressure cannot stall its signal handler or exit.
                if sink_open
                    && writer
                        .write_all(&buffer[..read])
                        .and_then(|()| writer.flush())
                        .is_err()
                {
                    sink_open = false;
                }
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(_) => return,
        }
    }
}

fn drain_output_forwarders(readers: &mut Vec<JoinHandle<()>>, platform: &SystemPlatform) {
    let deadline = platform.now() + OUTPUT_DRAIN_GRACE;
    loop {
        if readers.iter().all(JoinHandle::is_finished) {
            break;
        }
        let now = platform.now();
        if now >= deadline {
            break;
        }
        platform.sleep(POLL_INTERVAL.min(deadline - now));
    }
    for reader in readers.drain(..) {
        // Joining a live forwarder could block forever while a descendant holds
        // an inner pipe; the short-lived watchdog exits after this bounded drain.
        if reader.is_finished() {
            let _ = reader.join();
        }
    }
}

fn cleanup_dsh(
    child: &mut dyn ChildWrapper,
    platform: &SystemPlatform,
    forwarders: &mut Vec<JoinHandle<()>>,
    identity: HostIdentity,
) -> Result<()> {
    // Freeze the producer before taking the unit snapshot. This closes both the
    // PID-reuse window and the race where Host creates another scope mid-cleanup.
    let units = stop_host_and_collect_scopes(child, platform, identity);
    // Unix's final group kill also terminates this watchdog, so drain first.
    // Windows closes every inner pipe in force_stop_dsh and can drain afterwards.
    #[cfg(unix)]
    drain_output_forwarders(forwarders, platform);
    let scope_cleanup = units.and_then(|units| cleanup_scopes(platform, &units));
    let control_result = if scope_cleanup.is_ok() {
        write_cleanup_done().map_err(|_| Error::RuntimeOutputCapture)
    } else {
        Ok(())
    };
    let result = force_stop_dsh(child);
    #[cfg(windows)]
    drain_output_forwarders(forwarders, platform);
    scope_cleanup.and(control_result).and(result)
}

fn monitor_dsh(
    child: &mut dyn ChildWrapper,
    platform: &SystemPlatform,
    parent_closed: &mpsc::Receiver<io::Result<()>>,
) -> Result<Option<ExitStatus>> {
    loop {
        match parent_closed.try_recv() {
            Ok(Ok(())) | Err(mpsc::TryRecvError::Disconnected) => return Ok(None),
            Ok(Err(error)) => return Err(Error::RuntimeParentPipe(error)),
            Err(mpsc::TryRecvError::Empty) => {}
        }
        if let Some(status) = child.try_wait().map_err(Error::RuntimeWait)? {
            return Ok(Some(status));
        }
        platform.sleep(POLL_INTERVAL);
    }
}

fn terminate_dsh(child: &mut dyn ChildWrapper, platform: &SystemPlatform) -> Result<()> {
    // The Host disposes dsh's root synchronously before exiting; this includes
    // its deliberately detached systemd scopes. Closing stdin
    // after the command also covers a Host which has not finished booting.
    if let Some(stdin) = child.stdin().as_mut()
        && let Err(error) = stdin.write_all(b"METIS_SHUTDOWN\n")
        && error.kind() != io::ErrorKind::BrokenPipe
    {
        return Err(Error::RuntimeShutdownRequest(error));
    }
    drop(child.stdin().take());

    // dsh's own disposal deadline is five seconds. Leave room for that deadline
    // and process exit before escalating at the process-tree layer.
    let deadline = platform.now() + DSH_GRACE_PERIOD;
    let mut wait_result = Ok(());
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {}
            Err(error) => {
                wait_result = Err(error);
                break;
            }
        }
        let now = platform.now();
        if now >= deadline {
            break;
        }
        platform.sleep(POLL_INTERVAL.min(deadline - now));
    }

    wait_result.map_err(Error::RuntimeWait)
}

fn force_stop_dsh(child: &mut dyn ChildWrapper) -> Result<()> {
    #[cfg(unix)]
    {
        let _ = child;
        let detached = host_identity(&SystemPlatform, std::process::id())
            .and_then(kill_detached_command_groups);
        let group = i32::try_from(std::process::id())
            .map_err(io::Error::other)
            .map_err(Error::RuntimeKill)?;
        let group = nix::sys::signal::killpg(
            nix::unistd::Pid::from_raw(group),
            nix::sys::signal::Signal::SIGKILL,
        )
        .map_err(io::Error::from)
        .map_err(Error::RuntimeKill);
        detached.and(group)
    }
    #[cfg(windows)]
    {
        child.start_kill().map_err(Error::RuntimeKill)?;
        child.wait().map_err(Error::RuntimeWait)?;
        Ok(())
    }
}

#[cfg_attr(not(target_os = "linux"), allow(clippy::unnecessary_wraps))]
fn kill_detached_command_groups(owner: HostIdentity) -> Result<()> {
    #[cfg(target_os = "linux")]
    {
        let root = i32::try_from(owner.pid)
            .map_err(io::Error::other)
            .map_err(Error::RuntimeKill)?;
        let marker = format!(
            "{COMMAND_GROUP_OWNER_ENV}={}",
            command_group_owner_value(owner)
        );
        let mut groups = BTreeSet::new();
        for path in std::fs::read_dir("/proc").map_err(Error::RuntimeKill)? {
            let path = path.map_err(Error::RuntimeKill)?.path();
            let Ok(stat) = std::fs::read(path.join("stat")) else {
                continue;
            };
            let Some((_, group)) = process_relation_from_stat(&stat) else {
                continue;
            };
            if group <= 0 || group == root || groups.contains(&group) {
                continue;
            }
            // PPID is not ownership: orphaned commands are re-parented as soon
            // as their watchdog dies. The inherited marker survives that handoff.
            if std::fs::read(path.join("environ")).is_ok_and(|environment| {
                environment
                    .split(|byte| *byte == 0)
                    .any(|entry| entry == marker.as_bytes())
            }) {
                groups.insert(group);
            }
        }
        let mut failure = None;
        for group in groups {
            if let Err(error) = kill_command_group(group)
                && failure.is_none()
            {
                failure = Some(error);
            }
        }
        if let Some(error) = failure {
            return Err(error);
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = owner;
    Ok(())
}

#[cfg(target_os = "linux")]
fn command_group_owner_value(owner: HostIdentity) -> String {
    format!("{}:{}", owner.pid, owner.start_time)
}

#[cfg(target_os = "linux")]
fn kill_command_group(group: i32) -> Result<()> {
    match nix::sys::signal::killpg(
        nix::unistd::Pid::from_raw(group),
        nix::sys::signal::Signal::SIGKILL,
    ) {
        Ok(()) | Err(nix::errno::Errno::ESRCH) => Ok(()),
        Err(error) => Err(Error::RuntimeKill(io::Error::from(error))),
    }
}

#[cfg(target_os = "linux")]
fn process_relation_from_stat(stat: &[u8]) -> Option<(i32, i32)> {
    let stat = String::from_utf8_lossy(stat);
    let end = stat.rfind(')')?;
    let mut fields = stat.get(end + 2..)?.split_whitespace();
    let parent = fields.nth(1)?.parse().ok()?;
    let group = fields.next()?.parse().ok()?;
    Some((parent, group))
}

#[cfg_attr(not(target_os = "linux"), allow(clippy::unnecessary_wraps))]
fn host_identity(platform: &dyn RuntimePlatform, pid: u32) -> Result<HostIdentity> {
    #[cfg(target_os = "linux")]
    {
        Ok(HostIdentity {
            pid,
            start_time: process_start_time(platform, pid)?,
        })
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = platform;
        Ok(HostIdentity { pid, start_time: 0 })
    }
}

fn write_host_identity(identity: HostIdentity) -> io::Result<()> {
    let mut output = io::stdout().lock();
    writeln!(
        output,
        "METIS_HOST_PID\t{}\t{}",
        identity.pid, identity.start_time
    )?;
    output.flush()
}

fn write_cleanup_done() -> io::Result<()> {
    let mut output = io::stdout().lock();
    output.write_all(b"METIS_CLEANUP_DONE\n")?;
    output.flush()
}

#[cfg_attr(not(target_os = "linux"), allow(clippy::unnecessary_wraps))]
fn stop_host_and_collect_scopes(
    child: &mut dyn ChildWrapper,
    platform: &dyn RuntimePlatform,
    identity: HostIdentity,
) -> Result<ScopeSnapshot> {
    #[cfg(target_os = "linux")]
    {
        verify_host_identity(platform, identity)?;
        let running = child.try_wait().map_err(Error::RuntimeWait)?.is_none();
        let stopped = running && signal_host(identity.pid, nix::sys::signal::Signal::SIGSTOP)?;
        let units = discover_systemd_scopes(platform, identity);
        let killed = if stopped {
            match verify_host_identity(platform, identity) {
                Ok(()) => signal_host(identity.pid, nix::sys::signal::Signal::SIGKILL).map(|_| ()),
                Err(error) => {
                    // If the PID changed after the first check, do not kill the
                    // replacement process; resume it and leave its scopes alone.
                    let _ = signal_host(identity.pid, nix::sys::signal::Signal::SIGCONT);
                    Err(error)
                }
            }
        } else {
            Ok(())
        };
        match (units, killed) {
            (Ok(units), Ok(())) => Ok(units),
            (Err(error), _) | (_, Err(error)) => Err(error),
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (child, platform, identity);
        Ok(BTreeSet::new())
    }
}

type ScopeSnapshot = BTreeSet<String>;

#[cfg_attr(not(target_os = "linux"), allow(clippy::unnecessary_wraps))]
fn discover_systemd_scopes(
    platform: &dyn RuntimePlatform,
    identity: HostIdentity,
) -> Result<ScopeSnapshot> {
    #[cfg(target_os = "linux")]
    {
        verify_host_identity(platform, identity)?;
        let prefixes = [
            format!("dsh-subprocess-{}-", identity.pid),
            format!("dsh-subprocess-probe-{}-", identity.pid),
            format!("dsh-terminal-{}-", identity.pid),
        ];
        let snapshot = scan_scopes(platform, |unit| {
            prefixes.iter().any(|prefix| {
                unit.strip_prefix(prefix).is_some_and(|suffix| {
                    suffix.strip_suffix(".scope").is_some_and(|name| {
                        name.len() == 12
                            && name.chars().all(|character| character.is_ascii_hexdigit())
                    })
                })
            })
        })?;
        // The Host may have exited before the first check. Verify again after
        // reading /proc so a reused PID cannot add a replacement Host's scopes.
        verify_host_identity(platform, identity)?;
        Ok(snapshot)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (platform, identity);
        Ok(BTreeSet::new())
    }
}

#[cfg_attr(not(target_os = "linux"), allow(clippy::unnecessary_wraps))]
fn cleanup_scopes(platform: &dyn RuntimePlatform, snapshot: &ScopeSnapshot) -> Result<()> {
    #[cfg(target_os = "linux")]
    {
        if snapshot.is_empty() {
            return Ok(());
        }
        let deadline = platform.now() + SCOPE_CLEANUP_TIMEOUT;
        loop {
            // systemd signals the current unit membership, so a fork or PID
            // reuse after discovery cannot turn this into a signal for an
            // unrelated process. Repeat until no member remains in the units.
            let mut kill_args = vec!["--user", "kill", "--kill-whom=all", "--signal=SIGKILL"];
            kill_args.extend(snapshot.iter().map(String::as_str));
            run_systemctl_scope_command(platform, &kill_args)?;
            let remaining = scan_scopes(platform, |unit| snapshot.contains(unit))?;
            if remaining.is_empty() {
                break;
            }
            if platform.now() >= deadline {
                return Err(scope_cleanup_error(format!(
                    "scoped processes are still running after {SCOPE_CLEANUP_TIMEOUT:?}: {remaining:?}"
                )));
            }
            platform.sleep(SCOPE_CLEANUP_POLL);
        }
        let mut stop_args = vec!["--user", "stop"];
        stop_args.extend(snapshot.iter().map(String::as_str));
        run_systemctl_scope_command(platform, &stop_args)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (platform, snapshot);
        Ok(())
    }
}

#[cfg(target_os = "linux")]
fn scan_scopes(
    platform: &dyn RuntimePlatform,
    predicate: impl Fn(&str) -> bool,
) -> Result<ScopeSnapshot> {
    let mut snapshot = ScopeSnapshot::new();
    for path in platform
        .read_dir(Path::new("/proc"))
        .map_err(|error| scope_cleanup_error(format!("read /proc: {error}")))?
    {
        let Some(_pid) = path
            .file_name()
            .and_then(|name| name.to_string_lossy().parse::<u32>().ok())
        else {
            continue;
        };
        let cgroup = match platform.read(&path.join("cgroup")) {
            Ok(cgroup) => cgroup,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(scope_cleanup_error(format!(
                    "read {}: {error}",
                    path.display()
                )));
            }
        };
        let Some(unit) = scope_unit_from_cgroup(&cgroup) else {
            continue;
        };
        if !predicate(unit) {
            continue;
        }
        snapshot.insert(unit.to_owned());
    }
    Ok(snapshot)
}

#[cfg(target_os = "linux")]
fn scope_unit_from_cgroup(cgroup: &[u8]) -> Option<&str> {
    std::str::from_utf8(cgroup)
        .ok()?
        .lines()
        .find_map(|line| line.split_once("::/").map(|(_, path)| path))
        .and_then(|path| path.rsplit('/').next())
        .filter(|unit| unit.strip_suffix(".scope").is_some())
}

#[cfg(target_os = "linux")]
fn scope_missing(output: &Output) -> bool {
    let details = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    details.contains("could not be found")
        || details.contains("not found")
        || details.contains("not loaded")
        || details.contains("NoSuchUnit")
}

#[cfg(target_os = "linux")]
fn process_start_time(platform: &dyn RuntimePlatform, pid: u32) -> Result<u64> {
    let path = PathBuf::from(format!("/proc/{pid}/stat"));
    let stat = platform
        .read(&path)
        .map_err(|error| scope_cleanup_error(format!("read {}: {error}", path.display())))?;
    process_start_time_from_stat(&stat)
        .ok_or_else(|| scope_cleanup_error(format!("parse {}", path.display())))
}

#[cfg(target_os = "linux")]
fn process_start_time_from_stat(stat: &[u8]) -> Option<u64> {
    let stat = String::from_utf8_lossy(stat);
    let end = stat.rfind(')')?;
    stat.get(end + 2..)?
        .split_whitespace()
        .nth(19)?
        .parse()
        .ok()
}

#[cfg(target_os = "linux")]
fn verify_host_identity(platform: &dyn RuntimePlatform, identity: HostIdentity) -> Result<()> {
    let path = PathBuf::from(format!("/proc/{}/stat", identity.pid));
    match platform.read(&path) {
        Ok(stat) => {
            let actual = process_start_time_from_stat(&stat)
                .ok_or_else(|| scope_cleanup_error(format!("parse {}", path.display())))?;
            if actual == identity.start_time {
                Ok(())
            } else {
                Err(scope_cleanup_error(format!(
                    "Host PID {} was reused before scope cleanup",
                    identity.pid
                )))
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(scope_cleanup_error(format!(
            "read {}: {error}",
            path.display()
        ))),
    }
}

#[cfg(target_os = "linux")]
fn signal_host(pid: u32, signal: nix::sys::signal::Signal) -> Result<bool> {
    let pid = i32::try_from(pid)
        .map_err(io::Error::other)
        .map_err(Error::RuntimeKill)?;
    match nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), signal) {
        Ok(()) => Ok(true),
        Err(nix::errno::Errno::ESRCH) => Ok(false),
        Err(error) => Err(Error::RuntimeKill(io::Error::from(error))),
    }
}

#[cfg(target_os = "linux")]
fn run_systemctl(platform: &dyn RuntimePlatform, args: &[&str]) -> Result<Option<Output>> {
    run_systemctl_with_timeout(platform, "systemctl", args, SYSTEMCTL_TIMEOUT)
}

#[cfg(target_os = "linux")]
fn run_systemctl_scope_command(platform: &dyn RuntimePlatform, args: &[&str]) -> Result<()> {
    let output = run_systemctl(platform, args)?.ok_or_else(|| {
        scope_cleanup_error("systemctl is required to release scoped units".to_owned())
    })?;
    if output.status.success() || scope_missing(&output) {
        Ok(())
    } else {
        Err(scope_cleanup_error(format!(
            "systemctl {} failed: {}{}",
            args.join(" "),
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )))
    }
}

#[cfg(target_os = "linux")]
fn spawn_command_output_reader(
    mut reader: impl Read + Send + 'static,
) -> io::Result<JoinHandle<io::Result<Vec<u8>>>> {
    thread::Builder::new()
        .name("systemctl-output".to_owned())
        .spawn(move || {
            let mut output = Vec::new();
            reader.read_to_end(&mut output).map(|_| output)
        })
}

#[cfg(target_os = "linux")]
fn run_systemctl_with_timeout(
    platform: &dyn RuntimePlatform,
    program: &str,
    args: &[&str],
    timeout: Duration,
) -> Result<Option<Output>> {
    let owner = host_identity(platform, std::process::id())?;
    let mut command = Command::new(program);
    command
        .args(args)
        .env("LC_ALL", "C")
        .env(COMMAND_GROUP_OWNER_ENV, command_group_owner_value(owner))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Each command gets its own process group so timeout escalation covers its
    // descendants; kill_detached_command_groups covers watchdog death as well.
    let mut child = match platform.spawn(command, ProcessContainment::OwnedTree) {
        Ok(child) => child,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(scope_cleanup_error(format!("spawn systemctl: {error}")));
        }
    };
    let (Some(stdout), Some(stderr)) = (child.stdout().take(), child.stderr().take()) else {
        let _ = child.start_kill();
        let _ = child.wait();
        return Err(scope_cleanup_error(
            "could not capture systemctl output".to_owned(),
        ));
    };
    let readers: io::Result<Vec<JoinHandle<io::Result<Vec<u8>>>>> = (|| {
        Ok(vec![
            spawn_command_output_reader(stdout)?,
            spawn_command_output_reader(stderr)?,
        ])
    })();
    let mut readers = match readers {
        Ok(readers) => readers,
        Err(error) => {
            let _ = child.start_kill();
            let _ = child.wait();
            return Err(scope_cleanup_error(format!(
                "spawn systemctl output reader: {error}"
            )));
        }
    };

    let deadline = platform.now() + timeout;
    let mut failure = None;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {}
            Err(error) => {
                failure = Some(format!("wait for systemctl: {error}"));
                if let Err(kill_error) = child.start_kill() {
                    return Err(scope_cleanup_error(format!(
                        "{failure:?}; kill systemctl failed: {kill_error}"
                    )));
                }
                break;
            }
        }
        let now = platform.now();
        if now >= deadline {
            failure = Some(format!("systemctl {} exceeded {timeout:?}", args.join(" ")));
            if let Err(kill_error) = child.start_kill() {
                return Err(scope_cleanup_error(format!(
                    "{failure:?}; kill systemctl failed: {kill_error}"
                )));
            }
            break;
        }
        platform.sleep(POLL_INTERVAL.min(deadline - now));
    }
    let wait = child.wait();
    let stdout = readers
        .remove(0)
        .join()
        .map_err(|_| scope_cleanup_error("systemctl stdout reader panicked".to_owned()))?
        .map_err(|error| scope_cleanup_error(format!("read systemctl stdout: {error}")))?;
    let stderr = readers
        .remove(0)
        .join()
        .map_err(|_| scope_cleanup_error("systemctl stderr reader panicked".to_owned()))?
        .map_err(|error| scope_cleanup_error(format!("read systemctl stderr: {error}")))?;
    if let Some(error) = failure {
        return Err(scope_cleanup_error(error));
    }
    let status = wait.map_err(|error| scope_cleanup_error(format!("reap systemctl: {error}")))?;
    Ok(Some(Output {
        status,
        stdout,
        stderr,
    }))
}

#[cfg(target_os = "linux")]
fn scope_cleanup_error(message: String) -> Error {
    Error::RuntimeScopeCleanup(message)
}

/// Drain the watchdog's stdin until the workbench closes it. The pipe carries no
/// commands; EOF is the parent-death signal.
fn read_parent_pipe() -> io::Result<()> {
    io::copy(&mut io::stdin().lock(), &mut io::sink()).map(|_| ())
}

fn is_secret_value_char(byte: u8) -> bool {
    byte.is_ascii_graphic()
        && !matches!(
            byte,
            b'"' | b'\'' | b'`' | b'&' | b';' | b',' | b')' | b']' | b'}' | b'>' | b'<'
        )
}

fn is_url_value_char(byte: u8) -> bool {
    byte.is_ascii_graphic()
        && !matches!(byte, b'"' | b'\'' | b'`' | b')' | b']' | b'}' | b'>' | b'<')
}

fn is_token_boundary_before(bytes: &[u8], index: usize) -> bool {
    index == 0
        || !bytes[index - 1].is_ascii_alphanumeric() && !matches!(bytes[index - 1], b'_' | b'-')
}

fn match_ascii_ci(bytes: &[u8], index: usize, literal: &[u8]) -> bool {
    bytes
        .get(index..index + literal.len())
        .is_some_and(|slice| slice.eq_ignore_ascii_case(literal))
}

fn match_connect_url_secret(bytes: &[u8], index: usize) -> Option<(usize, usize)> {
    if !(match_ascii_ci(bytes, index, b"http://") || match_ascii_ci(bytes, index, b"https://"))
        || !is_token_boundary_before(bytes, index)
    {
        return None;
    }
    let mut end = index;
    while end < bytes.len() && is_url_value_char(bytes[end]) {
        end += 1;
    }
    let url = &bytes[index..end];
    let has_connect_token = url
        .windows(b"/connect?".len())
        .any(|window| window.eq_ignore_ascii_case(b"/connect?"))
        && url
            .windows(b"token=".len())
            .any(|window| window.eq_ignore_ascii_case(b"token="));
    has_connect_token.then_some((index, end))
}

fn match_header_or_bearer_secret(bytes: &[u8], index: usize) -> Option<(usize, usize)> {
    for prefix in [
        b"authorization:".as_slice(),
        b"set-cookie:".as_slice(),
        b"cookie:".as_slice(),
        b"x-api-key:".as_slice(),
        b"api-key:".as_slice(),
    ] {
        if match_ascii_ci(bytes, index, prefix) && is_token_boundary_before(bytes, index) {
            let mut value_start = index + prefix.len();
            while value_start < bytes.len() && matches!(bytes[value_start], b' ' | b'\t') {
                value_start += 1;
            }
            if prefix.eq_ignore_ascii_case(b"authorization:")
                && let Some(span) = match_bearer_token(bytes, value_start)
            {
                return Some(span);
            }
            if matches!(prefix, b"x-api-key:" | b"api-key:") {
                if bytes
                    .get(value_start)
                    .is_some_and(|byte| matches!(byte, b'"' | b'\''))
                {
                    value_start += 1;
                }
                let mut end = value_start;
                while end < bytes.len() && is_secret_value_char(bytes[end]) {
                    end += 1;
                }
                if end > value_start {
                    return Some((value_start, end));
                }
            }
            let mut end = value_start;
            while end < bytes.len() && !matches!(bytes[end], b'\r' | b'\n') {
                end += 1;
            }
            if end > value_start {
                return Some((value_start, end));
            }
        }
    }

    if is_token_boundary_before(bytes, index)
        && let Some(span) = match_bearer_token(bytes, index)
    {
        return Some(span);
    }
    None
}

fn match_bearer_token(bytes: &[u8], index: usize) -> Option<(usize, usize)> {
    if !match_ascii_ci(bytes, index, b"bearer") {
        return None;
    }
    let after_bearer = index + b"bearer".len();
    if !bytes
        .get(after_bearer)
        .is_some_and(|byte| matches!(byte, b' ' | b'\t'))
    {
        return None;
    }
    let mut token_start = after_bearer;
    while token_start < bytes.len() && matches!(bytes[token_start], b' ' | b'\t') {
        token_start += 1;
    }
    let mut end = token_start;
    while end < bytes.len() && is_secret_value_char(bytes[end]) {
        end += 1;
    }
    (end > token_start).then_some((token_start, end))
}

fn match_kv_value_after_key(
    bytes: &[u8],
    key_end: usize,
    url_value: bool,
) -> Option<(usize, usize)> {
    let mut cursor = key_end;
    if cursor < bytes.len() && matches!(bytes[cursor], b'"' | b'\'') {
        cursor += 1;
    }
    while cursor < bytes.len() && matches!(bytes[cursor], b' ' | b'\t') {
        cursor += 1;
    }
    if cursor >= bytes.len() || !matches!(bytes[cursor], b'=' | b':') {
        return None;
    }
    cursor += 1;
    while cursor < bytes.len() && matches!(bytes[cursor], b' ' | b'\t') {
        cursor += 1;
    }
    if cursor < bytes.len() && matches!(bytes[cursor], b'"' | b'\'') {
        cursor += 1;
    }
    let value_start = cursor;
    let mut end = value_start;
    while end < bytes.len()
        && (if url_value {
            is_url_value_char(bytes[end])
        } else {
            is_secret_value_char(bytes[end])
        })
    {
        end += 1;
    }
    (end > value_start).then_some((value_start, end))
}

fn match_kv_or_env_secret(bytes: &[u8], index: usize) -> Option<(usize, usize)> {
    for key in [
        b"authurl".as_slice(),
        b"auth_url".as_slice(),
        b"auth-url".as_slice(),
        b"token".as_slice(),
        b"api_key".as_slice(),
        b"apikey".as_slice(),
        b"api-key".as_slice(),
        b"x-api-key".as_slice(),
        b"x_api_key".as_slice(),
        b"secret".as_slice(),
        b"password".as_slice(),
    ] {
        if match_ascii_ci(bytes, index, key)
            && is_token_boundary_before(bytes, index)
            && let Some(span) =
                match_kv_value_after_key(bytes, index + key.len(), key.starts_with(b"auth"))
        {
            return Some(span);
        }
    }

    if bytes[index].is_ascii_alphabetic() && is_token_boundary_before(bytes, index) {
        let mut name_end = index;
        while name_end < bytes.len()
            && (bytes[name_end].is_ascii_alphanumeric() || matches!(bytes[name_end], b'_' | b'-'))
        {
            name_end += 1;
        }
        let name = &bytes[index..name_end];
        let secret_key = [
            b"_api_key".as_slice(),
            b"-api-key".as_slice(),
            b"_token".as_slice(),
            b"-token".as_slice(),
            b"_secret".as_slice(),
            b"-secret".as_slice(),
        ]
        .iter()
        .any(|suffix| {
            name.len() > suffix.len()
                && name[name.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
        });
        if secret_key && let Some(span) = match_kv_value_after_key(bytes, name_end, false) {
            return Some(span);
        }
    }
    None
}

fn match_api_key_prefix(bytes: &[u8], index: usize) -> Option<(usize, usize)> {
    if !match_ascii_ci(bytes, index, b"sk-") || !is_token_boundary_before(bytes, index) {
        return None;
    }
    let mut end = index + 3;
    while end < bytes.len()
        && (bytes[end].is_ascii_alphanumeric() || matches!(bytes[end], b'-' | b'_'))
    {
        end += 1;
    }
    (end - index >= 12).then_some((index, end))
}

fn match_secret_span(text: &str, index: usize) -> Option<(usize, usize)> {
    let bytes = text.as_bytes();
    match_connect_url_secret(bytes, index)
        .or_else(|| match_header_or_bearer_secret(bytes, index))
        .or_else(|| match_kv_or_env_secret(bytes, index))
        .or_else(|| match_api_key_prefix(bytes, index))
}

/// Scrub launch URLs, session tokens, cookies, bearer headers, and API keys
/// from captured Host stdout/stderr and remote error diagnostics.
pub(crate) fn redact_diagnostics(input: &str) -> String {
    let mut output = String::with_capacity(input.len());
    let mut cursor = 0;
    let mut scan = 0;
    while scan < input.len() {
        if let Some((secret_start, secret_end)) = match_secret_span(input, scan) {
            output.push_str(&input[cursor..secret_start]);
            output.push_str("[redacted]");
            cursor = secret_end;
            scan = secret_end;
            continue;
        }
        let ch = input[scan..].chars().next().expect("valid UTF-8 char");
        scan += ch.len_utf8();
    }
    output.push_str(&input[cursor..]);
    output
}

fn push_output(output: &mut String, chunk: &[u8]) {
    let text = String::from_utf8_lossy(chunk);
    let redacted = redact_diagnostics(&text);
    output.push_str(&redacted);
    if output.len() > MAX_OUTPUT_BYTES {
        let mut remove = output.len() - MAX_OUTPUT_BYTES;
        while !output.is_char_boundary(remove) {
            remove += 1;
        }
        output.drain(..remove);
    }
}

fn spawn_output_reader<T>(
    reader: T,
    output: Arc<Mutex<String>>,
    name: &'static str,
) -> io::Result<JoinHandle<()>>
where
    T: Read + Send + 'static,
{
    thread::Builder::new().name(name.to_owned()).spawn(move || {
        let mut reader = BufReader::new(reader);
        loop {
            let mut line = Vec::new();
            let read = reader
                .by_ref()
                .take((MAX_OUTPUT_BYTES + 1) as u64)
                .read_until(b'\n', &mut line);
            match read {
                Ok(0) => return,
                Ok(_) if line.len() > MAX_OUTPUT_BYTES && !line.ends_with(b"\n") => {
                    push_output(&mut lock_output(&output), &line);
                    if drain_host_line(&mut reader).is_err() {
                        return;
                    }
                }
                Ok(_) => {
                    push_output(&mut lock_output(&output), &line);
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(_) => return,
            }
        }
    })
}

fn lock_output(output: &Mutex<String>) -> MutexGuard<'_, String> {
    output
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn valid_host_web_url(url: &str) -> bool {
    url.strip_prefix("http://127.0.0.1:")
        .or_else(|| url.strip_prefix("http://[::1]:"))
        .and_then(|rest| rest.strip_suffix('/'))
        .is_some_and(|port| {
            !port.is_empty()
                && port.bytes().all(|byte| byte.is_ascii_digit())
                && port.parse::<u16>().is_ok_and(|port| port > 0)
        })
}

/// The callers scan one bounded output line for a short fixed marker, so a
/// direct scan is simpler than a substring-search state machine.
fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

fn parse_host_control_line(line: &[u8]) -> Option<std::result::Result<HostControl, String>> {
    let line = String::from_utf8_lossy(line);
    let line = line.trim_end_matches(['\r', '\n']);
    if let Some(fields) = line.strip_prefix("METIS_HOST_PID\t") {
        let mut fields = fields.split('\t');
        let pid = fields.next().and_then(|value| value.parse::<u32>().ok());
        let start_time = fields.next().and_then(|value| value.parse::<u64>().ok());
        let valid =
            fields.next().is_none() && pid.is_some_and(|pid| pid > 0) && start_time.is_some();
        if !valid {
            return Some(Err("the Host sent an invalid identity event".to_owned()));
        }
        return Some(Ok(HostControl::HostIdentity(HostIdentity {
            pid: pid.expect("PID was validated above"),
            start_time: start_time.expect("start time was validated above"),
        })));
    }
    if line == "METIS_CLEANUP_DONE" {
        return Some(Ok(HostControl::CleanupDone));
    }
    if !line.starts_with("METIS_READY\t") {
        return line
            .contains("METIS_READY")
            .then(|| Err("the Host interleaved control and diagnostic output".to_owned()));
    }
    let mut fields = line["METIS_READY\t".len()..].split('\t');
    let web_url = fields.next().expect("ready URL field");
    let auth_url = fields.next().unwrap_or_default();
    let protocol = fields.next().and_then(|value| value.parse::<u32>().ok());
    let auth_prefix = format!("{web_url}connect?token=");
    let token = auth_url.strip_prefix(&auth_prefix).unwrap_or_default();
    let valid = fields.next().is_none()
        && protocol == Some(SUPPORTED_HOST_PROTOCOL)
        && valid_host_web_url(web_url)
        && !token.is_empty()
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
    if !valid {
        return Some(Err("the Host sent an invalid ready event".to_owned()));
    }
    Some(Ok(HostControl::Ready(HostReady {
        web_url: web_url.to_owned(),
        auth_url: auth_url.to_owned(),
        protocol: protocol.expect("protocol was validated above"),
    })))
}

fn drain_host_line(reader: &mut impl BufRead) -> io::Result<()> {
    loop {
        let (consumed, finished) = {
            let buffer = reader.fill_buf()?;
            if buffer.is_empty() {
                return Ok(());
            }
            match buffer.iter().position(|byte| *byte == b'\n') {
                Some(position) => (position + 1, true),
                None => (buffer.len(), false),
            }
        };
        reader.consume(consumed);
        if finished {
            return Ok(());
        }
    }
}

fn spawn_host_reader<T>(
    reader: T,
    output: Arc<Mutex<String>>,
    name: &'static str,
    events: mpsc::SyncSender<std::result::Result<HostControl, String>>,
) -> io::Result<JoinHandle<()>>
where
    T: Read + Send + 'static,
{
    thread::Builder::new().name(name.to_owned()).spawn(move || {
        let mut reader = BufReader::new(reader);
        loop {
            let mut line = Vec::new();
            // The Take limit bounds one line for this call only; bytes after a
            // newline stay in the BufReader for the next iteration.
            let read = reader
                .by_ref()
                .take((MAX_OUTPUT_BYTES + 1) as u64)
                .read_until(b'\n', &mut line);
            match read {
                Ok(0) => return,
                Ok(_) if line.len() > MAX_OUTPUT_BYTES && !line.ends_with(b"\n") => {
                    if contains_bytes(&line, b"METIS_READY") {
                        let _ = events
                            .try_send(Err("the Host exceeded the control-line limit".to_owned()));
                    } else {
                        push_output(&mut lock_output(&output), &line);
                    }
                    if drain_host_line(&mut reader).is_err() {
                        return;
                    }
                }
                Ok(_) => match parse_host_control_line(&line) {
                    Some(event) => {
                        let _ = events.try_send(event);
                    }
                    None => push_output(&mut lock_output(&output), &line),
                },
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(_) => return,
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug)]
    struct StartupTestChild {
        inner: Box<dyn ChildWrapper>,
        fail_kill: Arc<AtomicBool>,
        kill_attempts: Arc<std::sync::atomic::AtomicUsize>,
        wait_attempts: Arc<std::sync::atomic::AtomicUsize>,
    }

    impl ChildWrapper for StartupTestChild {
        fn inner(&self) -> &dyn ChildWrapper {
            self.inner.as_ref()
        }

        fn inner_mut(&mut self) -> &mut dyn ChildWrapper {
            self.inner.as_mut()
        }

        fn into_inner(self: Box<Self>) -> Box<dyn ChildWrapper> {
            self.inner
        }

        fn start_kill(&mut self) -> io::Result<()> {
            self.kill_attempts.fetch_add(1, Ordering::AcqRel);
            if self.fail_kill.swap(false, Ordering::AcqRel) {
                return Err(io::Error::other("injected startup cleanup kill failure"));
            }
            self.inner.start_kill()
        }

        fn wait(&mut self) -> io::Result<ExitStatus> {
            self.wait_attempts.fetch_add(1, Ordering::AcqRel);
            self.inner.wait()
        }
    }

    struct StartupTestPlatform {
        fail_kill: Arc<AtomicBool>,
        missing_stdout: bool,
        kill_attempts: Arc<std::sync::atomic::AtomicUsize>,
        wait_attempts: Arc<std::sync::atomic::AtomicUsize>,
        #[cfg(target_os = "linux")]
        fail_identity: bool,
    }

    impl StartupTestPlatform {
        fn new(missing_stdout: bool) -> Self {
            Self {
                fail_kill: Arc::new(AtomicBool::new(true)),
                missing_stdout,
                kill_attempts: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                wait_attempts: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                #[cfg(target_os = "linux")]
                fail_identity: false,
            }
        }

        fn config() -> DshRuntimeConfig {
            DshRuntimeConfig {
                metis_executable: PathBuf::from("unused"),
                node_executable: PathBuf::from("unused"),
                host_entrypoint: PathBuf::from("unused"),
                home: PathBuf::from("unused-startup-home"),
                startup_timeout: Duration::from_millis(1),
                shutdown_timeout: Duration::ZERO,
            }
        }

        fn assert_cleanup_retried(&self) {
            assert_eq!(self.kill_attempts.load(Ordering::Acquire), 2);
            assert_eq!(self.wait_attempts.load(Ordering::Acquire), 1);
        }
    }

    impl RuntimePlatform for StartupTestPlatform {
        fn now(&self) -> Instant {
            Instant::now()
        }

        fn sleep(&self, duration: Duration) {
            thread::sleep(duration);
        }

        fn create_dir_all(&self, _path: &Path) -> io::Result<()> {
            Ok(())
        }

        fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
            #[cfg(target_os = "linux")]
            if self.fail_identity && path.starts_with("/proc") {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "injected Host identity failure",
                ));
            }
            std::fs::read(path)
        }

        fn read_dir(&self, path: &Path) -> io::Result<Vec<PathBuf>> {
            SystemPlatform.read_dir(path)
        }

        fn write(&self, path: &Path, contents: &[u8]) -> io::Result<()> {
            SystemPlatform.write(path, contents)
        }

        fn remove_file(&self, path: &Path) -> io::Result<()> {
            SystemPlatform.remove_file(path)
        }

        fn bind_control(&self) -> io::Result<TcpListener> {
            SystemPlatform.bind_control()
        }

        fn connect_control(&self, address: SocketAddr, timeout: Duration) -> io::Result<TcpStream> {
            SystemPlatform.connect_control(address, timeout)
        }

        fn spawn(
            &self,
            _command: Command,
            containment: ProcessContainment,
        ) -> io::Result<Box<dyn ChildWrapper>> {
            let mut command = Command::new("node");
            command
                .args([
                    "-e",
                    "process.stdin.on('end', () => {}); process.stdin.resume(); setInterval(() => {}, 1000);",
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            let mut child = SystemPlatform.spawn(command, containment)?;
            if self.missing_stdout {
                child.stdout().take();
            }
            Ok(Box::new(StartupTestChild {
                inner: child,
                fail_kill: Arc::clone(&self.fail_kill),
                kill_attempts: Arc::clone(&self.kill_attempts),
                wait_attempts: Arc::clone(&self.wait_attempts),
            }))
        }
    }

    #[test]
    fn output_capture_and_cleanup_failures_retain_the_startup_guard() {
        let platform = Arc::new(StartupTestPlatform::new(true));
        let failure = DshSupervisor::new(platform.clone())
            .start_detailed(&StartupTestPlatform::config())
            .err()
            .expect("missing stdout fails startup");
        assert!(matches!(&failure.error, Error::RuntimeOutputCapture));
        assert!(failure.cleanup_failed());
        drop(failure);
        platform.assert_cleanup_retried();
    }

    #[test]
    fn reader_and_cleanup_failures_retain_the_startup_guard() {
        for failed_reader in 0..=1 {
            let platform = Arc::new(StartupTestPlatform::new(false));
            let failure = DshSupervisor::new(platform.clone())
                .start_detailed_with_reader_hook(&StartupTestPlatform::config(), |reader| {
                    if reader == failed_reader {
                        Err(io::Error::other("injected reader creation failure"))
                    } else {
                        Ok(())
                    }
                })
                .err()
                .expect("reader creation failure fails startup");
            assert!(matches!(&failure.error, Error::RuntimeOutputCapture));
            assert!(failure.cleanup_failed());
            drop(failure);
            platform.assert_cleanup_retried();
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn identity_and_cleanup_failures_retain_the_startup_guard() {
        let mut platform = StartupTestPlatform::new(false);
        platform.fail_identity = true;
        let platform = Arc::new(platform);
        let failure = DshSupervisor::new(platform.clone())
            .start_detailed(&StartupTestPlatform::config())
            .err()
            .expect("Host identity failure fails startup");
        assert!(matches!(&failure.error, Error::RuntimeScopeCleanup(_)));
        assert!(failure.cleanup_failed());
        drop(failure);
        platform.assert_cleanup_retried();
    }

    #[test]
    fn cleanup_subscription_check_and_register_cannot_straddle_notify() {
        use std::sync::Barrier;

        let cleanup = Arc::new(Mutex::new(CleanupState::default()));
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let notify_started = Arc::new(Barrier::new(2));
        let (delivered, receiver) = mpsc::channel();
        let subscriber = {
            let cleanup = Arc::clone(&cleanup);
            let entered = Arc::clone(&entered);
            let release = Arc::clone(&release);
            thread::spawn(move || {
                subscribe_cleanup_state(
                    &cleanup,
                    move || delivered.send(()).expect("deliver cleanup callback"),
                    move || {
                        entered.wait();
                        release.wait();
                    },
                );
            })
        };
        entered.wait();
        let notifier = {
            let cleanup = Arc::clone(&cleanup);
            let notify_started = Arc::clone(&notify_started);
            thread::spawn(move || {
                notify_started.wait();
                notify_cleanup_state(&cleanup);
            })
        };
        notify_started.wait();
        release.wait();
        receiver
            .recv_timeout(Duration::from_secs(1))
            .expect("notify after the pre-registration check still delivers");
        subscriber.join().expect("join subscriber");
        notifier.join().expect("join notifier");
    }

    #[test]
    fn cleanup_callbacks_run_outside_the_state_lock_and_can_reenter() {
        let cleanup = Arc::new(Mutex::new(CleanupState::default()));
        let (first, first_received) = mpsc::channel();
        let (second, second_received) = mpsc::channel();
        subscribe_cleanup_state(
            &cleanup,
            {
                let cleanup = Arc::clone(&cleanup);
                move || {
                    first.send(()).expect("first callback runs");
                    subscribe_cleanup_state(
                        &cleanup,
                        move || second.send(()).expect("reentrant callback runs"),
                        || {},
                    );
                }
            },
            || {},
        );
        notify_cleanup_state(&cleanup);
        first_received
            .recv_timeout(Duration::from_secs(1))
            .expect("first callback completion");
        second_received
            .recv_timeout(Duration::from_secs(1))
            .expect("reentrant callback completion");
    }

    #[cfg(target_os = "linux")]
    const COMMAND_GROUP_FIXTURE_ENV: &str = "METIS_TEST_COMMAND_GROUP_FIXTURE";

    #[cfg(target_os = "linux")]
    struct OwnerGuard(std::process::Child);

    #[cfg(target_os = "linux")]
    impl Drop for OwnerGuard {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    #[cfg(target_os = "linux")]
    struct GroupGuard(i32);

    #[cfg(target_os = "linux")]
    impl Drop for GroupGuard {
        fn drop(&mut self) {
            let _ = kill_command_group(self.0);
        }
    }

    #[cfg(target_os = "linux")]
    fn find_command_group(marker: &str) -> Option<(u32, i32, i32)> {
        std::fs::read_dir("/proc")
            .ok()?
            .filter_map(std::result::Result::ok)
            .find_map(|entry| {
                let path = entry.path();
                let environment = std::fs::read(path.join("environ")).ok()?;
                if !environment
                    .split(|byte| *byte == 0)
                    .any(|entry| entry == marker.as_bytes())
                {
                    return None;
                }
                let stat = std::fs::read(path.join("stat")).ok()?;
                let (parent, group) = process_relation_from_stat(&stat)?;
                let pid = path.file_name()?.to_string_lossy().parse::<u32>().ok()?;
                Some((pid, parent, group))
            })
    }

    #[test]
    fn output_buffer_discards_old_bytes_without_splitting_utf8() {
        let mut output = String::new();
        push_output(&mut output, "汉".repeat(MAX_OUTPUT_BYTES).as_bytes());
        assert!(output.len() <= MAX_OUTPUT_BYTES);
        assert!(output.chars().all(|character| character == '汉'));
    }

    #[test]
    fn forwarder_drains_input_after_the_output_sink_closes() {
        struct BrokenWriter;
        impl Write for BrokenWriter {
            fn write(&mut self, _buffer: &[u8]) -> io::Result<usize> {
                Err(io::ErrorKind::BrokenPipe.into())
            }

            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let mut input = io::Cursor::new(vec![b'x'; 4 * 8192]);
        forward_output(&mut input, BrokenWriter);
        assert_eq!(input.position(), input.get_ref().len() as u64);
    }

    fn read_host_output(input: Vec<u8>) -> (String, Vec<std::result::Result<HostControl, String>>) {
        let output = Arc::new(Mutex::new(String::new()));
        let (events, receiver) = mpsc::sync_channel(4);
        let reader = spawn_host_reader(
            io::Cursor::new(input),
            Arc::clone(&output),
            "test-host-stdout",
            events,
        )
        .expect("spawn Host reader");
        reader.join().expect("join Host reader");
        let events = receiver.iter().collect();
        (lock_output(&output).clone(), events)
    }

    #[test]
    fn host_ready_requires_paired_loopback_urls() {
        let token = "test-token";
        let web_url = "http://127.0.0.1:1234/";
        let auth_url = format!("{web_url}connect?token={token}");
        let event =
            parse_host_control_line(format!("METIS_READY\t{web_url}\t{auth_url}\t1\n").as_bytes())
                .expect("control line")
                .expect("valid ready event");
        let HostControl::Ready(event) = event else {
            panic!("expected Host ready event")
        };
        assert_eq!(event.web_url, web_url);
        assert_eq!(event.auth_url, auth_url);
        assert_eq!(event.protocol, 1);

        for (web_url, auth_url) in [
            (
                "http://127.0.0.1:1234@evil.example/",
                format!("http://127.0.0.1:1234@evil.example/connect?token={token}"),
            ),
            (
                "http://127.0.0.1:0/",
                format!("{web_url}connect?token={token}"),
            ),
            (
                "http://127.0.0.1:not-a-port/",
                format!("{web_url}connect?token={token}"),
            ),
            (
                "http://example.com:1234/",
                format!("http://example.com:1234/connect?token={token}"),
            ),
            (
                "http://[::2]:1234/",
                format!("http://[::2]:1234/connect?token={token}"),
            ),
            (web_url, format!("{auth_url}&unexpected=true")),
        ] {
            assert!(
                parse_host_control_line(
                    format!("METIS_READY\t{web_url}\t{auth_url}\t1\n").as_bytes()
                )
                .expect("control line")
                .is_err(),
                "accepted invalid pair: {web_url} {auth_url}"
            );
        }

        // IPv6 loopback [::1] must also be accepted as a paired loopback URL.
        let ipv6_web_url = "http://[::1]:1234/";
        let ipv6_auth_url = format!("{ipv6_web_url}connect?token={token}");
        let ipv6_event = parse_host_control_line(
            format!("METIS_READY\t{ipv6_web_url}\t{ipv6_auth_url}\t1\n").as_bytes(),
        )
        .expect("ipv6 control line")
        .expect("valid ipv6 ready event");
        let HostControl::Ready(ipv6_event) = ipv6_event else {
            panic!("expected IPv6 Host ready event")
        };
        assert_eq!(ipv6_event.web_url, ipv6_web_url);
        assert_eq!(ipv6_event.auth_url, ipv6_auth_url);
    }

    #[test]
    fn host_ready_requires_an_explicit_supported_protocol() {
        let web_url = "http://127.0.0.1:1234/";
        let auth_url = format!("{web_url}connect?token=test-token");
        let prefix = format!("METIS_READY\t{web_url}\t{auth_url}");
        for protocol in [
            None,
            Some(""),
            Some("one"),
            Some("1.5"),
            Some("0"),
            Some("2"),
        ] {
            let line = match protocol {
                Some(protocol) => format!("{prefix}\t{protocol}"),
                None => prefix.clone(),
            };
            assert!(
                parse_host_control_line(line.as_bytes())
                    .expect("control line")
                    .is_err(),
                "accepted invalid protocol: {protocol:?}"
            );
        }
    }

    #[test]
    fn host_reader_preserves_identity_ready_and_cleanup_events() {
        let web_url = "http://127.0.0.1:1234/";
        let input = format!(
            "METIS_HOST_PID\t123\t456\nMETIS_READY\t{web_url}\t{web_url}connect?token=test-token\t1\nMETIS_CLEANUP_DONE\n"
        );
        let (_, events) = read_host_output(input.into_bytes());
        assert_eq!(events.len(), 3);
        assert!(matches!(
            events[0],
            Ok(HostControl::HostIdentity(HostIdentity {
                pid: 123,
                start_time: 456,
            }))
        ));
        assert!(matches!(events[1], Ok(HostControl::Ready(_))));
        assert!(matches!(events[2], Ok(HostControl::CleanupDone)));
    }

    #[test]
    fn host_reader_bounds_unterminated_output() {
        let (output, events) = read_host_output(vec![b'x'; MAX_OUTPUT_BYTES * 3]);
        assert!(output.len() <= MAX_OUTPUT_BYTES);
        assert!(events.is_empty());
    }

    #[test]
    fn host_reader_redacts_interleaved_ready_credentials() {
        let token = "A".repeat(43);
        let web_url = "http://127.0.0.1:1234/";
        let input =
            format!("unfinished logMETIS_READY\t{web_url}\t{web_url}connect?token={token}\t1\n");
        let (output, events) = read_host_output(input.into_bytes());
        assert!(!output.contains(&token));
        assert!(events.first().is_some_and(std::result::Result::is_err));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn detached_command_groups_are_killed_when_owner_dies() {
        use std::os::unix::fs::PermissionsExt as _;

        if let Some(path) = std::env::var_os(COMMAND_GROUP_FIXTURE_ENV) {
            let path = PathBuf::from(path);
            let _ = run_systemctl_with_timeout(
                &SystemPlatform,
                path.to_str().expect("UTF-8 command fixture path"),
                &[],
                Duration::from_secs(30),
            );
            return;
        }

        let path = std::env::temp_dir().join(format!(
            "metis-systemctl-owner-death-{}",
            std::process::id()
        ));
        std::fs::write(&path, "#!/bin/sh\nsleep 30\n").expect("write hanging command fixture");
        let mut permissions = std::fs::metadata(&path)
            .expect("read command fixture metadata")
            .permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&path, permissions).expect("make command fixture executable");

        let mut owner = OwnerGuard(
            Command::new(std::env::current_exe().expect("current test executable"))
                .args([
                    "runtime::tests::detached_command_groups_are_killed_when_owner_dies",
                    "--exact",
                ])
                .env(COMMAND_GROUP_FIXTURE_ENV, &path)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::inherit())
                .spawn()
                .expect("spawn command owner"),
        );
        let identity = host_identity(&SystemPlatform, owner.0.id()).expect("read owner identity");
        let marker = format!(
            "{COMMAND_GROUP_OWNER_ENV}={}",
            command_group_owner_value(identity)
        );

        let mut observed = None;
        for attempt in 0..200 {
            observed = find_command_group(&marker);
            if observed.is_some() {
                break;
            }
            assert!(attempt < 199, "command fixture did not start in time");
            thread::sleep(Duration::from_millis(10));
        }
        let (_, _, group) = observed.expect("command fixture was observed");
        let _group_cleanup = GroupGuard(group);

        let started = Instant::now();
        owner.0.kill().expect("kill the command owner");
        owner.0.wait().expect("reap the command owner");
        let (_, parent, _) =
            find_command_group(&marker).expect("orphaned command must remain running");
        assert_ne!(
            parent,
            i32::try_from(identity.pid).expect("owner PID fits in i32"),
            "owner death must re-parent the command before cleanup"
        );
        kill_detached_command_groups(identity).expect("kill the orphaned command group");
        for attempt in 0..200 {
            if find_command_group(&marker).is_none() {
                break;
            }
            assert!(attempt < 199, "orphaned command group did not stop");
            thread::sleep(Duration::from_millis(10));
        }
        assert!(
            find_command_group(&marker).is_none(),
            "orphaned command must be gone"
        );
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "owner cleanup must not wait for the command's 30-second sleep"
        );
        std::fs::remove_file(path).expect("remove hanging command fixture");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn missing_command_group_is_already_stopped() {
        use std::os::unix::process::CommandExt as _;

        let mut child = Command::new("sleep")
            .arg("30")
            .process_group(0)
            .spawn()
            .expect("spawn command group");
        let group = i32::try_from(child.id()).expect("child PID fits in i32");
        child.kill().expect("kill command group leader");
        child.wait().expect("reap command group leader");
        kill_command_group(group).expect("an exited command group needs no further cleanup");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn scope_cleanup_failure_keeps_retry_state() {
        let identity = HostIdentity {
            pid: 1,
            start_time: 0,
        };
        let (_events, receiver) = mpsc::channel();
        let mut runtime = DshRuntime {
            id: 0,
            web_url: None,
            auth_url: None,
            protocol: None,
            output: Arc::new(Mutex::new(String::new())),
            process: Arc::new(Mutex::new(RuntimeProcess {
                watchdog_identity: identity,
                host_identity: Some(identity),
                pending_scope_cleanup: Some(PendingScopeCleanup {
                    identity,
                    units: None,
                }),
                watchdog_cleanup_done: false,
                child: None,
                readers: Vec::new(),
                events: receiver,
                platform: Arc::new(SystemPlatform),
                shutdown_timeout: Duration::ZERO,
                exit_status: None,
                watchdog_reaped: false,
                cleanup_complete: false,
            })),
            platform: Arc::new(SystemPlatform),
            shutdown_timeout: Duration::ZERO,
            monitor: None,
            cleanup: Arc::new(Mutex::new(CleanupState::default())),
            control_address: None,
            stop_requested: Arc::new(AtomicBool::new(false)),
        };

        runtime
            .shutdown()
            .expect_err("the mismatched Host start time must fail discovery");
        assert!(
            lock_shared(&runtime.process)
                .pending_scope_cleanup
                .is_some()
        );
        lock_shared(&runtime.process)
            .pending_scope_cleanup
            .as_mut()
            .expect("retry state remains present")
            .units = Some(BTreeSet::new());
        runtime.shutdown().expect("retry with no remaining scopes");
        assert!(
            lock_shared(&runtime.process)
                .pending_scope_cleanup
                .is_none()
        );
        runtime
            .shutdown()
            .expect("an already-clean runtime is idempotent");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn systemctl_timeout_kills_the_command_group() {
        use std::os::unix::fs::PermissionsExt as _;

        let path =
            std::env::temp_dir().join(format!("metis-systemctl-timeout-{}", std::process::id()));
        std::fs::write(&path, "#!/bin/sh\nsleep 30\n").expect("write hanging systemctl fixture");
        let mut permissions = std::fs::metadata(&path)
            .expect("read systemctl fixture metadata")
            .permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&path, permissions).expect("make systemctl fixture executable");

        let started = Instant::now();
        let error = run_systemctl_with_timeout(
            &SystemPlatform,
            path.to_str().expect("UTF-8 systemctl fixture path"),
            &[],
            Duration::from_millis(50),
        )
        .expect_err("hanging systemctl must time out");
        assert!(matches!(error, Error::RuntimeScopeCleanup(_)));
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "timeout must not wait for the fixture's own 30-second sleep"
        );
        std::fs::remove_file(path).expect("remove hanging systemctl fixture");
    }

    #[test]
    fn host_security_output_readers_redact_secrets_in_stdout_and_stderr() {
        let launch_secret = "launchSecretToken123456";
        let kv_secret = "kvSecretToken123456";
        let bearer_secret = "bearerSecretToken123456";
        let cookie_secret = "cookieSecretValue123456";
        let set_cookie_secret = "setCookieSecretValue123456";
        let api_key = "sk-metisTestSecretKey1234567890";
        let env_secret = "envApiKeySecret123456";
        let payload = format!(
            "diagnostic start\n\
             authUrl=http://127.0.0.1:4321/connect?token={launch_secret}\n\
             query token={kv_secret}&ok=1\n\
             Authorization: Bearer {bearer_secret}\n\
             Cookie: dsh_session={cookie_secret}\n\
             Set-Cookie: dsh_session={set_cookie_secret}; HttpOnly\n\
             provider key {api_key} DEEPSEEK_API_KEY={env_secret}\n\
             diagnostic end\n"
        );

        // Captured stderr via spawn_output_reader.
        let stderr_buf = Arc::new(Mutex::new(String::new()));
        let stderr_reader = spawn_output_reader(
            io::Cursor::new(payload.as_bytes().to_vec()),
            Arc::clone(&stderr_buf),
            "test-host-stderr",
        )
        .expect("spawn stderr reader");
        stderr_reader.join().expect("join stderr reader");
        let stderr_text = lock_output(&stderr_buf).clone();

        // Captured non-METIS_READY stdout via spawn_host_reader.
        let (stdout_text, events) = read_host_output(payload.into_bytes());
        assert!(events.is_empty());

        for captured in [&stderr_text, &stdout_text] {
            assert!(captured.contains("diagnostic start"), "{captured}");
            assert!(captured.contains("diagnostic end"), "{captured}");
            assert!(captured.contains("[redacted]"), "{captured}");
            for secret in [
                launch_secret,
                kv_secret,
                bearer_secret,
                cookie_secret,
                set_cookie_secret,
                api_key,
                env_secret,
            ] {
                assert!(
                    !captured.contains(secret),
                    "secret `{secret}` leaked into captured output: {captured}"
                );
            }
        }
    }

    #[test]
    fn host_security_redact_diagnostics_covers_headers_tab_bearer_and_serialized_keys() {
        let x_api_key = "opaqueHeaderXApiKey123";
        let api_key_header = "opaqueHeaderApiKey456";
        let tab_bearer = "opaqueTabBearerToken789";
        let auth_tab_bearer = "opaqueAuthTabBearer012";
        let json_access_token = "opaqueJsonAccessToken345";
        let json_env_key = "opaqueJsonDeepseekKey678";
        let json_client_secret = "opaqueJsonClientSecret901";
        let yaml_api_key = "opaqueYamlApiKey234";
        let input = format!(
            "x-api-key: {x_api_key}\n\
             api-key: {api_key_header}\n\
             Bearer\t{tab_bearer}\n\
             Authorization: Bearer\t{auth_tab_bearer}\n\
             {{\"access_token\": \"{json_access_token}\", \"DEEPSEEK_API_KEY\": \"{json_env_key}\", \"client_secret\": \"{json_client_secret}\"}}\n\
             api_key: {yaml_api_key}\n\
             benign_field: keep-visible\n"
        );
        let redacted = redact_diagnostics(&input);
        assert!(
            redacted.contains("benign_field: keep-visible"),
            "{redacted}"
        );
        for secret in [
            x_api_key,
            api_key_header,
            tab_bearer,
            auth_tab_bearer,
            json_access_token,
            json_env_key,
            json_client_secret,
            yaml_api_key,
        ] {
            assert!(
                !redacted.contains(secret),
                "secret `{secret}` leaked into redacted diagnostics: {redacted}"
            );
        }
    }

    #[test]
    fn host_security_control_channel_rejects_unauthenticated_and_wrong_identity_stops() {
        let identity = ControlIdentity {
            home: PathBuf::from("/tmp/metis-control-test/host"),
            host_pid: 4242,
            watchdog_pid: 7777,
            auth_url: "http://127.0.0.1:4321/connect?token=expected-stop-token".to_owned(),
        };
        let send = |payload: Vec<u8>| -> (bool, Vec<u8>) {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind control listener");
            let address = listener.local_addr().expect("control listener address");
            let client = thread::spawn(move || {
                let mut stream = TcpStream::connect(address).expect("connect control listener");
                stream.write_all(&payload).expect("send control payload");
                stream.flush().expect("flush control payload");
                let mut reply = Vec::new();
                stream.read_to_end(&mut reply).expect("read control reply");
                reply
            });
            let (server, _) = listener.accept().expect("accept control connection");
            let accepted = handle_control_connection(server, &identity);
            let reply = client.join().expect("join control client");
            (accepted, reply)
        };

        for bad_request in [
            b"METIS_STOP\n".to_vec(),
            control_request(
                &PathBuf::from("/tmp/other/host"),
                identity.host_pid,
                identity.watchdog_pid,
                &identity.auth_url,
            ),
            control_request(
                &identity.home,
                identity.host_pid + 1,
                identity.watchdog_pid,
                &identity.auth_url,
            ),
            control_request(
                &identity.home,
                identity.host_pid,
                identity.watchdog_pid + 1,
                &identity.auth_url,
            ),
            control_request(
                &identity.home,
                identity.host_pid,
                identity.watchdog_pid,
                "http://127.0.0.1:4321/connect?token=forged-stop-token",
            ),
        ] {
            let (accepted, reply) = send(bad_request);
            assert!(!accepted);
            assert_eq!(reply, CONTROL_STOP_REJECTED);
        }

        let (accepted, reply) = send(control_request(
            &identity.home,
            identity.host_pid,
            identity.watchdog_pid,
            &identity.auth_url,
        ));
        assert!(accepted);
        assert_eq!(reply, CONTROL_STOP_ACCEPTED);
    }
}
