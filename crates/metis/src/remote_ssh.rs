//! Remote Host attachment over OpenSSH local port forwarding (`ssh -L`).
//!
//! The remote Host stays strictly loopback-bound (`127.0.0.1:<port>`) and keeps
//! its own lifecycle on the remote machine. This module only probes
//! `<remote_home>/host/connection.json` over SSH, spawns a local forwarding
//! process (`ssh -N -L 127.0.0.1:<local_port>:127.0.0.1:<remote_port>`), and
//! tears down that local `ssh` child on drop without ever touching the remote
//! Host process.

use std::{
    fmt,
    io::{self, Read as _, Write as _},
    net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpListener, TcpStream},
    path::PathBuf,
    process::{Command, Stdio},
    sync::{Arc, Condvar, Mutex},
    thread,
    time::{Duration, Instant},
};

use process_wrap::std::{ChildWrapper, CommandWrap};
use thiserror::Error;

use crate::{
    headless::{
        CONNECTION_FILE_NAME, ConnectionDocument, ConnectionReadError, HOST_HOME_NAME, HostMode,
        MAX_CONNECTION_BYTES, parse_connection_document,
    },
    runtime::{RuntimePlatform, SUPPORTED_HOST_PROTOCOL, SystemPlatform, redact_diagnostics},
    session_transport::ReleaseVersion,
};

/// Default overall timeout when probing and establishing a remote SSH tunnel.
pub const DEFAULT_REMOTE_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

const PROBE_MIN_RETRY_DELAY: Duration = Duration::from_millis(50);
const PROBE_MAX_RETRY_DELAY: Duration = Duration::from_millis(500);
const TUNNEL_READY_POLL_INTERVAL: Duration = Duration::from_millis(25);
const TUNNEL_DIAL_TIMEOUT: Duration = Duration::from_millis(100);
const TUNNEL_KILL_WAIT_TIMEOUT: Duration = Duration::from_secs(2);
const TUNNEL_KILL_POLL_INTERVAL: Duration = Duration::from_millis(10);
const STDERR_DRAIN_WAIT_TIMEOUT: Duration = Duration::from_millis(200);
const PROBE_POLL_INTERVAL: Duration = Duration::from_millis(10);
const MAX_SSH_STDERR_BYTES: usize = 8 * 1024;
const SERVER_ALIVE_INTERVAL_SECS: u64 = 15;
const SERVER_ALIVE_COUNT_MAX: u64 = 3;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Configuration for attaching Workbench to a remote Metis Host over SSH.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RemoteSshConfig {
    /// SSH target passed verbatim after `--` (for example `alice@devbox` or an
    /// `~/.ssh/config` host alias).
    pub target: String,
    /// Optional remote `METIS_HOME` directory (the parent of `host/connection.json`).
    /// When `None`, resolves to `$HOME/.metis` on the remote host.
    pub remote_home: Option<String>,
    /// Optional explicit path to the local `ssh` executable.
    pub ssh_binary: Option<PathBuf>,
    /// Overall budget for probing `connection.json` and opening the local
    /// forwarding tunnel (including retries while the remote Host restarts).
    pub connect_timeout: Duration,
}

impl RemoteSshConfig {
    /// Construct and validate a remote SSH configuration with the default
    /// connect timeout.
    pub fn new(
        target: impl Into<String>,
        remote_home: Option<String>,
    ) -> Result<Self, RemoteSshError> {
        let config = Self {
            target: target.into(),
            remote_home,
            ssh_binary: None,
            connect_timeout: DEFAULT_REMOTE_CONNECT_TIMEOUT,
        };
        config.validate()?;
        Ok(config)
    }

    /// Override the connect timeout budget.
    #[must_use]
    pub const fn with_connect_timeout(mut self, timeout: Duration) -> Self {
        self.connect_timeout = timeout;
        self
    }

    /// Override the local `ssh` binary path.
    #[must_use]
    pub fn with_ssh_binary(mut self, ssh_binary: PathBuf) -> Self {
        self.ssh_binary = Some(ssh_binary);
        self
    }

    /// Validate that `target` and `remote_home` cannot smuggle SSH options or
    /// control characters.
    pub fn validate(&self) -> Result<(), RemoteSshError> {
        validate_ssh_target(&self.target)?;
        if let Some(remote_home) = &self.remote_home {
            validate_remote_home(remote_home)?;
        }
        Ok(())
    }

    /// Canonicalized `remote_home` with trailing `/` stripped (preserving root `"/"`).
    #[must_use]
    pub fn normalized_remote_home(&self) -> Option<String> {
        self.remote_home.as_deref().map(normalize_remote_home)
    }

    /// Stable host identifier used for Workbench projection isolation and
    /// restore state separation (`ssh:<target>` or `ssh:<target>?home=<path>`).
    #[must_use]
    pub fn host_id(&self) -> String {
        format_remote_host_id(&self.target, self.remote_home.as_deref())
    }
}

/// Normalize a remote `METIS_HOME` path by trimming trailing `/` characters
/// while preserving the root path `"/"`.
#[must_use]
pub fn normalize_remote_home(remote_home: &str) -> String {
    let trimmed = remote_home.trim_end_matches('/');
    if trimmed.is_empty() && remote_home.starts_with('/') {
        "/".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// Format the canonical host identifier for a remote SSH Host (`ssh:<target>`
/// for the default `$HOME/.metis`, or `ssh:<target>?home=<normalized>` when an
/// explicit `remote_home` is configured).
#[must_use]
pub fn format_remote_host_id(target: &str, remote_home: Option<&str>) -> String {
    match remote_home.map(normalize_remote_home) {
        None => format!("ssh:{target}"),
        Some(home) => format!("ssh:{target}?home={home}"),
    }
}

/// Errors returned while validating, probing, or tunneling to a remote SSH Host.
#[derive(Debug, Error)]
pub enum RemoteSshError {
    #[error("invalid SSH target: {reason}")]
    InvalidTarget { reason: String },
    #[error("invalid remote Metis home path: {reason}")]
    InvalidRemoteHome { reason: String },
    #[error("failed to start local SSH client `{}`: {source}", .program.display())]
    Spawn {
        program: PathBuf,
        #[source]
        source: io::Error,
    },
    #[error("failed to allocate a local loopback port for the SSH tunnel: {0}")]
    LocalPortBind(#[source] io::Error),
    #[error("failed to probe remote Host on `{target}`: {detail}")]
    ProbeFailed { target: String, detail: String },
    #[error("remote Host on `{target}` published invalid connection metadata: {reason}")]
    InvalidConnection { target: String, reason: String },
    #[error(
        "legacy remote Host on `{target}` (release {version}) has no numeric protocol; this desktop requires protocol {SUPPORTED_HOST_PROTOCOL}"
    )]
    MissingProtocol {
        target: String,
        version: ReleaseVersion,
        mode: HostMode,
    },
    #[error(
        "incompatible remote Host on `{target}` uses protocol {protocol} (release {version}); this desktop supports protocol {SUPPORTED_HOST_PROTOCOL}"
    )]
    UnsupportedProtocol {
        target: String,
        protocol: String,
        version: ReleaseVersion,
        mode: HostMode,
    },
    #[error("SSH tunnel to `{target}` exited before forwarding became ready: {detail}")]
    TunnelExited { target: String, detail: String },
    #[error("timed out after {timeout:?} connecting to remote Host on `{target}`: {reason}")]
    Timeout {
        target: String,
        timeout: Duration,
        reason: String,
    },
}

impl RemoteSshError {
    /// Whether this failure is non-recoverable and retry loops must stop
    /// immediately rather than waiting for `connect_timeout`.
    #[must_use]
    pub fn is_terminal(&self) -> bool {
        match self {
            Self::InvalidTarget { .. }
            | Self::InvalidRemoteHome { .. }
            | Self::MissingProtocol { .. }
            | Self::UnsupportedProtocol { .. } => true,
            Self::Spawn { source, .. } => matches!(
                source.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
            ),
            Self::LocalPortBind(_)
            | Self::ProbeFailed { .. }
            | Self::InvalidConnection { .. }
            | Self::TunnelExited { .. }
            | Self::Timeout { .. } => false,
        }
    }
}

/// Validate an SSH target string against empty values, option injection
/// (`-oProxyCommand=...`), and control characters.
pub fn validate_ssh_target(target: &str) -> Result<(), RemoteSshError> {
    if target.is_empty() {
        return Err(RemoteSshError::InvalidTarget {
            reason: "target must not be empty".to_owned(),
        });
    }
    if target.trim() != target {
        return Err(RemoteSshError::InvalidTarget {
            reason: "target must not contain leading or trailing whitespace".to_owned(),
        });
    }
    if target.starts_with('-') {
        return Err(RemoteSshError::InvalidTarget {
            reason: "target must not start with `-`".to_owned(),
        });
    }
    if target
        .chars()
        .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(RemoteSshError::InvalidTarget {
            reason: "target must not contain whitespace or control characters".to_owned(),
        });
    }
    Ok(())
}

/// Validate an optional remote `METIS_HOME` path against empty strings and
/// control characters (NUL/newlines).
pub fn validate_remote_home(remote_home: &str) -> Result<(), RemoteSshError> {
    if remote_home.is_empty() {
        return Err(RemoteSshError::InvalidRemoteHome {
            reason: "remote home must not be empty".to_owned(),
        });
    }
    if remote_home.chars().any(char::is_control) {
        return Err(RemoteSshError::InvalidRemoteHome {
            reason: "remote home must not contain control characters".to_owned(),
        });
    }
    Ok(())
}

/// Resolve the local OpenSSH executable path.
///
/// On Windows, prefers `%SystemRoot%\System32\OpenSSH\ssh.exe` when present so
/// Git Bash / MSYS shims cannot shadow the native Windows OpenSSH client.
#[must_use]
pub fn resolve_ssh_binary(config: &RemoteSshConfig) -> PathBuf {
    resolve_ssh_binary_with(
        config.ssh_binary.as_deref(),
        cfg!(windows),
        std::env::var_os("SystemRoot").map(PathBuf::from).as_deref(),
        std::path::Path::is_file,
    )
}

fn resolve_ssh_binary_with(
    override_binary: Option<&std::path::Path>,
    is_windows: bool,
    system_root: Option<&std::path::Path>,
    is_file: impl Fn(&std::path::Path) -> bool,
) -> PathBuf {
    if let Some(binary) = override_binary {
        return binary.to_path_buf();
    }
    if is_windows {
        if let Some(root) = system_root {
            let candidate = root.join("System32").join("OpenSSH").join("ssh.exe");
            if is_file(&candidate) {
                return candidate;
            }
        }
        return PathBuf::from("ssh.exe");
    }
    PathBuf::from("ssh")
}

/// Build the fixed remote command that prints `<remote_home>/host/connection.json`
/// to stdout without interpolating untrusted paths into the remote login shell.
///
/// When `remote_home` is `Some(_)`, the caller writes the normalized path (plus
/// a trailing newline) to the child's stdin so `sh` reads it via `IFS= read -r`
/// without any shell quoting or expansion across `bash`, `zsh`, `dash`, `fish`,
/// `tcsh`, or `csh`.
#[must_use]
pub fn build_probe_remote_command(remote_home: Option<&str>) -> String {
    match remote_home {
        None => format!("sh -c 'cat -- \"$HOME/.metis/{HOST_HOME_NAME}/{CONNECTION_FILE_NAME}\"'"),
        Some(_) => format!(
            "sh -c 'IFS= read -r home && cat -- \"$home/{HOST_HOME_NAME}/{CONNECTION_FILE_NAME}\"'"
        ),
    }
}

fn probe_stdin_payload(remote_home: Option<&str>) -> Option<String> {
    remote_home.map(|home| {
        let normalized = normalize_remote_home(home);
        let prefix = if normalized == "/" {
            ""
        } else {
            normalized.as_str()
        };
        format!("{prefix}\n")
    })
}

/// Build the OpenSSH argument list used to probe `connection.json`.
#[must_use]
pub fn build_probe_args(config: &RemoteSshConfig, connect_timeout_secs: u64) -> Vec<String> {
    let timeout_secs = connect_timeout_secs.max(1);
    vec![
        "-o".to_owned(),
        "BatchMode=yes".to_owned(),
        "-o".to_owned(),
        format!("ConnectTimeout={timeout_secs}"),
        "-o".to_owned(),
        format!("ServerAliveInterval={SERVER_ALIVE_INTERVAL_SECS}"),
        "-o".to_owned(),
        format!("ServerAliveCountMax={SERVER_ALIVE_COUNT_MAX}"),
        "--".to_owned(),
        config.target.clone(),
        build_probe_remote_command(config.remote_home.as_deref()),
    ]
}

/// Build the OpenSSH argument list used to open a local loopback forward
/// (`-L 127.0.0.1:<local_port>:127.0.0.1:<remote_port>`).
#[must_use]
pub fn build_tunnel_args(
    config: &RemoteSshConfig,
    local_port: u16,
    remote_port: u16,
    connect_timeout_secs: u64,
) -> Vec<String> {
    let timeout_secs = connect_timeout_secs.max(1);
    vec![
        "-N".to_owned(),
        "-o".to_owned(),
        "BatchMode=yes".to_owned(),
        "-o".to_owned(),
        format!("ConnectTimeout={timeout_secs}"),
        "-o".to_owned(),
        "ExitOnForwardFailure=yes".to_owned(),
        "-o".to_owned(),
        format!("ServerAliveInterval={SERVER_ALIVE_INTERVAL_SECS}"),
        "-o".to_owned(),
        format!("ServerAliveCountMax={SERVER_ALIVE_COUNT_MAX}"),
        "-L".to_owned(),
        format!("127.0.0.1:{local_port}:127.0.0.1:{remote_port}"),
        "--".to_owned(),
        config.target.clone(),
    ]
}

/// Rewrite a validated loopback `authUrl` so its host is `127.0.0.1` and its
/// port is `local_port`, preserving `/connect?token=...` verbatim.
pub fn rewrite_auth_url_port(auth_url: &str, local_port: u16) -> Result<String, RemoteSshError> {
    let mut url = reqwest::Url::parse(auth_url).map_err(|_| RemoteSshError::InvalidConnection {
        target: "remote".to_owned(),
        reason: "connection authentication URL is invalid".to_owned(),
    })?;
    url.set_host(Some("127.0.0.1"))
        .map_err(|_| RemoteSshError::InvalidConnection {
            target: "remote".to_owned(),
            reason: "failed to rewrite authentication URL host".to_owned(),
        })?;
    url.set_port(Some(local_port))
        .map_err(|()| RemoteSshError::InvalidConnection {
            target: "remote".to_owned(),
            reason: "failed to rewrite authentication URL port".to_owned(),
        })?;
    Ok(url.into())
}

fn extract_remote_port(doc: &ConnectionDocument, target: &str) -> Result<u16, RemoteSshError> {
    let url =
        reqwest::Url::parse(&doc.auth_url).map_err(|_| RemoteSshError::InvalidConnection {
            target: target.to_owned(),
            reason: "connection authentication URL is invalid".to_owned(),
        })?;
    url.port_or_known_default()
        .filter(|port| *port > 0)
        .ok_or_else(|| RemoteSshError::InvalidConnection {
            target: target.to_owned(),
            reason: "connection authentication URL has no port".to_owned(),
        })
}

/// Live local `ssh` child handle plus an optional background stderr buffer.
pub struct SshTunnelProcess {
    child: Box<dyn ChildWrapper>,
    stderr: Arc<Mutex<Vec<u8>>>,
    stderr_eof: Arc<(Mutex<bool>, Condvar)>,
}

fn spawn_stderr_drain_thread<R: io::Read + Send + 'static>(
    mut pipe: R,
    buffer: Arc<Mutex<Vec<u8>>>,
    eof: Arc<(Mutex<bool>, Condvar)>,
) {
    thread::spawn(move || {
        let mut chunk = [0u8; 1024];
        loop {
            match pipe.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(read) => {
                    // Retain up to `MAX_SSH_STDERR_BYTES` for diagnostics, then
                    // keep draining until EOF so long-lived tunnels never stall
                    // or hit `SIGPIPE`/`EPIPE` on a full stderr pipe.
                    let mut guard = buffer
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    let remaining = MAX_SSH_STDERR_BYTES.saturating_sub(guard.len());
                    if remaining > 0 {
                        guard.extend_from_slice(&chunk[..read.min(remaining)]);
                    }
                }
            }
        }
        let (done_lock, cvar) = &*eof;
        let mut done = done_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *done = true;
        cvar.notify_all();
    });
}

fn wait_stderr_eof(eof: &(Mutex<bool>, Condvar), timeout: Duration) {
    let (done_lock, cvar) = eof;
    let done = done_lock
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let _ = cvar.wait_timeout_while(done, timeout, |finished| !*finished);
}

impl SshTunnelProcess {
    /// Wrap a spawned `ChildWrapper` with an optional pre-populated or shared
    /// stderr buffer (useful for injectable test doubles).
    #[must_use]
    pub fn new(child: Box<dyn ChildWrapper>, stderr: Arc<Mutex<Vec<u8>>>) -> Self {
        Self {
            child,
            stderr,
            stderr_eof: Arc::new((Mutex::new(true), Condvar::new())),
        }
    }

    fn from_spawned(mut child: Box<dyn ChildWrapper>) -> Self {
        let stderr = Arc::new(Mutex::new(Vec::new()));
        let stderr_eof = Arc::new((Mutex::new(false), Condvar::new()));
        if let Some(pipe) = child.stderr().take() {
            spawn_stderr_drain_thread(pipe, Arc::clone(&stderr), Arc::clone(&stderr_eof));
        } else {
            *stderr_eof
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = true;
        }
        Self {
            child,
            stderr,
            stderr_eof,
        }
    }

    fn try_wait(&mut self) -> io::Result<Option<std::process::ExitStatus>> {
        self.child.try_wait()
    }

    /// Return redacted stderr collected so far. When `wait_for_eof` is true,
    /// waits up to [`STDERR_DRAIN_WAIT_TIMEOUT`] for the background reader to
    /// flush trailing bytes, so a wedged child or inherited pipe can never
    /// cause a deadlock.
    fn redacted_stderr(&self, wait_for_eof: bool) -> String {
        if wait_for_eof {
            wait_stderr_eof(&self.stderr_eof, STDERR_DRAIN_WAIT_TIMEOUT);
        }
        let bytes = self
            .stderr
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let raw = String::from_utf8_lossy(&bytes);
        redact_diagnostics(raw.trim())
    }

    fn into_guard(self, local_port: u16) -> SshTunnelGuard {
        SshTunnelGuard {
            child: Some(self.child),
            local_port,
        }
    }

    fn terminate_in_place(&mut self) -> bool {
        terminate_child(&mut *self.child)
    }
}

/// RAII guard for an active local OpenSSH forwarding process.
///
/// Dropping this guard kills ONLY the local `ssh` child process (via
/// `JobObject` on Windows or `ProcessGroup` on Unix) and never stops or signals
/// the remote Metis Host.
pub struct SshTunnelGuard {
    child: Option<Box<dyn ChildWrapper>>,
    local_port: u16,
}

impl fmt::Debug for SshTunnelGuard {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SshTunnelGuard")
            .field("local_port", &self.local_port)
            .field("active", &self.child.is_some())
            .finish()
    }
}

impl SshTunnelGuard {
    /// Local loopback port forwarded to the remote Host.
    #[must_use]
    pub const fn local_port(&self) -> u16 {
        self.local_port
    }

    /// Construct a guard directly from a test child wrapper.
    #[must_use]
    pub fn from_child(child: Box<dyn ChildWrapper>, local_port: u16) -> Self {
        Self {
            child: Some(child),
            local_port,
        }
    }
}

impl Drop for SshTunnelGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = terminate_child(&mut *child);
        }
    }
}

/// Kill the child process (or its containing process group / job object) and
/// wait up to [`TUNNEL_KILL_WAIT_TIMEOUT`] for exit confirmation. Returns
/// `true` when the child was confirmed exited.
fn terminate_child(child: &mut dyn ChildWrapper) -> bool {
    let _ = child.start_kill();
    let deadline = Instant::now() + TUNNEL_KILL_WAIT_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return true,
            Err(_) => return false,
            Ok(None) => {
                if Instant::now() >= deadline {
                    return false;
                }
                thread::sleep(TUNNEL_KILL_POLL_INTERVAL);
            }
        }
    }
}

/// Outcome of establishing a remote SSH tunnel to a validated remote Host.
pub struct EstablishedRemoteTunnel {
    /// Local loopback `authUrl` (`http://127.0.0.1:<local_port>/connect?token=...`).
    pub auth_url: String,
    /// RAII guard owning the local `ssh` forwarding process.
    pub guard: SshTunnelGuard,
    /// Validated `connection.json` metadata reported by the remote Host.
    pub document: ConnectionDocument,
}

impl fmt::Debug for EstablishedRemoteTunnel {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("EstablishedRemoteTunnel")
            .field("auth_url", &"[redacted]")
            .field("local_port", &self.guard.local_port())
            .field("document", &self.document)
            .finish()
    }
}

/// Injectable OpenSSH runner seam so remote discovery and tunnel lifecycle are
/// unit-tested without invoking a real `ssh` binary.
pub trait SshRunner: Send + Sync {
    /// Read raw `connection.json` bytes from the remote Host over SSH.
    fn probe_connection_bytes(&self, config: &RemoteSshConfig) -> Result<Vec<u8>, RemoteSshError>;

    /// Spawn a local forwarding process mapping `127.0.0.1:<local_port>` to
    /// `127.0.0.1:<remote_port>` on the remote Host.
    fn spawn_tunnel(
        &self,
        config: &RemoteSshConfig,
        local_port: u16,
        remote_port: u16,
    ) -> Result<SshTunnelProcess, RemoteSshError>;

    /// Allocate a free local loopback port to pass to `-L`.
    fn allocate_local_port(&self) -> Result<u16, RemoteSshError> {
        let listener = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0))
            .map_err(RemoteSshError::LocalPortBind)?;
        let port = listener
            .local_addr()
            .map_err(RemoteSshError::LocalPortBind)?
            .port();
        drop(listener);
        Ok(port)
    }

    /// Check whether the local forwarded port is accepting TCP connections.
    fn probe_local_forward(&self, local_port: u16, timeout: Duration) -> bool {
        let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, local_port));
        TcpStream::connect_timeout(&addr, timeout).is_ok()
    }
}

/// Default [`SshRunner`] backed by the operating system's OpenSSH client.
#[derive(Clone, Copy, Debug, Default)]
pub struct SystemSshRunner;

struct ProbeStdoutState {
    bytes: Vec<u8>,
    oversized: bool,
    eof: bool,
}

fn spawn_bounded_stdout_reader<R: io::Read + Send + 'static>(
    pipe: R,
    state: Arc<(Mutex<ProbeStdoutState>, Condvar)>,
) {
    thread::spawn(move || {
        let mut limited = pipe.take(MAX_CONNECTION_BYTES + 1);
        let mut chunk = [0u8; 1024];
        loop {
            match limited.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(read) => {
                    let (lock, cvar) = &*state;
                    let mut guard = lock
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    guard.bytes.extend_from_slice(&chunk[..read]);
                    if guard.bytes.len() as u64 > MAX_CONNECTION_BYTES {
                        guard.oversized = true;
                        guard.eof = true;
                        cvar.notify_all();
                        return;
                    }
                }
            }
        }
        let (lock, cvar) = &*state;
        let mut guard = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.eof = true;
        cvar.notify_all();
    });
}

fn finish_probe_output(
    status: std::process::ExitStatus,
    target: &str,
    stdout_state: &(Mutex<ProbeStdoutState>, Condvar),
    stderr: &Mutex<Vec<u8>>,
    stderr_eof: &(Mutex<bool>, Condvar),
) -> Result<Vec<u8>, RemoteSshError> {
    {
        let (lock, cvar) = stdout_state;
        let guard = lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let _ = cvar.wait_timeout_while(guard, STDERR_DRAIN_WAIT_TIMEOUT, |s| !s.eof);
    }
    wait_stderr_eof(stderr_eof, STDERR_DRAIN_WAIT_TIMEOUT);

    if !status.success() {
        let raw_stderr = stderr
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let redacted = redact_diagnostics(String::from_utf8_lossy(&raw_stderr).trim());
        let detail = if redacted.is_empty() {
            format!("ssh exited with {status}")
        } else {
            format!("ssh exited with {status}: {redacted}")
        };
        return Err(RemoteSshError::ProbeFailed {
            target: target.to_owned(),
            detail,
        });
    }

    let mut guard = stdout_state
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if guard.oversized || guard.bytes.len() as u64 > MAX_CONNECTION_BYTES {
        return Err(RemoteSshError::InvalidConnection {
            target: target.to_owned(),
            reason: "connection metadata exceeds the size limit".to_owned(),
        });
    }
    Ok(std::mem::take(&mut guard.bytes))
}

fn run_bounded_probe(
    mut command: Command,
    program: &std::path::Path,
    target: &str,
    stdin_payload: Option<&str>,
    timeout: Duration,
) -> Result<Vec<u8>, RemoteSshError> {
    command
        .stdin(if stdin_payload.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = spawn_contained_ssh(command).map_err(|source| RemoteSshError::Spawn {
        program: program.to_path_buf(),
        source,
    })?;

    if let Some(payload) = stdin_payload
        && let Some(mut stdin) = child.stdin().take()
    {
        // Ignore broken-pipe writes so a fast-exiting `ssh` still reports its
        // real exit status and redacted stderr below.
        let _ = stdin.write_all(payload.as_bytes());
    }

    let stdout_state = Arc::new((
        Mutex::new(ProbeStdoutState {
            bytes: Vec::new(),
            oversized: false,
            eof: false,
        }),
        Condvar::new(),
    ));
    if let Some(pipe) = child.stdout().take() {
        spawn_bounded_stdout_reader(pipe, Arc::clone(&stdout_state));
    } else {
        stdout_state
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .eof = true;
    }

    let stderr = Arc::new(Mutex::new(Vec::new()));
    let stderr_eof = Arc::new((Mutex::new(false), Condvar::new()));
    if let Some(pipe) = child.stderr().take() {
        spawn_stderr_drain_thread(pipe, Arc::clone(&stderr), Arc::clone(&stderr_eof));
    } else {
        *stderr_eof
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = true;
    }

    let deadline = Instant::now() + timeout;
    loop {
        if stdout_state
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .oversized
        {
            let _ = terminate_child(&mut *child);
            return Err(RemoteSshError::InvalidConnection {
                target: target.to_owned(),
                reason: "connection metadata exceeds the size limit".to_owned(),
            });
        }

        match child.try_wait() {
            Ok(Some(status)) => {
                return finish_probe_output(status, target, &stdout_state, &stderr, &stderr_eof);
            }
            Ok(None) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    let exited = terminate_child(&mut *child);
                    if exited {
                        wait_stderr_eof(&stderr_eof, STDERR_DRAIN_WAIT_TIMEOUT);
                    }
                    let raw_stderr = stderr
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    let redacted = redact_diagnostics(String::from_utf8_lossy(&raw_stderr).trim());
                    let reason = if redacted.is_empty() {
                        "SSH probe timed out before returning connection metadata".to_owned()
                    } else {
                        format!("SSH probe timed out: {redacted}")
                    };
                    return Err(RemoteSshError::Timeout {
                        target: target.to_owned(),
                        timeout,
                        reason,
                    });
                }
                thread::sleep(PROBE_POLL_INTERVAL.min(remaining));
            }
            Err(error) => {
                let _ = terminate_child(&mut *child);
                return Err(RemoteSshError::ProbeFailed {
                    target: target.to_owned(),
                    detail: format!("failed to poll ssh probe process: {error}"),
                });
            }
        }
    }
}

impl SshRunner for SystemSshRunner {
    fn probe_connection_bytes(&self, config: &RemoteSshConfig) -> Result<Vec<u8>, RemoteSshError> {
        config.validate()?;
        let program = resolve_ssh_binary(config);
        let timeout_secs = config.connect_timeout.as_secs().max(1);
        let args = build_probe_args(config, timeout_secs);
        let mut command = Command::new(&program);
        command.args(&args);
        let stdin_payload = probe_stdin_payload(config.remote_home.as_deref());
        run_bounded_probe(
            command,
            &program,
            &config.target,
            stdin_payload.as_deref(),
            config.connect_timeout,
        )
    }

    fn spawn_tunnel(
        &self,
        config: &RemoteSshConfig,
        local_port: u16,
        remote_port: u16,
    ) -> Result<SshTunnelProcess, RemoteSshError> {
        config.validate()?;
        let program = resolve_ssh_binary(config);
        let timeout_secs = config.connect_timeout.as_secs().max(1);
        let args = build_tunnel_args(config, local_port, remote_port, timeout_secs);
        let mut command = Command::new(&program);
        command
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let child = spawn_contained_ssh(command).map_err(|source| RemoteSshError::Spawn {
            program: program.clone(),
            source,
        })?;
        Ok(SshTunnelProcess::from_spawned(child))
    }
}

fn spawn_contained_ssh(command: Command) -> io::Result<Box<dyn ChildWrapper>> {
    #[cfg(unix)]
    {
        CommandWrap::from(command)
            .wrap(process_wrap::std::ProcessGroup::leader())
            .spawn()
    }
    #[cfg(windows)]
    {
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
        let mut command = command;
        let child = command.spawn()?;
        Ok(Box::new(child))
    }
}

/// Probe the remote Host's `connection.json` and open a local SSH forwarding
/// tunnel using the system clock and [`SystemSshRunner`].
pub fn establish_remote_tunnel(
    config: &RemoteSshConfig,
) -> Result<EstablishedRemoteTunnel, RemoteSshError> {
    establish_remote_tunnel_with(config, &SystemSshRunner, &SystemPlatform)
}

/// Testable implementation of remote Host probing and SSH tunnel setup with
/// injected [`SshRunner`] and [`RuntimePlatform`] (clock/sleep) seams.
pub fn establish_remote_tunnel_with(
    config: &RemoteSshConfig,
    runner: &dyn SshRunner,
    platform: &dyn RuntimePlatform,
) -> Result<EstablishedRemoteTunnel, RemoteSshError> {
    config.validate()?;
    let timeout = config.connect_timeout;
    let started = platform.now();
    let deadline = started + timeout;
    let mut delay = PROBE_MIN_RETRY_DELAY;
    let mut last_reason = "remote Host connection metadata is not ready".to_owned();

    loop {
        if platform.now() >= deadline {
            return Err(RemoteSshError::Timeout {
                target: config.target.clone(),
                timeout,
                reason: last_reason,
            });
        }

        match try_establish_once(config, runner, platform, deadline) {
            Ok(established) => return Ok(established),
            Err(error) if error.is_terminal() => return Err(error),
            Err(error) => {
                last_reason = error.to_string();
            }
        }

        let now = platform.now();
        if now >= deadline {
            continue;
        }
        platform.sleep(delay.min(deadline - now));
        delay = (delay * 2).min(PROBE_MAX_RETRY_DELAY);
    }
}

fn try_establish_once(
    config: &RemoteSshConfig,
    runner: &dyn SshRunner,
    platform: &dyn RuntimePlatform,
    deadline: Instant,
) -> Result<EstablishedRemoteTunnel, RemoteSshError> {
    let bytes = runner.probe_connection_bytes(config)?;
    let document = parse_connection_document(bytes).map_err(|error| match error {
        ConnectionReadError::MissingProtocol { version, mode, .. } => {
            RemoteSshError::MissingProtocol {
                target: config.target.clone(),
                version,
                mode,
            }
        }
        ConnectionReadError::UnsupportedProtocol {
            protocol,
            version,
            mode,
            ..
        } => RemoteSshError::UnsupportedProtocol {
            target: config.target.clone(),
            protocol,
            version,
            mode,
        },
        other => RemoteSshError::InvalidConnection {
            target: config.target.clone(),
            reason: other.reason(),
        },
    })?;

    let remote_port = extract_remote_port(&document, &config.target)?;
    let local_port = runner.allocate_local_port()?;
    let mut tunnel = runner.spawn_tunnel(config, local_port, remote_port)?;

    loop {
        match tunnel.try_wait() {
            Ok(Some(status)) => {
                let stderr = tunnel.redacted_stderr(true);
                let detail = if stderr.is_empty() {
                    format!("exit status {status}")
                } else {
                    format!("exit status {status}: {stderr}")
                };
                return Err(RemoteSshError::TunnelExited {
                    target: config.target.clone(),
                    detail,
                });
            }
            Ok(None) => {}
            Err(error) => {
                let exited = tunnel.terminate_in_place();
                let stderr = tunnel.redacted_stderr(exited);
                let detail = if stderr.is_empty() {
                    format!("failed to poll ssh process: {error}")
                } else {
                    format!("failed to poll ssh process: {error}: {stderr}")
                };
                return Err(RemoteSshError::TunnelExited {
                    target: config.target.clone(),
                    detail,
                });
            }
        }

        let remaining = deadline.saturating_duration_since(platform.now());
        if remaining.is_zero() {
            let exited = tunnel.terminate_in_place();
            let stderr = tunnel.redacted_stderr(exited);
            let reason = if stderr.is_empty() {
                format!("local forwarded port 127.0.0.1:{local_port} did not accept connections")
            } else {
                format!(
                    "local forwarded port 127.0.0.1:{local_port} did not become ready: {stderr}"
                )
            };
            return Err(RemoteSshError::Timeout {
                target: config.target.clone(),
                timeout: config.connect_timeout,
                reason,
            });
        }

        let dial_timeout = TUNNEL_DIAL_TIMEOUT.min(remaining);
        if runner.probe_local_forward(local_port, dial_timeout) {
            let auth_url = rewrite_auth_url_port(&document.auth_url, local_port)?;
            return Ok(EstablishedRemoteTunnel {
                auth_url,
                guard: tunnel.into_guard(local_port),
                document,
            });
        }

        let sleep_for =
            TUNNEL_READY_POLL_INTERVAL.min(deadline.saturating_duration_since(platform.now()));
        if !sleep_for.is_zero() {
            platform.sleep(sleep_for);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        collections::VecDeque,
        io,
        net::{SocketAddr, TcpListener, TcpStream},
        path::{Path, PathBuf},
        process::{Child, Command, ExitStatus},
        sync::{
            Arc, Mutex,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        },
        time::{Duration, Instant},
    };

    use process_wrap::std::ChildWrapper;
    use serde_json::json;

    use super::*;
    use crate::runtime::ProcessContainment;

    fn valid_connection_bytes(remote_port: u16, token: &str) -> Vec<u8> {
        serde_json::to_vec(&json!({
            "protocol": SUPPORTED_HOST_PROTOCOL,
            "version": "0.1.0",
            "buildId": "build-123",
            "mode": "service",
            "pid": 4242,
            "instance": 1,
            "startedAt": 1_700_000_000_000u64,
            "webUrl": format!("http://127.0.0.1:{remote_port}/"),
            "authUrl": format!("http://127.0.0.1:{remote_port}/connect?token={token}"),
            "controlAddress": "127.0.0.1:49999",
        }))
        .expect("serialize connection fixture")
    }

    struct FakeChild {
        inner: Child,
        exited: Arc<AtomicBool>,
        killed: Arc<AtomicBool>,
        exit_status: Option<ExitStatus>,
    }

    impl FakeChild {
        fn running(killed: Arc<AtomicBool>) -> Self {
            Self {
                inner: spawn_inert_child(),
                exited: Arc::new(AtomicBool::new(false)),
                killed,
                exit_status: None,
            }
        }

        fn already_exited(killed: Arc<AtomicBool>, status: ExitStatus) -> Self {
            Self {
                inner: spawn_inert_child(),
                exited: Arc::new(AtomicBool::new(true)),
                killed,
                exit_status: Some(status),
            }
        }
    }

    fn spawn_inert_child() -> Child {
        #[cfg(unix)]
        let mut cmd = {
            let mut c = Command::new("true");
            c.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            c
        };
        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("cmd");
            c.args(["/C", "exit", "0"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            c
        };
        let mut child = cmd.spawn().expect("spawn inert test child");
        let _ = child.wait();
        child
    }

    fn failure_exit_status() -> ExitStatus {
        #[cfg(unix)]
        let mut cmd = Command::new("false");
        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("cmd");
            c.args(["/C", "exit", "255"]);
            c
        };
        cmd.status().expect("collect non-zero exit status")
    }

    impl std::fmt::Debug for FakeChild {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.debug_struct("FakeChild").finish_non_exhaustive()
        }
    }

    impl ChildWrapper for FakeChild {
        fn inner(&self) -> &dyn ChildWrapper {
            &self.inner
        }

        fn inner_mut(&mut self) -> &mut dyn ChildWrapper {
            &mut self.inner
        }

        fn into_inner(self: Box<Self>) -> Box<dyn ChildWrapper> {
            Box::new(self.inner)
        }

        fn start_kill(&mut self) -> io::Result<()> {
            self.killed.store(true, Ordering::SeqCst);
            self.exited.store(true, Ordering::SeqCst);
            Ok(())
        }

        fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
            if self.exited.load(Ordering::SeqCst) {
                Ok(Some(self.exit_status.unwrap_or_else(|| {
                    self.inner.wait().expect("inert exit status")
                })))
            } else {
                Ok(None)
            }
        }

        fn wait(&mut self) -> io::Result<ExitStatus> {
            self.exited.store(true, Ordering::SeqCst);
            Ok(self
                .exit_status
                .unwrap_or_else(|| self.inner.wait().expect("inert exit status")))
        }
    }

    struct FakeClock {
        now: Mutex<Instant>,
    }

    impl FakeClock {
        fn new() -> Self {
            Self {
                now: Mutex::new(Instant::now()),
            }
        }
    }

    impl RuntimePlatform for FakeClock {
        fn now(&self) -> Instant {
            *self.now.lock().unwrap()
        }

        fn sleep(&self, duration: Duration) {
            *self.now.lock().unwrap() += duration;
        }

        fn create_dir_all(&self, _path: &Path) -> io::Result<()> {
            unreachable!()
        }

        fn read(&self, _path: &Path) -> io::Result<Vec<u8>> {
            unreachable!()
        }

        fn read_dir(&self, _path: &Path) -> io::Result<Vec<PathBuf>> {
            unreachable!()
        }

        fn write(&self, _path: &Path, _contents: &[u8]) -> io::Result<()> {
            unreachable!()
        }

        fn remove_file(&self, _path: &Path) -> io::Result<()> {
            unreachable!()
        }

        fn bind_control(&self) -> io::Result<TcpListener> {
            unreachable!()
        }

        fn connect_control(
            &self,
            _address: SocketAddr,
            _timeout: Duration,
        ) -> io::Result<TcpStream> {
            unreachable!()
        }

        fn spawn(
            &self,
            _command: Command,
            _containment: ProcessContainment,
        ) -> io::Result<Box<dyn ChildWrapper>> {
            unreachable!()
        }
    }

    enum ScriptedTunnel {
        Ready {
            killed: Arc<AtomicBool>,
        },
        ExitedEarly {
            stderr: String,
            killed: Arc<AtomicBool>,
        },
    }

    struct MockSshRunner {
        probe_results: Mutex<VecDeque<Result<Vec<u8>, RemoteSshError>>>,
        tunnel_plans: Mutex<VecDeque<ScriptedTunnel>>,
        allocated_port: u16,
        probe_calls: AtomicUsize,
        spawned_ports: Mutex<Vec<(u16, u16)>>,
    }

    impl MockSshRunner {
        fn new(
            probe_results: Vec<Result<Vec<u8>, RemoteSshError>>,
            tunnel_plans: Vec<ScriptedTunnel>,
            allocated_port: u16,
        ) -> Self {
            Self {
                probe_results: Mutex::new(probe_results.into()),
                tunnel_plans: Mutex::new(tunnel_plans.into()),
                allocated_port,
                probe_calls: AtomicUsize::new(0),
                spawned_ports: Mutex::new(Vec::new()),
            }
        }
    }

    impl SshRunner for MockSshRunner {
        fn probe_connection_bytes(
            &self,
            config: &RemoteSshConfig,
        ) -> Result<Vec<u8>, RemoteSshError> {
            self.probe_calls.fetch_add(1, Ordering::SeqCst);
            self.probe_results
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| {
                    Err(RemoteSshError::ProbeFailed {
                        target: config.target.clone(),
                        detail: "no scripted probe result".to_owned(),
                    })
                })
        }

        fn spawn_tunnel(
            &self,
            _config: &RemoteSshConfig,
            local_port: u16,
            remote_port: u16,
        ) -> Result<SshTunnelProcess, RemoteSshError> {
            self.spawned_ports
                .lock()
                .unwrap()
                .push((local_port, remote_port));
            match self
                .tunnel_plans
                .lock()
                .unwrap()
                .pop_front()
                .expect("scripted tunnel plan")
            {
                ScriptedTunnel::Ready { killed } => Ok(SshTunnelProcess::new(
                    Box::new(FakeChild::running(killed)),
                    Arc::new(Mutex::new(Vec::new())),
                )),
                ScriptedTunnel::ExitedEarly { stderr, killed } => Ok(SshTunnelProcess::new(
                    Box::new(FakeChild::already_exited(killed, failure_exit_status())),
                    Arc::new(Mutex::new(stderr.into_bytes())),
                )),
            }
        }

        fn allocate_local_port(&self) -> Result<u16, RemoteSshError> {
            Ok(self.allocated_port)
        }

        fn probe_local_forward(&self, local_port: u16, _timeout: Duration) -> bool {
            local_port == self.allocated_port
        }
    }

    #[test]
    fn target_validation_rejects_option_injection_and_control_chars() {
        for bad in [
            "",
            "-oProxyCommand=id",
            "-Jjump",
            "alice@host\nProxyCommand=id",
            "alice@host\0extra",
            " alice@host",
            "alice@host ",
            "alice@host extra",
        ] {
            let err = RemoteSshConfig::new(bad, None).expect_err("bad target must fail");
            assert!(err.is_terminal(), "{bad:?} error must be terminal: {err}");
        }
        let ok = RemoteSshConfig::new("alice@devbox.internal", Some("/srv/my home/.metis/".into()))
            .expect("valid target and remote home with spaces");
        assert_eq!(
            ok.host_id(),
            "ssh:alice@devbox.internal?home=/srv/my home/.metis"
        );
        let default_home = RemoteSshConfig::new("alice@devbox.internal", None).expect("default");
        assert_eq!(default_home.host_id(), "ssh:alice@devbox.internal");
        let root_home =
            RemoteSshConfig::new("alice@devbox.internal", Some("///".to_owned())).expect("root");
        assert_eq!(root_home.normalized_remote_home().as_deref(), Some("/"));
        assert_eq!(root_home.host_id(), "ssh:alice@devbox.internal?home=/");

        for bad_home in ["", "/srv/home\nrm -rf /", "/srv/home\0x"] {
            let err = RemoteSshConfig::new("alice@devbox", Some(bad_home.to_owned()))
                .expect_err("bad remote_home must fail");
            assert!(err.is_terminal());
        }
    }

    #[test]
    fn ssh_binary_and_command_args_construction_match_platform_contract() {
        let windows_default =
            resolve_ssh_binary_with(None, true, Some(Path::new("C:\\Windows")), |path| {
                path == Path::new("C:\\Windows")
                    .join("System32")
                    .join("OpenSSH")
                    .join("ssh.exe")
            });
        assert_eq!(
            windows_default,
            Path::new("C:\\Windows")
                .join("System32")
                .join("OpenSSH")
                .join("ssh.exe")
        );
        let windows_fallback =
            resolve_ssh_binary_with(None, true, Some(Path::new("C:\\Windows")), |_| false);
        assert_eq!(windows_fallback, PathBuf::from("ssh.exe"));
        let unix_default = resolve_ssh_binary_with(None, false, None, |_| false);
        assert_eq!(unix_default, PathBuf::from("ssh"));
        let explicit = resolve_ssh_binary_with(
            Some(Path::new("/opt/ssh")),
            true,
            Some(Path::new("C:\\Windows")),
            |_| true,
        );
        assert_eq!(explicit, PathBuf::from("/opt/ssh"));

        let default_cfg = RemoteSshConfig::new("devbox", None).expect("config");
        let probe_args = build_probe_args(&default_cfg, 12);
        assert_eq!(
            probe_args,
            vec![
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=12",
                "-o",
                "ServerAliveInterval=15",
                "-o",
                "ServerAliveCountMax=3",
                "--",
                "devbox",
                "sh -c 'cat -- \"$HOME/.metis/host/connection.json\"'",
            ]
        );

        let custom_cfg =
            RemoteSshConfig::new("devbox", Some("/opt/team's metis/$(id)/".to_owned()))
                .expect("config");
        assert_eq!(
            build_probe_remote_command(custom_cfg.remote_home.as_deref()),
            "sh -c 'IFS= read -r home && cat -- \"$home/host/connection.json\"'"
        );
        assert_eq!(
            probe_stdin_payload(custom_cfg.remote_home.as_deref()).as_deref(),
            Some("/opt/team's metis/$(id)\n")
        );
        assert_eq!(probe_stdin_payload(Some("/")).as_deref(), Some("\n"));
        assert_eq!(probe_stdin_payload(None), None);

        let tunnel_args = build_tunnel_args(&default_cfg, 54321, 38123, 12);
        assert_eq!(
            tunnel_args,
            vec![
                "-N",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=12",
                "-o",
                "ExitOnForwardFailure=yes",
                "-o",
                "ServerAliveInterval=15",
                "-o",
                "ServerAliveCountMax=3",
                "-L",
                "127.0.0.1:54321:127.0.0.1:38123",
                "--",
                "devbox",
            ]
        );
    }

    #[test]
    fn establish_rewrites_auth_url_port_and_drop_kills_local_child() {
        let killed = Arc::new(AtomicBool::new(false));
        let runner = MockSshRunner::new(
            vec![Ok(valid_connection_bytes(41234, "launch-secret-1"))],
            vec![ScriptedTunnel::Ready {
                killed: Arc::clone(&killed),
            }],
            55123,
        );
        let config = RemoteSshConfig::new("alice@prod-box", None)
            .expect("config")
            .with_connect_timeout(Duration::from_secs(5));
        let clock = FakeClock::new();

        let established = establish_remote_tunnel_with(&config, &runner, &clock)
            .expect("establish remote tunnel");
        assert_eq!(
            established.auth_url,
            "http://127.0.0.1:55123/connect?token=launch-secret-1"
        );
        assert_eq!(established.guard.local_port(), 55123);
        assert_eq!(*runner.spawned_ports.lock().unwrap(), vec![(55123, 41234)]);
        assert!(!killed.load(Ordering::SeqCst));

        drop(established);
        assert!(
            killed.load(Ordering::SeqCst),
            "dropping SshTunnelGuard must terminate the local ssh child"
        );
    }

    #[test]
    fn protocol_mismatch_fails_immediately_without_retry() {
        let legacy = serde_json::to_vec(&json!({
            "version": "0.0.1",
            "mode": "service",
            "pid": 100,
            "instance": 1,
            "startedAt": 1,
            "webUrl": "http://127.0.0.1:41000/",
            "authUrl": "http://127.0.0.1:41000/connect?token=t",
            "controlAddress": "127.0.0.1:41001",
        }))
        .expect("legacy json");
        let runner = MockSshRunner::new(vec![Ok(legacy)], vec![], 55000);
        let config = RemoteSshConfig::new("alice@oldbox", None)
            .expect("config")
            .with_connect_timeout(Duration::from_secs(10));
        let clock = FakeClock::new();

        let err = establish_remote_tunnel_with(&config, &runner, &clock)
            .expect_err("legacy protocol must fail immediately");
        assert!(matches!(err, RemoteSshError::MissingProtocol { .. }));
        assert!(err.is_terminal());
        assert_eq!(runner.probe_calls.load(Ordering::SeqCst), 1);

        let future = serde_json::to_vec(&json!({
            "protocol": 99,
            "version": "9.0.0",
            "mode": "service",
            "pid": 100,
            "instance": 1,
            "startedAt": 1,
            "webUrl": "http://127.0.0.1:41000/",
            "authUrl": "http://127.0.0.1:41000/connect?token=t",
            "controlAddress": "127.0.0.1:41001",
        }))
        .expect("future json");
        let runner = MockSshRunner::new(vec![Ok(future)], vec![], 55000);
        let err = establish_remote_tunnel_with(&config, &runner, &clock)
            .expect_err("unsupported protocol must fail immediately");
        assert!(matches!(err, RemoteSshError::UnsupportedProtocol { .. }));
        assert!(err.is_terminal());
        assert_eq!(runner.probe_calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn early_tunnel_exit_redacts_stderr_and_retries_until_remote_host_recovers() {
        let killed_first = Arc::new(AtomicBool::new(false));
        let killed_second = Arc::new(AtomicBool::new(false));
        let runner = MockSshRunner::new(
            vec![
                Err(RemoteSshError::ProbeFailed {
                    target: "devbox".to_owned(),
                    detail: "connection.json missing during restart".to_owned(),
                }),
                Ok(valid_connection_bytes(42001, "tok-old")),
                Ok(valid_connection_bytes(42002, "tok-new")),
            ],
            vec![
                ScriptedTunnel::ExitedEarly {
                    stderr: "channel 1: open failed Authorization: Bearer super-secret-token"
                        .to_owned(),
                    killed: Arc::clone(&killed_first),
                },
                ScriptedTunnel::Ready {
                    killed: Arc::clone(&killed_second),
                },
            ],
            55222,
        );
        let config = RemoteSshConfig::new("devbox", None)
            .expect("config")
            .with_connect_timeout(Duration::from_secs(5));
        let clock = FakeClock::new();

        let established = establish_remote_tunnel_with(&config, &runner, &clock)
            .expect("retries recover once remote Host finishes restarting");
        assert_eq!(runner.probe_calls.load(Ordering::SeqCst), 3);
        assert_eq!(
            established.auth_url,
            "http://127.0.0.1:55222/connect?token=tok-new"
        );
        drop(established);
        assert!(killed_second.load(Ordering::SeqCst));

        // Also verify timeout surfaces redacted stderr without leaking secret tokens.
        let secret = "super-secret-bearer-token-999";
        let failing_runner = MockSshRunner::new(
            vec![Ok(valid_connection_bytes(42001, "tok-1"))],
            vec![ScriptedTunnel::ExitedEarly {
                stderr: format!("bind failed: Authorization: Bearer {secret}"),
                killed: Arc::new(AtomicBool::new(false)),
            }],
            55223,
        );
        let short_config = RemoteSshConfig::new("devbox", None)
            .expect("config")
            .with_connect_timeout(Duration::from_millis(20));
        let short_clock = FakeClock::new();
        let err = establish_remote_tunnel_with(&short_config, &failing_runner, &short_clock)
            .expect_err("short timeout after early exit");
        let rendered = err.to_string();
        assert!(
            !rendered.contains(secret),
            "error must redact secrets from ssh stderr: {rendered}"
        );
        assert!(
            rendered.contains("[redacted]"),
            "error should retain redacted stderr marker: {rendered}"
        );
    }

    #[test]
    fn spawn_not_found_and_permission_denied_fail_fast_without_retry() {
        for kind in [io::ErrorKind::NotFound, io::ErrorKind::PermissionDenied] {
            let runner = MockSshRunner::new(
                vec![Err(RemoteSshError::Spawn {
                    program: PathBuf::from("missing-ssh"),
                    source: io::Error::new(kind, "cannot exec"),
                })],
                vec![],
                55300,
            );
            let config = RemoteSshConfig::new("devbox", None)
                .expect("config")
                .with_connect_timeout(Duration::from_secs(30));
            let clock = FakeClock::new();

            let err = establish_remote_tunnel_with(&config, &runner, &clock)
                .expect_err("terminal spawn error must fail immediately");
            assert!(err.is_terminal(), "{kind:?} must be terminal");
            assert!(matches!(err, RemoteSshError::Spawn { .. }));
            assert_eq!(runner.probe_calls.load(Ordering::SeqCst), 1);
        }

        let transient = RemoteSshError::Spawn {
            program: PathBuf::from("ssh"),
            source: io::Error::new(io::ErrorKind::Interrupted, "EINTR"),
        };
        assert!(!transient.is_terminal());
    }

    #[cfg(unix)]
    #[test]
    fn tunnel_timeout_terminates_live_child_with_open_stderr_without_deadlocking() {
        struct HangingTunnelRunner {
            remote_port: u16,
            local_port: u16,
        }

        impl SshRunner for HangingTunnelRunner {
            fn probe_connection_bytes(
                &self,
                _config: &RemoteSshConfig,
            ) -> Result<Vec<u8>, RemoteSshError> {
                Ok(valid_connection_bytes(self.remote_port, "tok-timeout"))
            }

            fn spawn_tunnel(
                &self,
                _config: &RemoteSshConfig,
                _local_port: u16,
                _remote_port: u16,
            ) -> Result<SshTunnelProcess, RemoteSshError> {
                // Emits stderr and sleeps forever holding stderr open.
                let mut cmd = Command::new("sh");
                cmd.args(["-c", "echo 'forwarding still pending' >&2; sleep 60"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped());
                let child = spawn_contained_ssh(cmd).expect("spawn sleeping child");
                Ok(SshTunnelProcess::from_spawned(child))
            }

            fn allocate_local_port(&self) -> Result<u16, RemoteSshError> {
                Ok(self.local_port)
            }

            fn probe_local_forward(&self, _local_port: u16, _timeout: Duration) -> bool {
                false
            }
        }

        let runner = HangingTunnelRunner {
            remote_port: 43001,
            local_port: 55401,
        };
        let config = RemoteSshConfig::new("devbox", None)
            .expect("config")
            .with_connect_timeout(Duration::from_millis(500));
        let started = Instant::now();
        let err = establish_remote_tunnel_with(&config, &runner, &SystemPlatform)
            .expect_err("unready tunnel must time out cleanly");
        let elapsed = started.elapsed();

        assert!(
            matches!(err, RemoteSshError::Timeout { .. }),
            "expected Timeout, got {err:?}"
        );
        assert!(
            elapsed < Duration::from_secs(5),
            "timeout must terminate child and return promptly without deadlocking (took {elapsed:?})"
        );
        assert!(
            err.to_string().contains("forwarding still pending"),
            "timeout error should preserve collected stderr: {err}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn stdin_probe_reads_special_paths_safely_and_enforces_timeout_and_size_cap() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let base =
            std::env::temp_dir().join(format!("metis-probe-test-{}-{unique}", std::process::id()));
        let tricky_home = base.join("team's $(echo INJECTED) `id` home");
        let host_dir = tricky_home.join(HOST_HOME_NAME);
        std::fs::create_dir_all(&host_dir).expect("create tricky host dir");
        let expected = valid_connection_bytes(44111, "tok-safe");
        std::fs::write(host_dir.join(CONNECTION_FILE_NAME), &expected).expect("write fixture");

        let home_str = format!("{}/", tricky_home.display());
        let remote_cmd = build_probe_remote_command(Some(&home_str));
        let stdin_payload = probe_stdin_payload(Some(&home_str));

        // Simulate SSH passing `remote_cmd` to a login shell with stdin carrying the path.
        let mut cmd = Command::new("sh");
        cmd.args(["-c", &remote_cmd]);
        let actual = run_bounded_probe(
            cmd,
            Path::new("sh"),
            "devbox",
            stdin_payload.as_deref(),
            Duration::from_secs(5),
        )
        .expect("stdin-based probe reads tricky path safely");
        assert_eq!(actual, expected);

        // Oversized stdout must be rejected promptly without buffering unbounded bytes.
        let mut big_cmd = Command::new("sh");
        big_cmd.args(["-c", "head -c 200000 /dev/zero | tr '\\0' 'a'"]);
        let err = run_bounded_probe(
            big_cmd,
            Path::new("sh"),
            "devbox",
            None,
            Duration::from_secs(5),
        )
        .expect_err("oversized probe output must fail");
        assert!(
            matches!(err, RemoteSshError::InvalidConnection { .. }),
            "expected InvalidConnection for oversized stdout, got {err:?}"
        );

        // Hanging probe must be killed within connect_timeout.
        let mut hang_cmd = Command::new("sh");
        hang_cmd.args(["-c", "sleep 60"]);
        let started = Instant::now();
        let err = run_bounded_probe(
            hang_cmd,
            Path::new("sh"),
            "devbox",
            None,
            Duration::from_millis(120),
        )
        .expect_err("hanging probe must time out");
        assert!(
            matches!(err, RemoteSshError::Timeout { .. }),
            "expected Timeout for hanging probe, got {err:?}"
        );
        assert!(started.elapsed() < Duration::from_secs(5));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn stderr_reader_drains_past_cap_without_blocking_long_lived_child() {
        // Write 128 KiB (well above the 8 KiB capture cap and typical 64 KiB
        // OS pipe buffer) to stderr; the child must exit cleanly with status 0
        // instead of blocking or dying from SIGPIPE.
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "head -c 131072 /dev/zero | tr '\\0' 'x' >&2"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let child = spawn_contained_ssh(cmd).expect("spawn noisy stderr child");
        let mut process = SshTunnelProcess::from_spawned(child);

        let deadline = Instant::now() + Duration::from_secs(5);
        let status = loop {
            if let Some(status) = process.try_wait().expect("try_wait") {
                break status;
            }
            assert!(
                Instant::now() < deadline,
                "noisy stderr child blocked because stderr pipe was not drained"
            );
            thread::sleep(Duration::from_millis(10));
        };
        assert!(status.success(), "child should exit cleanly: {status}");
        let collected = process.redacted_stderr(true);
        assert_eq!(collected.len(), MAX_SSH_STDERR_BYTES);
    }
}
