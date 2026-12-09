//! Persistent Host lifecycle used by the headless command-line entry point.
//!
//! The connection file is the handoff between the supervised Host and clients.
//! It contains launch credentials, so it is never copied to terminal output or
//! logs and is removed after the listener stops.

use std::{
    fs::{self, File, OpenOptions, TryLockError},
    future::Future,
    io::{self, Write},
    net::SocketAddr,
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde_json::{Value, json};

pub use crate::runtime::SUPPORTED_HOST_PROTOCOL;
use crate::{
    Error, Result,
    runtime::{
        DshRuntime, DshRuntimeConfig, DshSupervisor, RuntimeControlTarget, RuntimePlatform,
        request_runtime_stop,
    },
    session_transport::ReleaseVersion,
};

/// Name of the fixed Host home below `METIS_HOME`.
pub const HOST_HOME_NAME: &str = "host";
/// Name of the lock shared by service and desktop-owned Hosts.
pub const HOST_LOCK_FILE_NAME: &str = "host.lock";
/// Name of the per-home file containing the current Host launch credentials.
pub const CONNECTION_FILE_NAME: &str = "connection.json";
/// Maximum accepted size of a published `connection.json` document.
pub const MAX_CONNECTION_BYTES: u64 = 64 * 1024;
/// Name of the marker created in each secured Host state root.
pub const STATE_ROOT_MARKER_NAME: &str = ".metis-state-root";
/// Compile-time build identifier embedded from `METIS_BUILD_SHA` (typically the
/// 12-character Git commit SHA, or `"unknown"` when unavailable).
pub const BUILD_ID: &str = env!("METIS_BUILD_SHA");
/// Short-lived layout negotiation lock, keyed only by canonical Host home.
const LAYOUT_LOCK_FILE_NAME: &str = ".metis-layout.lock";
const CREDENTIALS_FILE_NAME: &str = "credentials.yaml";
const MAX_BUILD_ID_BYTES: usize = 64;

/// Return the build identifier compiled into this executable.
#[must_use]
pub const fn current_build_id() -> &'static str {
    BUILD_ID
}

#[cfg(any(windows, test))]
fn extended_path_display(wide: &[u16]) -> Option<Vec<u16>> {
    const PREFIX: [u16; 4] = [92, 92, 63, 92];
    const UNC: [u16; 4] = [85, 78, 67, 92];
    if !wide.starts_with(&PREFIX) {
        return None;
    }
    if wide.get(4..8) == Some(UNC.as_slice()) {
        let mut display = vec![92, 92];
        display.extend_from_slice(&wide[8..]);
        return Some(display);
    }
    if wide
        .get(4)
        .is_some_and(|c| (65..=90).contains(c) || (97..=122).contains(c))
        && wide.get(5) == Some(&58)
    {
        return Some(wide[4..].to_vec());
    }
    None
}

#[cfg(windows)]
pub(crate) fn canonical_display_path(path: PathBuf) -> PathBuf {
    use std::os::windows::ffi::{OsStrExt as _, OsStringExt as _};

    let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    match extended_path_display(&wide) {
        Some(display) => std::ffi::OsString::from_wide(&display).into(),
        None => path,
    }
}

#[cfg(not(windows))]
pub(crate) fn canonical_display_path(path: PathBuf) -> PathBuf {
    path
}

// icacls cannot atomically replace arbitrary existing ACEs with one principal.
// Windows PowerShell ships with the .NET ACL API needed to fail closed here.
#[cfg(any(windows, test))]
const WINDOWS_ACL_SCRIPT: &str = r"
$ErrorActionPreference = 'Stop'
$target = $env:METIS_ACL_TARGET
$item = Get-Item -LiteralPath $target -Force
$acl = Get-Acl -LiteralPath $target
$acl.SetAccessRuleProtection($true, $false)
foreach ($existing in @($acl.Access)) {
    $acl.RemoveAccessRuleAll($existing)
}
$inheritance = [System.Security.AccessControl.InheritanceFlags]::None
if ($item.PSIsContainer) {
    $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
}
$rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
    [System.Security.Principal.WindowsIdentity]::GetCurrent().User,
    [System.Security.AccessControl.FileSystemRights]::FullControl,
    $inheritance,
    [System.Security.AccessControl.PropagationFlags]::None,
    [System.Security.AccessControl.AccessControlType]::Allow
)
$acl.AddAccessRule($rule)
Set-Acl -LiteralPath $target -AclObject $acl

# A successful Set-Acl call is not proof of the resulting descriptor. Verify
# the exact private ACE and, for directories, its child inheritance contract.
$verified = Get-Acl -LiteralPath $target
$rules = @($verified.Access)
if (-not $verified.AreAccessRulesProtected -or $rules.Count -ne 1) {
    throw 'Metis private path retained inherited or additional access rules'
}
$actual = $rules[0]
$current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
if ($actual.IsInherited -or
    $actual.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -ne $current.Value -or
    $actual.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or
    ($actual.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::FullControl) -ne [System.Security.AccessControl.FileSystemRights]::FullControl -or
    $actual.InheritanceFlags -ne $inheritance -or
    $actual.PropagationFlags -ne [System.Security.AccessControl.PropagationFlags]::None) {
    throw 'Metis private path ACL verification failed'
}
";

#[cfg(not(windows))]
#[allow(clippy::unnecessary_wraps)] // Same fallible contract as the Windows implementation.
pub(crate) fn secure_private_path(_path: &Path) -> io::Result<()> {
    Ok(())
}

#[cfg(windows)]
pub(crate) fn secure_private_path(path: &Path) -> io::Result<()> {
    use std::os::windows::process::CommandExt as _;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    // Windows PowerShell 5.1's FileSystem provider rejects bare `\\?\` verbatim paths.
    let target = canonical_display_path(path.to_path_buf());
    let output = std::process::Command::new("powershell.exe")
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            WINDOWS_ACL_SCRIPT,
        ])
        // Inheriting a PowerShell 7 (`pwsh`) PSModulePath breaks Windows
        // PowerShell 5.1 autoloading of Microsoft.PowerShell.Security.
        .env_remove("PSModulePath")
        .env("METIS_ACL_TARGET", &target)
        .creation_flags(CREATE_NO_WINDOW)
        .output()?;
    if output.status.success() {
        return Ok(());
    }
    Err(io::Error::other(format!(
        "Windows ACL update failed for `{}`: {}",
        path.display(),
        String::from_utf8_lossy(&output.stderr).trim()
    )))
}

#[cfg(unix)]
fn check_private_regular_metadata(metadata: &fs::Metadata, label: &str) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt as _;

    if !metadata.file_type().is_file() || metadata.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{label} is not a regular file"),
        ));
    }
    if metadata.permissions().mode() & 0o077 != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("{label} is accessible by other users"),
        ));
    }
    Ok(())
}

#[cfg(not(unix))]
fn check_private_regular_metadata(metadata: &fs::Metadata, label: &str) -> io::Result<()> {
    if !metadata.file_type().is_file() || metadata.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{label} is not a regular file"),
        ));
    }
    Ok(())
}

fn check_existing_private_file(path: &Path, label: &str) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            check_private_regular_metadata(&metadata, label)?;
            Ok(true)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

#[cfg(unix)]
fn unix_nofollow_flag() -> i32 {
    // Reject symlinks atomically in open(2) rather than relying solely on lstat.
    // Explicit per-target O_NOFOLLOW constants avoid adding a direct `libc`
    // dependency to this crate while keeping exact kernel ABI values.
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    ))]
    {
        0x0100
    }
    #[cfg(all(
        any(target_os = "linux", target_os = "android"),
        any(
            target_arch = "powerpc",
            target_arch = "powerpc64",
            target_arch = "arm",
            target_arch = "aarch64",
            target_arch = "m68k"
        )
    ))]
    {
        0o100_000
    }
    #[cfg(all(
        any(target_os = "linux", target_os = "android"),
        any(target_arch = "mips", target_arch = "mips64")
    ))]
    {
        0o200_000
    }
    #[cfg(all(
        any(target_os = "linux", target_os = "android"),
        any(target_arch = "sparc", target_arch = "sparc64")
    ))]
    {
        0x20000
    }
    #[cfg(all(
        any(target_os = "linux", target_os = "android"),
        any(
            target_arch = "x86",
            target_arch = "x86_64",
            target_arch = "riscv32",
            target_arch = "riscv64",
            target_arch = "s390x",
            target_arch = "loongarch64"
        )
    ))]
    {
        0o400_000
    }
}

#[cfg(unix)]
fn is_nofollow_symlink_error(error: &io::Error) -> bool {
    let Some(raw) = error.raw_os_error() else {
        return false;
    };
    let errno = nix::errno::Errno::from_raw(raw);
    #[cfg(any(target_os = "freebsd", target_os = "dragonfly"))]
    {
        matches!(errno, nix::errno::Errno::ELOOP | nix::errno::Errno::EMLINK)
    }
    #[cfg(not(any(target_os = "freebsd", target_os = "dragonfly")))]
    {
        errno == nix::errno::Errno::ELOOP
    }
}

#[cfg(not(unix))]
fn is_nofollow_symlink_error(_error: &io::Error) -> bool {
    false
}

/// Open or create a private lock file without rewriting Windows ACLs on every
/// contended retry; returns `(file, created)` so callers only invoke
/// `secure_private_path` on creation or once they win ownership of the lock.
pub(crate) fn open_private_lock_file(path: &Path, label: &str) -> io::Result<(File, bool)> {
    let mut create_options = OpenOptions::new();
    create_options.read(true).write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        create_options
            .mode(0o600)
            .custom_flags(unix_nofollow_flag());
    }
    match create_options.open(path) {
        Ok(lock) => {
            check_private_regular_metadata(&lock.metadata()?, label)?;
            return Ok((lock, true));
        }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }

    let lock = open_existing_private_lock_file(path, label)?;
    Ok((lock, false))
}

/// Open an existing private file for read-only inspection after enforcing
/// regular-file, no-symlink, and Unix `0o077 == 0` permission checks.
pub(crate) fn open_existing_private_readonly_file(path: &Path, label: &str) -> io::Result<File> {
    open_existing_private_file_with_write(path, label, false)
}

/// Open an existing private lock file for read-write locking after enforcing
/// regular-file, no-symlink, and Unix `0o077 == 0` permission checks.
pub fn open_existing_private_lock_file(path: &Path, label: &str) -> io::Result<File> {
    open_existing_private_file_with_write(path, label, true)
}

fn open_existing_private_file_with_write(
    path: &Path,
    label: &str,
    write: bool,
) -> io::Result<File> {
    if !check_existing_private_file(path, label)? {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("{label} is missing"),
        ));
    }
    let mut options = OpenOptions::new();
    options.read(true).write(write);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.custom_flags(unix_nofollow_flag());
    }
    let file = options.open(path).map_err(|error| {
        if is_nofollow_symlink_error(&error) {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("{label} is not a regular file"),
            )
        } else {
            error
        }
    })?;
    // Re-verify the opened descriptor with fstat so a pre-existing file or
    // racing replacement cannot bypass regular-file or 0600 checks.
    check_private_regular_metadata(&file.metadata()?, label)?;
    Ok(file)
}

fn state_root_marker(root: &Path) -> PathBuf {
    root.join(STATE_ROOT_MARKER_NAME)
}

fn open_private_lock(path: &Path) -> Result<(File, bool)> {
    open_private_lock_file(path, "the Host lock file").map_err(|source| Error::RuntimePrepare {
        path: path.to_owned(),
        source,
    })
}

struct LayoutNegotiationGuard {
    _file: File,
}

impl LayoutNegotiationGuard {
    fn acquire(home: &Path) -> Result<Self> {
        let path = home.join(LAYOUT_LOCK_FILE_NAME);
        let (file, created) = open_private_lock(&path)?;
        if created {
            secure_private_path(&path).map_err(|source| Error::RuntimePrepare {
                path: path.clone(),
                source,
            })?;
        }
        file.lock().map_err(|source| Error::RuntimePrepare {
            path: path.clone(),
            source,
        })?;
        if !created {
            secure_private_path(&path).map_err(|source| Error::RuntimePrepare { path, source })?;
        }
        Ok(Self { _file: file })
    }
}

struct StateRootMarker {
    path: PathBuf,
    created: bool,
    committed: bool,
}

impl StateRootMarker {
    fn commit(mut self) {
        self.committed = true;
    }
}

impl Drop for StateRootMarker {
    fn drop(&mut self) {
        if self.created
            && !self.committed
            && let Err(error) = fs::remove_file(&self.path)
            && error.kind() != io::ErrorKind::NotFound
        {
            tracing::warn!(
                %error,
                path = %self.path.display(),
                "failed to roll back an uncommitted Host state-root marker"
            );
        }
    }
}

fn ensure_state_root_marker(root: &Path) -> Result<StateRootMarker> {
    let marker = state_root_marker(root);
    let result = (|| -> std::result::Result<StateRootMarker, io::Error> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        let created = match options.open(&marker) {
            Ok(_) => true,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                let metadata = fs::symlink_metadata(&marker)?;
                check_private_regular_metadata(&metadata, "the Metis state-root marker")?;
                false
            }
            Err(error) => return Err(error),
        };
        let state = StateRootMarker {
            path: marker.clone(),
            created,
            committed: false,
        };
        secure_private_path(&marker)?;
        Ok(state)
    })();
    result.map_err(|source| Error::RuntimePrepare {
        path: marker,
        source,
    })
}

/// The explicitly designated, stable state root used for inherited ACLs.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HostStateRoot {
    /// `METIS_HOME`, the dedicated parent of its fixed `host` directory.
    DedicatedParent,
    /// An explicit `--home`, itself a dedicated self-contained state root.
    DedicatedHome,
}

fn resolve_state_root(home: &Path, root_kind: HostStateRoot) -> Result<PathBuf> {
    let root = match root_kind {
        HostStateRoot::DedicatedParent => home
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .ok_or_else(|| Error::RuntimePrepare {
                path: home.to_owned(),
                source: io::Error::new(io::ErrorKind::InvalidInput, "Host home has no state root"),
            })?
            .to_owned(),
        HostStateRoot::DedicatedHome => home.to_owned(),
    };
    let conflicting_marker = match root_kind {
        HostStateRoot::DedicatedParent => Some(state_root_marker(home)),
        HostStateRoot::DedicatedHome => home.parent().map(state_root_marker),
    };
    if let Some(marker) = conflicting_marker {
        match fs::symlink_metadata(&marker) {
            Ok(_) => {
                return Err(Error::RuntimePrepare {
                    path: home.to_owned(),
                    source: io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "a fixed Host home cannot also be a dedicated state root",
                    ),
                });
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(source) => {
                return Err(Error::RuntimePrepare {
                    path: home.to_owned(),
                    source,
                });
            }
        }
    }
    Ok(root)
}

fn prepare_state_root(home: &Path, state_root: &Path) -> Result<StateRootMarker> {
    // Secure the designated root before dsh can create credentials or their
    // temporary files. DedicatedHome never targets its arbitrary parent.
    secure_private_path(state_root).map_err(|source| Error::RuntimePrepare {
        path: state_root.to_owned(),
        source,
    })?;
    if state_root != home {
        secure_private_path(home).map_err(|source| Error::RuntimePrepare {
            path: home.to_owned(),
            source,
        })?;
    }
    let marker = ensure_state_root_marker(state_root)?;

    // Verify any existing credentials document before d-sh starts. On Unix
    // this fails closed on symlinks and group/world permissions; on Windows it
    // restricts a file that predates the private state root.
    let credentials = state_root.join(CREDENTIALS_FILE_NAME);
    if check_existing_private_file(&credentials, "the credentials path").map_err(|source| {
        Error::RuntimePrepare {
            path: credentials.clone(),
            source,
        }
    })? {
        secure_private_path(&credentials).map_err(|source| Error::RuntimePrepare {
            path: credentials,
            source,
        })?;
    }
    Ok(marker)
}

/// The lifecycle that owns the running Host.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HostMode {
    Service,
    Private,
}

impl HostMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Service => "service",
            Self::Private => "private",
        }
    }
}

/// Exclusive ownership of one canonical Host home and its connection file.
/// Durable state is never removed. The OS also releases the lock on process death.
#[derive(Debug)]
pub(crate) struct HostState {
    home: PathBuf,
    state_root: PathBuf,
    connection_file: PathBuf,
    published: bool,
    stopping: bool,
    lock: Option<File>,
}

impl HostState {
    pub(crate) fn acquire(home: &Path) -> Result<Self> {
        Self::acquire_with_root(home, HostStateRoot::DedicatedParent)
    }

    pub(crate) fn acquire_with_root(home: &Path, root_kind: HostStateRoot) -> Result<Self> {
        Self::acquire_with_root_inner(home, root_kind, || {}, || {})
    }

    fn acquire_with_root_inner(
        home: &Path,
        root_kind: HostStateRoot,
        before_negotiation: impl FnOnce(),
        after_negotiation: impl FnOnce(),
    ) -> Result<Self> {
        fs::create_dir_all(home).map_err(|source| Error::RuntimePrepare {
            path: home.to_owned(),
            source,
        })?;
        let home = canonical_display_path(fs::canonicalize(home).map_err(|source| {
            Error::RuntimePrepare {
                path: home.to_owned(),
                source,
            }
        })?);
        before_negotiation();
        // Layout selection and marker installation are serialized independently
        // of the selected root. The contractual root lock is acquired before this
        // short-lived guard is released, and owns the actual Host lifetime.
        let negotiation = LayoutNegotiationGuard::acquire(&home)?;
        after_negotiation();
        let state_root = resolve_state_root(&home, root_kind)?;
        let marker = prepare_state_root(&home, &state_root)?;

        let lock_path = state_root.join(HOST_LOCK_FILE_NAME);
        let (lock, created) = open_private_lock(&lock_path)?;
        if created {
            secure_private_path(&lock_path).map_err(|source| Error::RuntimePrepare {
                path: lock_path.clone(),
                source,
            })?;
        }
        match lock.try_lock() {
            Ok(()) => {
                if !created {
                    secure_private_path(&lock_path).map_err(|source| Error::RuntimePrepare {
                        path: lock_path.clone(),
                        source,
                    })?;
                }
            }
            Err(TryLockError::WouldBlock) => {
                return Err(Error::RuntimeAlreadyRunning { home });
            }
            Err(TryLockError::Error(source)) => {
                return Err(Error::RuntimePrepare {
                    path: lock_path,
                    source,
                });
            }
        }

        // Ownership makes a file left by a crashed predecessor stale. Aliases
        // resolve before this lock, so no contender can remove a live file.
        let connection_file = home.join(CONNECTION_FILE_NAME);
        match fs::remove_file(&connection_file) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(source) => {
                return Err(Error::RuntimeConnection {
                    path: connection_file,
                    source,
                });
            }
        }
        marker.commit();
        drop(negotiation);
        Ok(Self {
            home,
            state_root,
            connection_file,
            published: false,
            stopping: false,
            lock: Some(lock),
        })
    }

    pub(crate) fn home(&self) -> &Path {
        &self.home
    }

    pub(crate) fn publish(
        &mut self,
        runtime: &DshRuntime,
        mode: HostMode,
        started_at: SystemTime,
    ) -> Result<()> {
        // Fake process fixtures do not boot d-sh and therefore have no
        // credential document. When present, enforce owner-only permissions
        // (and explicit Windows ACE) before publishing connection metadata.
        let credentials = self.state_root.join(CREDENTIALS_FILE_NAME);
        if check_existing_private_file(&credentials, "the credentials path").map_err(|source| {
            Error::RuntimePrepare {
                path: credentials.clone(),
                source,
            }
        })? {
            secure_private_path(&credentials).map_err(|source| Error::RuntimePrepare {
                path: credentials,
                source,
            })?;
        }
        let host_pid = runtime
            .host_process_id()
            .expect("a ready Host has reported its process identity");
        let control_address = runtime.control_address().to_string();
        write_connection_file(
            &self.connection_file,
            runtime.web_url(),
            runtime.auth_url(),
            &control_address,
            runtime.protocol(),
            host_pid,
            runtime.id(),
            mode,
            started_at,
        )?;
        self.published = true;
        Ok(())
    }

    pub(crate) fn connection_file(&self) -> &Path {
        &self.connection_file
    }

    pub(crate) fn should_monitor(&self) -> bool {
        self.lock.is_some() && !self.stopping
    }

    pub(crate) fn stop_monitoring(&mut self) {
        self.stopping = true;
    }

    pub(crate) fn retire(&mut self) -> Result<()> {
        if !self.published || self.lock.is_none() {
            return Ok(());
        }
        match fs::remove_file(&self.connection_file) {
            Ok(()) => {
                self.published = false;
                Ok(())
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                self.published = false;
                Ok(())
            }
            Err(source) => Err(Error::RuntimeConnection {
                path: self.connection_file.clone(),
                source,
            }),
        }
    }

    /// Fail closed when runtime cleanup cannot be verified. Deliberately retain
    /// the OS lock for the rest of this process lifetime; a successor may start
    /// only after this process exits and the OS revokes ownership.
    pub(crate) fn retain_failed_cleanup(&mut self) {
        self.published = false;
        self.stopping = true;
        if let Some(lock) = self.lock.take() {
            std::mem::forget(lock);
        }
    }

    /// Retire while owned, then release even when removal fails. A failed removal
    /// is left for the next lock owner; this former owner must never delete a
    /// connection file subsequently published by that new owner.
    pub(crate) fn retire_and_release(&mut self) -> Result<()> {
        if self.lock.is_none() {
            return Ok(());
        }
        let result = self.retire();
        self.published = false;
        self.stopping = true;
        self.lock.take();
        result
    }
}

impl Drop for HostState {
    fn drop(&mut self) {
        let _ = self.retire_and_release();
    }
}

#[derive(Clone, Copy)]
struct StopDeadline {
    at: Instant,
    timeout: Duration,
}

impl StopDeadline {
    fn new(platform: &dyn RuntimePlatform, timeout: Duration) -> Self {
        Self {
            at: platform.now() + timeout,
            timeout,
        }
    }

    fn remaining(self, platform: &dyn RuntimePlatform, stage: &str) -> Result<Duration> {
        let now = platform.now();
        if now >= self.at {
            return Err(Error::RuntimeShutdownRequest(io::Error::new(
                io::ErrorKind::TimedOut,
                format!("Host stop exceeded {:?} while {stage}", self.timeout),
            )));
        }
        Ok(self.at - now)
    }

    fn sleep(self, platform: &dyn RuntimePlatform, stage: &str) -> Result<()> {
        let remaining = self.remaining(platform, stage)?;
        platform.sleep(Duration::from_millis(10).min(remaining));
        Ok(())
    }
}

fn stop_failure(message: impl Into<String>) -> Error {
    Error::RuntimeShutdownRequest(io::Error::other(message.into()))
}

fn stop_io(context: &str, source: &io::Error) -> Error {
    Error::RuntimeShutdownRequest(io::Error::new(
        source.kind(),
        format!("{context}: {source}"),
    ))
}

/// Validated `connection.json` document published by a compatible Host.
#[derive(Clone, Eq, PartialEq)]
pub struct ConnectionDocument {
    pub published: Vec<u8>,
    pub web_url: String,
    pub auth_url: String,
    pub control_address: SocketAddr,
    pub protocol: u32,
    pub version: ReleaseVersion,
    pub build_id: Option<String>,
    pub pid: u32,
    pub instance: u32,
    pub mode: HostMode,
    pub started_at: u64,
}

impl std::fmt::Debug for ConnectionDocument {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ConnectionDocument")
            .field("web_url", &self.web_url)
            .field("control_address", &self.control_address)
            .field("protocol", &self.protocol)
            .field("version", &self.version)
            .field("build_id", &self.build_id)
            .field("pid", &self.pid)
            .field("instance", &self.instance)
            .field("mode", &self.mode)
            .field("started_at", &self.started_at)
            .finish_non_exhaustive()
    }
}

/// Failure modes while reading or validating a published `connection.json` file.
#[derive(Debug)]
pub enum ConnectionReadError {
    NotFound,
    Io(io::Error),
    NotRegularFile,
    TooLarge,
    InsecurePermissions,
    Invalid(String),
    MissingProtocol {
        version: ReleaseVersion,
        mode: HostMode,
        published: Vec<u8>,
    },
    UnsupportedProtocol {
        protocol: String,
        version: ReleaseVersion,
        mode: HostMode,
        published: Vec<u8>,
    },
}

impl ConnectionReadError {
    /// Human-readable reason without echoing launch credentials or raw file contents.
    #[must_use]
    pub fn reason(&self) -> String {
        match self {
            Self::NotFound => "connection metadata is missing".to_owned(),
            Self::Io(error) => format!("cannot read connection metadata: {error}"),
            Self::NotRegularFile => "connection metadata is not a regular file".to_owned(),
            Self::TooLarge => "connection metadata exceeds the size limit".to_owned(),
            Self::InsecurePermissions => {
                "connection metadata is accessible by other users".to_owned()
            }
            Self::Invalid(reason) => reason.clone(),
            Self::MissingProtocol { version, .. } => format!(
                "legacy Host (release {version}) has no numeric protocol; this executable requires protocol {SUPPORTED_HOST_PROTOCOL}"
            ),
            Self::UnsupportedProtocol {
                protocol, version, ..
            } => format!(
                "incompatible Host uses protocol {protocol} (release {version}); this executable supports protocol {SUPPORTED_HOST_PROTOCOL}"
            ),
        }
    }
}

/// Read the raw bytes of a published `connection.json` after enforcing file-type,
/// size, and Unix ownership/permission boundaries.
pub fn read_connection_bytes(home: &Path) -> std::result::Result<Vec<u8>, ConnectionReadError> {
    use std::io::Read as _;

    let path = home.join(CONNECTION_FILE_NAME);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Err(ConnectionReadError::NotFound);
        }
        Err(error) => return Err(ConnectionReadError::Io(error)),
    };
    if !metadata.file_type().is_file() || metadata.file_type().is_symlink() {
        return Err(ConnectionReadError::NotRegularFile);
    }
    if metadata.len() > MAX_CONNECTION_BYTES {
        return Err(ConnectionReadError::TooLarge);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        if metadata.permissions().mode() & 0o077 != 0 {
            return Err(ConnectionReadError::InsecurePermissions);
        }
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.custom_flags(unix_nofollow_flag());
    }
    let file = options.open(&path).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            ConnectionReadError::NotFound
        } else if is_nofollow_symlink_error(&error) {
            ConnectionReadError::NotRegularFile
        } else {
            ConnectionReadError::Io(error)
        }
    })?;
    let opened = file.metadata().map_err(ConnectionReadError::Io)?;
    if !opened.file_type().is_file() {
        return Err(ConnectionReadError::NotRegularFile);
    }
    if opened.len() > MAX_CONNECTION_BYTES {
        return Err(ConnectionReadError::TooLarge);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        if opened.permissions().mode() & 0o077 != 0 {
            return Err(ConnectionReadError::InsecurePermissions);
        }
    }
    let mut bytes = Vec::new();
    file.take(MAX_CONNECTION_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(ConnectionReadError::Io)?;
    if bytes.len() as u64 > MAX_CONNECTION_BYTES {
        return Err(ConnectionReadError::TooLarge);
    }
    Ok(bytes)
}

/// Validate and parse raw `connection.json` bytes published by a Host.
///
/// Protocol compatibility is exact (`protocol == SUPPORTED_HOST_PROTOCOL`);
/// `version` is sanitized diagnostic-only metadata and never gates compatibility.
pub fn parse_connection_document(
    published: Vec<u8>,
) -> std::result::Result<ConnectionDocument, ConnectionReadError> {
    if published.len() as u64 > MAX_CONNECTION_BYTES {
        return Err(ConnectionReadError::TooLarge);
    }
    let value: Value = serde_json::from_slice(&published).map_err(|_| {
        ConnectionReadError::Invalid("connection metadata is not complete JSON".to_owned())
    })?;
    let object = value.as_object().ok_or_else(|| {
        ConnectionReadError::Invalid("connection metadata is not an object".to_owned())
    })?;
    let text = |key: &str| {
        object
            .get(key)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                ConnectionReadError::Invalid(format!("connection field `{key}` is missing"))
            })
    };
    let mode = match text("mode")? {
        "service" => HostMode::Service,
        "private" => HostMode::Private,
        _ => {
            return Err(ConnectionReadError::Invalid(
                "connection lifecycle mode is unknown".to_owned(),
            ));
        }
    };
    let number = |key: &str| {
        object
            .get(key)
            .and_then(Value::as_u64)
            .and_then(|value| u32::try_from(value).ok())
            .filter(|value| *value > 0)
            .ok_or_else(|| {
                ConnectionReadError::Invalid(format!(
                    "connection field `{key}` is not a process identity"
                ))
            })
    };
    let pid = number("pid")?;
    let instance = number("instance")?;
    let started_at = object
        .get("startedAt")
        .and_then(Value::as_u64)
        .ok_or_else(|| {
            ConnectionReadError::Invalid("connection field `startedAt` is missing".to_owned())
        })?;
    let web_url = text("webUrl")?;
    validate_loopback_url(web_url, false)?;
    let auth_url = text("authUrl")?;
    if auth_url.len() > 8 * 1024
        || auth_url
            .bytes()
            .any(|byte| matches!(byte, b'\t' | b'\r' | b'\n'))
    {
        return Err(ConnectionReadError::Invalid(
            "connection authentication URL is invalid".to_owned(),
        ));
    }
    validate_loopback_url(auth_url, true)?;
    let version = sanitize_release_version(object.get("version"));
    let build_id = sanitize_build_id(object.get("buildId"));
    // Check protocol before `controlAddress` so legacy pre-protocol Hosts that
    // also lack newer fields classify as missing-protocol rather than partial JSON.
    let published = validate_host_protocol(object.get("protocol"), &version, mode, published)?;
    let control_address = parse_loopback_control_address(text("controlAddress")?)?;
    Ok(ConnectionDocument {
        published,
        web_url: web_url.to_owned(),
        auth_url: auth_url.to_owned(),
        control_address,
        protocol: SUPPORTED_HOST_PROTOCOL,
        version,
        build_id,
        pid,
        instance,
        mode,
        started_at,
    })
}

/// Read and validate `connection.json` below a canonical Host home directory.
///
/// Protocol compatibility is exact (`protocol == SUPPORTED_HOST_PROTOCOL`);
/// `version` is sanitized diagnostic-only metadata and never gates compatibility.
pub fn read_connection_document(
    home: &Path,
) -> std::result::Result<ConnectionDocument, ConnectionReadError> {
    let published = read_connection_bytes(home)?;
    parse_connection_document(published)
}

fn validate_host_protocol(
    value: Option<&Value>,
    version: &ReleaseVersion,
    mode: HostMode,
    published: Vec<u8>,
) -> std::result::Result<Vec<u8>, ConnectionReadError> {
    match value {
        None => Err(ConnectionReadError::MissingProtocol {
            version: version.clone(),
            mode,
            published,
        }),
        Some(value) if value.as_u64() == Some(u64::from(SUPPORTED_HOST_PROTOCOL)) => Ok(published),
        Some(value) => {
            let protocol = value
                .as_number()
                .map_or_else(|| "non-numeric".to_owned(), ToString::to_string);
            Err(ConnectionReadError::UnsupportedProtocol {
                protocol,
                version: version.clone(),
                mode,
                published,
            })
        }
    }
}

fn parse_loopback_control_address(
    raw: &str,
) -> std::result::Result<SocketAddr, ConnectionReadError> {
    let control_address = raw.parse::<SocketAddr>().map_err(|_| {
        ConnectionReadError::Invalid("connection control address is invalid".to_owned())
    })?;
    if !control_address.ip().is_loopback() || control_address.port() == 0 {
        return Err(ConnectionReadError::Invalid(
            "connection control address is not loopback".to_owned(),
        ));
    }
    Ok(control_address)
}

fn sanitize_release_version(value: Option<&Value>) -> ReleaseVersion {
    value
        .and_then(Value::as_str)
        .map_or_else(|| ReleaseVersion::from("unknown"), ReleaseVersion::from)
}

fn sanitize_build_id_str(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let valid = !trimmed.is_empty()
        && trimmed.len() <= MAX_BUILD_ID_BYTES
        && trimmed
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'+' | b'_'));
    valid.then(|| trimmed.to_owned())
}

fn sanitize_build_id(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .and_then(sanitize_build_id_str)
}

fn validate_loopback_url(
    value: &str,
    authentication: bool,
) -> std::result::Result<(), ConnectionReadError> {
    let url = reqwest::Url::parse(value)
        .map_err(|_| ConnectionReadError::Invalid("connection URL is invalid".to_owned()))?;
    let loopback = url.host_str().is_some_and(|host| {
        host == "127.0.0.1"
            || host == "::1"
            || host == "[::1]"
            || host.eq_ignore_ascii_case("localhost")
    });
    if url.scheme() != "http" || !loopback || !url.username().is_empty() || url.password().is_some()
    {
        return Err(ConnectionReadError::Invalid(
            "connection URL is not a loopback HTTP endpoint".to_owned(),
        ));
    }
    if authentication
        && (url.path() != "/connect"
            || !url
                .query_pairs()
                .any(|(name, value)| name == "token" && !value.is_empty()))
    {
        return Err(ConnectionReadError::Invalid(
            "connection authentication URL has no launch token".to_owned(),
        ));
    }
    Ok(())
}

struct StopConnection {
    published: Vec<u8>,
    target: RuntimeControlTarget,
}

fn read_stop_connection(home: &Path) -> Result<StopConnection> {
    let path = home.join(CONNECTION_FILE_NAME);
    let context = || {
        format!(
            "cannot read Host connection metadata at `{}`",
            path.display()
        )
    };
    let document = read_connection_document(home).map_err(|error| match error {
        ConnectionReadError::NotFound => stop_io(
            &context(),
            &io::Error::new(io::ErrorKind::NotFound, "connection file is missing"),
        ),
        ConnectionReadError::Io(source) => stop_io(&context(), &source),
        ConnectionReadError::NotRegularFile => stop_failure(format!(
            "Host connection metadata at `{}` is not a regular file",
            path.display()
        )),
        ConnectionReadError::TooLarge => stop_failure(format!(
            "Host connection metadata at `{}` exceeds the size limit",
            path.display()
        )),
        ConnectionReadError::InsecurePermissions => stop_failure(format!(
            "Host connection metadata at `{}` is accessible by other users",
            path.display()
        )),
        ConnectionReadError::Invalid(_)
        | ConnectionReadError::MissingProtocol { .. }
        | ConnectionReadError::UnsupportedProtocol { .. } => stop_failure(format!(
            "invalid Host connection metadata at `{}`: {}",
            path.display(),
            error.reason()
        )),
    })?;
    Ok(StopConnection {
        published: document.published,
        target: RuntimeControlTarget {
            address: document.control_address,
            home: home.to_owned(),
            host_pid: document.pid,
            watchdog_pid: document.instance,
            auth_url: document.auth_url,
        },
    })
}

fn ensure_connection_unchanged(path: &Path, published: &[u8], missing_ok: bool) -> Result<()> {
    match fs::read(path) {
        Ok(current) if current == published => Ok(()),
        Ok(_) => Err(stop_failure(format!(
            "Host connection metadata at `{}` changed during stop; no successor was signalled",
            path.display()
        ))),
        Err(error) if missing_ok && error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(source) => Err(stop_io(
            &format!(
                "cannot recheck Host connection metadata at `{}`",
                path.display()
            ),
            &source,
        )),
    }
}

struct StopOwnership {
    home: PathBuf,
    connection_file: PathBuf,
    lock_path: PathBuf,
    lock: File,
    _negotiation: LayoutNegotiationGuard,
}

fn stop_negotiation(
    home: &Path,
    platform: &dyn RuntimePlatform,
    deadline: StopDeadline,
) -> Result<LayoutNegotiationGuard> {
    let path = home.join(LAYOUT_LOCK_FILE_NAME);
    // The running owner already created and secured this file. Stop must not
    // create paths or invoke Windows ACL PowerShell while bounded by a deadline.
    let file =
        open_existing_private_lock_file(&path, "the Host layout lock").map_err(|source| {
            stop_io(
                &format!("cannot open Host layout lock at `{}`", path.display()),
                &source,
            )
        })?;
    let stage = format!(
        "waiting for Host layout negotiation at `{}`",
        path.display()
    );
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(LayoutNegotiationGuard { _file: file }),
            Err(TryLockError::WouldBlock) => deadline.sleep(platform, &stage)?,
            Err(TryLockError::Error(source)) => {
                return Err(stop_io(
                    &format!("cannot inspect Host layout lock at `{}`", path.display()),
                    &source,
                ));
            }
        }
    }
}

fn stop_ownership(
    home: &Path,
    root_kind: HostStateRoot,
    platform: &dyn RuntimePlatform,
    deadline: StopDeadline,
) -> Result<StopOwnership> {
    deadline.remaining(platform, "resolving the Host home")?;
    let home = canonical_display_path(fs::canonicalize(home).map_err(|source| {
        stop_io(
            &format!("cannot resolve Host home `{}`", home.display()),
            &source,
        )
    })?);
    // Holding negotiation until the old lock is released excludes a successor.
    // A stale request therefore cannot reach a replacement which reused a port,
    // persistent dsh credential, or operating-system process identifier.
    let negotiation = stop_negotiation(&home, platform, deadline)?;
    deadline.remaining(platform, "verifying the Host state root")?;
    let state_root = resolve_state_root(&home, root_kind).map_err(|error| {
        stop_failure(format!(
            "cannot resolve Host state root at `{}`: {error}",
            home.display()
        ))
    })?;
    let marker = state_root_marker(&state_root);
    match fs::symlink_metadata(&marker) {
        Ok(metadata) => {
            check_private_regular_metadata(&metadata, "the Host state-root marker").map_err(
                |source| {
                    stop_failure(format!(
                        "Host state-root marker at `{}` is invalid: {source}",
                        marker.display()
                    ))
                },
            )?;
        }
        Err(source) => {
            return Err(stop_io(
                &format!(
                    "cannot verify Host state-root marker at `{}`",
                    marker.display()
                ),
                &source,
            ));
        }
    }
    let lock_path = state_root.join(HOST_LOCK_FILE_NAME);
    let lock = open_existing_private_lock_file(&lock_path, "the Host ownership lock").map_err(
        |source| {
            stop_io(
                &format!(
                    "cannot open Host ownership lock at `{}`",
                    lock_path.display()
                ),
                &source,
            )
        },
    )?;
    let connection_file = home.join(CONNECTION_FILE_NAME);
    Ok(StopOwnership {
        home,
        connection_file,
        lock_path,
        lock,
        _negotiation: negotiation,
    })
}

/// Stop the runtime that currently owns this canonical Host home. No PID file
/// is signalled: the request is authenticated and bound to the selected home,
/// both process identities, and the listener published by that exact runtime.
pub fn stop_with_root(
    platform: &dyn RuntimePlatform,
    home: &Path,
    root_kind: HostStateRoot,
    timeout: Duration,
) -> Result<()> {
    let deadline = StopDeadline::new(platform, timeout);
    let ownership = stop_ownership(home, root_kind, platform, deadline)?;
    deadline.remaining(platform, "inspecting the Host ownership lock")?;
    match ownership.lock.try_lock() {
        Ok(()) => return Ok(()),
        Err(TryLockError::WouldBlock) => {}
        Err(TryLockError::Error(source)) => {
            return Err(stop_io(
                &format!(
                    "cannot inspect Host ownership lock at `{}`",
                    ownership.lock_path.display()
                ),
                &source,
            ));
        }
    }
    deadline.remaining(platform, "reading Host connection metadata")?;
    let connection = read_stop_connection(&ownership.home)?;
    ensure_connection_unchanged(&ownership.connection_file, &connection.published, false)?;
    request_runtime_stop(platform, &connection.target, deadline.at).map_err(|source| {
        stop_io(
            &format!(
                "Host at `{}` did not accept the authenticated stop request; it may be starting, cleaning up, or replaced",
                ownership.home.display()
            ),
            &source,
        )
    })?;

    let stage = format!(
        "waiting for `{}` to be released after the stop request",
        ownership.lock_path.display()
    );
    loop {
        deadline.remaining(platform, &stage)?;
        ensure_connection_unchanged(&ownership.connection_file, &connection.published, true)?;
        match ownership.lock.try_lock() {
            Ok(()) => return Ok(()),
            Err(TryLockError::WouldBlock) => {}
            Err(TryLockError::Error(source)) => {
                return Err(stop_io(
                    &format!(
                        "cannot recheck Host ownership lock at `{}`",
                        ownership.lock_path.display()
                    ),
                    &source,
                ));
            }
        }
        deadline.sleep(platform, &stage)?;
    }
}

/// Runtime configuration, startup timestamp, and unexpected-exit polling interval.
#[derive(Clone, Debug)]
pub struct HeadlessConfig {
    pub runtime: DshRuntimeConfig,
    pub started_at: SystemTime,
    pub poll_interval: Duration,
}

/// A running persistent Host and its current connection file.
pub struct Headless {
    runtime: DshRuntime,
    state: HostState,
    poll_interval: Duration,
}

impl Headless {
    /// Start the Host and publish its connection file only after it is ready.
    /// One persistent Host exclusively owns its canonical state directory at a time.
    pub fn start(supervisor: &DshSupervisor, config: &HeadlessConfig) -> Result<Self> {
        Self::start_with_root(supervisor, config, HostStateRoot::DedicatedParent)
    }

    /// Start with an explicitly designated state root. An explicit CLI home is
    /// self-contained; the fixed Workbench/default layout uses its parent.
    pub fn start_with_root(
        supervisor: &DshSupervisor,
        config: &HeadlessConfig,
        root_kind: HostStateRoot,
    ) -> Result<Self> {
        let mut state = HostState::acquire_with_root(&config.runtime.home, root_kind)?;
        let mut runtime_config = config.runtime.clone();
        state.home().clone_into(&mut runtime_config.home);
        let mut runtime = match supervisor.start_detailed(&runtime_config) {
            Ok(runtime) => runtime,
            Err(failure) => {
                let cleanup_failed = failure.cleanup_failed();
                let error = failure.into_error();
                if cleanup_failed {
                    state.retain_failed_cleanup();
                } else {
                    let _ = state.retire_and_release();
                }
                return Err(error);
            }
        };
        if let Err(error) = state.publish(&runtime, HostMode::Service, config.started_at) {
            if runtime.shutdown().is_ok() {
                let _ = state.retire_and_release();
            } else {
                state.retain_failed_cleanup();
            }
            return Err(error);
        }
        Ok(Self {
            runtime,
            state,
            poll_interval: config.poll_interval,
        })
    }

    /// Path to the current launch credentials. The file is user-private.
    #[must_use]
    pub fn connection_file(&self) -> &Path {
        self.state.connection_file()
    }

    /// Wait for a caller-provided shutdown signal or an unexpected Host exit.
    /// Both paths clean up the runtime and retire the connection file.
    pub async fn wait<F>(mut self, shutdown: F) -> Result<()>
    where
        F: Future<Output = io::Result<()>>,
    {
        tokio::pin!(shutdown);
        let outcome = loop {
            if let Some(status) = self.runtime.try_wait()? {
                break if self.runtime.stop_requested() {
                    Ok(())
                } else {
                    Err(Error::RuntimeDshExit(status))
                };
            }
            tokio::select! {
                result = &mut shutdown => {
                    result.map_err(Error::RuntimeSignal)?;
                    break Ok(());
                }
                () = tokio::time::sleep(self.poll_interval) => {}
            }
        };

        let cleanup = self.runtime.shutdown();
        let retire = if cleanup.is_ok() {
            self.state.retire_and_release()
        } else {
            // A failed stop retains the ownership lock for a retry, but withdraws
            // connection information so no client attaches to a failed runtime.
            self.state.retire()
        };
        cleanup?;
        retire?;
        outcome
    }
}

impl Drop for Headless {
    fn drop(&mut self) {
        if self.runtime.shutdown().is_ok() {
            let _ = self.state.retire_and_release();
        } else {
            self.state.retain_failed_cleanup();
        }
    }
}

fn temporary_private_path(path: &Path, salt: u32, attempt: u8) -> io::Result<PathBuf> {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!(
                    "private file path `{}` has no UTF-8 file name",
                    path.display()
                ),
            )
        })?;
    Ok(path.with_file_name(format!(
        ".{name}.{}.{}.{}.tmp",
        std::process::id(),
        salt,
        attempt
    )))
}

fn create_temporary_private_file(path: &Path, salt: u32) -> io::Result<(PathBuf, File)> {
    for attempt in 0..100 {
        let temporary = temporary_private_path(path, salt, attempt)?;
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        match options.open(&temporary) {
            Ok(file) => return Ok((temporary, file)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(source) => return Err(source),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "could not allocate a private temporary file",
    ))
}

/// Atomically write `bytes` to `path` via a sibling `0600`/ACL-protected
/// temporary file, fsyncing before rename.
pub(crate) fn write_private_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    write_private_file_with_salt(path, 0, bytes)
}

fn write_private_file_with_salt(path: &Path, salt: u32, bytes: &[u8]) -> io::Result<()> {
    let (temporary, mut file) = create_temporary_private_file(path, salt)?;
    let result = (|| {
        secure_private_path(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);

        // Unix rename replaces atomically. Windows requires retiring the old
        // file first; readers still get either a missing file or complete JSON.
        #[cfg(windows)]
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        fs::rename(&temporary, path)?;
        // The rename preserves the temporary ACL. Set the final name explicitly
        // too, so replacement never depends on directory inheritance alone.
        if let Err(error) = secure_private_path(path) {
            let _ = fs::remove_file(path);
            return Err(error);
        }
        Ok(())
    })();
    if let Err(source) = result {
        let _ = fs::remove_file(&temporary);
        return Err(source);
    }
    Ok(())
}

#[cfg(test)]
fn temporary_connection_path(path: &Path, instance: u32, attempt: u8) -> PathBuf {
    temporary_private_path(path, instance, attempt)
        .expect("the fixed connection file name is UTF-8")
}

#[allow(clippy::too_many_arguments)]
fn write_connection_file(
    path: &Path,
    web_url: &str,
    auth_url: &str,
    control_address: &str,
    protocol: u32,
    pid: u32,
    instance: u32,
    mode: HostMode,
    started_at: SystemTime,
) -> Result<()> {
    let connection_error = |source: io::Error| Error::RuntimeConnection {
        path: path.to_owned(),
        source,
    };
    let started_at = started_at
        .duration_since(UNIX_EPOCH)
        .map_err(|source| connection_error(io::Error::new(io::ErrorKind::InvalidData, source)))?;
    let started_at = u64::try_from(started_at.as_millis())
        .map_err(|source| connection_error(io::Error::new(io::ErrorKind::InvalidData, source)))?;
    let mut payload = serde_json::Map::new();
    payload.insert("webUrl".to_owned(), json!(web_url));
    payload.insert("authUrl".to_owned(), json!(auth_url));
    payload.insert("controlAddress".to_owned(), json!(control_address));
    payload.insert("protocol".to_owned(), json!(protocol));
    payload.insert("version".to_owned(), json!(env!("CARGO_PKG_VERSION")));
    if let Some(build_id) = sanitize_build_id_str(current_build_id()) {
        payload.insert("buildId".to_owned(), json!(build_id));
    }
    payload.insert("pid".to_owned(), json!(pid));
    payload.insert("instance".to_owned(), json!(instance));
    payload.insert("mode".to_owned(), json!(mode.as_str()));
    payload.insert("startedAt".to_owned(), json!(started_at));

    let mut bytes = serde_json::to_vec(&Value::Object(payload))
        .map_err(|source| connection_error(io::Error::other(source)))?;
    bytes.push(b'\n');
    write_private_file_with_salt(path, instance, &bytes).map_err(connection_error)
}

#[cfg(test)]
mod tests {
    use std::{
        fs, io,
        net::{SocketAddr, TcpListener, TcpStream},
        path::{Path, PathBuf},
        process::Command,
        sync::{
            Arc, Barrier, Mutex,
            atomic::{AtomicU64, AtomicUsize, Ordering},
            mpsc,
        },
        thread,
        time::{Duration, Instant, UNIX_EPOCH},
    };

    use crate::runtime::{ProcessContainment, RuntimePlatform, SystemPlatform};
    use process_wrap::std::ChildWrapper;

    static NEXT_DIRECTORY: AtomicU64 = AtomicU64::new(0);

    struct TestDirectory(PathBuf);

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    struct StopTestPlatform {
        base: Instant,
        now: Mutex<Instant>,
    }

    impl StopTestPlatform {
        fn new() -> Self {
            let base = Instant::now();
            Self {
                base,
                now: Mutex::new(base),
            }
        }

        fn elapsed(&self) -> Duration {
            *self.now.lock().expect("test clock") - self.base
        }
    }

    impl RuntimePlatform for StopTestPlatform {
        fn now(&self) -> Instant {
            *self.now.lock().expect("test clock")
        }

        fn sleep(&self, duration: Duration) {
            let mut now = self.now.lock().expect("test clock");
            *now += duration;
        }

        fn create_dir_all(&self, path: &Path) -> io::Result<()> {
            SystemPlatform.create_dir_all(path)
        }

        fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
            SystemPlatform.read(path)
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
            _containment: ProcessContainment,
        ) -> io::Result<Box<dyn ChildWrapper>> {
            Err(io::Error::other("stop deadline test does not spawn"))
        }
    }

    fn temporary_directory() -> TestDirectory {
        let sequence = NEXT_DIRECTORY.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "metis-headless-test-{}-{sequence}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create headless test directory");
        TestDirectory(path)
    }

    #[test]
    fn connection_file_is_complete_private_and_does_not_clobber_temporaries() {
        let directory = temporary_directory();
        let path = directory.0.join(super::CONNECTION_FILE_NAME);
        let occupied = super::temporary_connection_path(&path, 42, 0);
        fs::write(&occupied, "another publisher").expect("occupy temporary name");
        fs::write(&path, "stale connection").expect("write stale connection file");
        super::write_connection_file(
            &path,
            "http://127.0.0.1:1234/",
            "http://127.0.0.1:1234/connect?credential=example",
            "127.0.0.1:12345",
            1,
            4242,
            42,
            super::HostMode::Service,
            UNIX_EPOCH + Duration::from_millis(1_234),
        )
        .expect("publish connection file");

        let value: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(&path).expect("read published connection file"),
        )
        .expect("connection file is complete JSON");
        assert_eq!(value["webUrl"], "http://127.0.0.1:1234/");
        assert_eq!(
            value["authUrl"],
            "http://127.0.0.1:1234/connect?credential=example"
        );
        assert_eq!(value["controlAddress"], "127.0.0.1:12345");
        assert_eq!(value["protocol"], 1);
        assert_eq!(value["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(value["buildId"], super::current_build_id());
        assert_eq!(value["pid"], 4_242);
        assert_eq!(value["instance"], 42);
        assert_eq!(value["mode"], "service");
        assert_eq!(value["startedAt"], 1_234);
        assert_eq!(
            fs::read_to_string(&occupied).expect("preserve occupied temporary"),
            "another publisher"
        );
        assert!(!super::temporary_connection_path(&path, 42, 1).exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(
                fs::metadata(&path)
                    .expect("connection file metadata")
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn temporary_symlinks_are_never_followed_or_removed() {
        let directory = temporary_directory();
        let path = directory.0.join(super::CONNECTION_FILE_NAME);
        let outside = directory.0.join("outside");
        fs::write(&outside, "preserve me").expect("write outside file");
        std::os::unix::fs::symlink(&outside, super::temporary_connection_path(&path, 7, 0))
            .expect("place hostile temporary symlink");

        super::write_connection_file(
            &path,
            "http://localhost/",
            "http://localhost/connect",
            "127.0.0.1:12345",
            1,
            70,
            7,
            super::HostMode::Private,
            UNIX_EPOCH,
        )
        .expect("publish beside hostile temporary");
        assert_eq!(
            fs::read_to_string(outside).expect("read outside file"),
            "preserve me"
        );
        assert!(super::temporary_connection_path(&path, 7, 0).is_symlink());
    }

    #[test]
    fn home_lock_rejects_overlap_retires_stale_credentials_and_preserves_state() {
        let directory = temporary_directory();
        let root = directory.0.join("state");
        let home = root.join(super::HOST_HOME_NAME);
        let durable = home.join("host-profile").join("durable-marker");
        fs::create_dir_all(durable.parent().expect("marker parent")).expect("create Host profile");
        fs::write(&durable, "keep").expect("write durable marker");
        let stale = home.join(super::CONNECTION_FILE_NAME);
        fs::write(&stale, "obsolete").expect("write stale credentials");

        let first = super::HostState::acquire(&home).expect("acquire fixed Host state");
        assert!(root.join(super::HOST_LOCK_FILE_NAME).exists());
        assert!(root.join(super::STATE_ROOT_MARKER_NAME).is_file());
        assert!(!stale.exists());
        assert!(durable.exists());
        let error = super::HostState::acquire(&home).expect_err("second owner must be rejected");
        assert!(matches!(error, crate::Error::RuntimeAlreadyRunning { .. }));
        drop(first);
        let reacquired = super::HostState::acquire(&home).expect("released fixed lock is reusable");
        assert!(durable.exists());
        drop(reacquired);
    }

    #[test]
    fn stop_deadline_bounds_external_layout_negotiation() {
        let directory = temporary_directory();
        let root = directory.0.join("state");
        let home = root.join(super::HOST_HOME_NAME);
        let owner = super::HostState::acquire(&home).expect("acquire Host owner");
        let holder = super::LayoutNegotiationGuard::acquire(&home)
            .expect("hold layout negotiation outside stop");
        let platform = StopTestPlatform::new();
        let timeout = Duration::from_millis(45);

        let error = super::stop_with_root(
            &platform,
            &home,
            super::HostStateRoot::DedicatedParent,
            timeout,
        )
        .expect_err("an external negotiation holder must hit the stop deadline");
        match error {
            crate::Error::RuntimeShutdownRequest(source) => {
                assert_eq!(source.kind(), io::ErrorKind::TimedOut);
                assert!(source.to_string().contains("layout negotiation"));
            }
            error => panic!("unexpected stop deadline error: {error}"),
        }
        assert_eq!(platform.elapsed(), timeout);
        drop(holder);
        drop(owner);
    }

    #[test]
    fn dedicated_home_owns_its_state_without_marking_or_locking_its_parent() {
        let directory = temporary_directory();
        let parent = directory.0.join("existing-parent");
        let home = parent.join("custom-home");
        fs::create_dir_all(&parent).expect("create existing parent");

        let _state =
            super::HostState::acquire_with_root(&home, super::HostStateRoot::DedicatedHome)
                .expect("acquire self-contained Host state");
        assert!(home.join(super::STATE_ROOT_MARKER_NAME).is_file());
        assert!(home.join(super::HOST_LOCK_FILE_NAME).is_file());
        assert!(!parent.join(super::STATE_ROOT_MARKER_NAME).exists());
        assert!(!parent.join(super::HOST_LOCK_FILE_NAME).exists());
    }

    #[test]
    fn fixed_and_dedicated_layouts_cannot_bypass_each_others_lock() {
        let directory = temporary_directory();
        let root = directory.0.join("state");
        let home = root.join(super::HOST_HOME_NAME);
        let fixed = super::HostState::acquire(&home).expect("acquire fixed Host state");
        let error = super::HostState::acquire_with_root(&home, super::HostStateRoot::DedicatedHome)
            .expect_err("dedicated layout must not bypass the fixed lock");
        assert!(matches!(error, crate::Error::RuntimePrepare { .. }));
        drop(fixed);

        let other = directory.0.join("other");
        let dedicated =
            super::HostState::acquire_with_root(&other, super::HostStateRoot::DedicatedHome)
                .expect("acquire dedicated Host state");
        let error = super::HostState::acquire(&other)
            .expect_err("fixed layout must not bypass the dedicated lock");
        assert!(matches!(error, crate::Error::RuntimePrepare { .. }));
        drop(dedicated);

        let arbitrary = directory.0.join("arbitrary-name");
        let fixed = super::HostState::acquire(&arbitrary).expect("acquire arbitrary fixed home");
        let error =
            super::HostState::acquire_with_root(&arbitrary, super::HostStateRoot::DedicatedHome)
                .expect_err("fixed layout detection must not depend on the home name");
        assert!(matches!(error, crate::Error::RuntimePrepare { .. }));
        drop(fixed);
    }

    fn publish_acquired_state(
        root_kind: super::HostStateRoot,
        mut state: super::HostState,
    ) -> crate::Result<super::HostState> {
        // Acquisition is the sole gate into dsh startup. Publish through the
        // real atomic writer to prove the loser cannot delete or replace the
        // winner's connection document.
        let (instance, mode) = match root_kind {
            super::HostStateRoot::DedicatedParent => (1, super::HostMode::Service),
            super::HostStateRoot::DedicatedHome => (2, super::HostMode::Private),
        };
        super::write_connection_file(
            &state.connection_file,
            "http://127.0.0.1:1234/",
            "http://127.0.0.1:1234/connect?credential=test",
            "127.0.0.1:12345",
            1,
            4_242,
            instance,
            mode,
            UNIX_EPOCH,
        )?;
        state.published = true;
        Ok(state)
    }

    #[test]
    fn first_concurrent_fixed_and_dedicated_layouts_negotiate_one_owner() {
        let directory = temporary_directory();
        let root = directory.0.join("state");
        let home = root.join(super::HOST_HOME_NAME);
        fs::create_dir_all(&home).expect("create first-start Host home");
        let connection = home.join(super::CONNECTION_FILE_NAME);
        fs::write(&connection, "stale connection").expect("write stale connection");

        let ready = Arc::new(Barrier::new(2));
        let release_first = Arc::new(Barrier::new(2));
        let entered = Arc::new(AtomicUsize::new(0));
        let (locking_sender, locking_receiver) = mpsc::channel();
        let (negotiated_sender, negotiated_receiver) = mpsc::channel();
        let start = |root_kind| {
            let home = home.clone();
            let ready = Arc::clone(&ready);
            let release_first = Arc::clone(&release_first);
            let entered = Arc::clone(&entered);
            let locking_sender = locking_sender.clone();
            let negotiated_sender = negotiated_sender.clone();
            thread::spawn(move || {
                let outcome = super::HostState::acquire_with_root_inner(
                    &home,
                    root_kind,
                    || {
                        locking_sender.send(root_kind).expect("report lock attempt");
                        ready.wait();
                    },
                    || {
                        let order = entered.fetch_add(1, Ordering::AcqRel);
                        negotiated_sender
                            .send(root_kind)
                            .expect("report negotiated layout");
                        if order == 0 {
                            release_first.wait();
                        }
                    },
                )
                .and_then(|state| publish_acquired_state(root_kind, state));
                (root_kind, outcome)
            })
        };
        let fixed = start(super::HostStateRoot::DedicatedParent);
        let dedicated = start(super::HostStateRoot::DedicatedHome);

        for _ in 0..2 {
            locking_receiver
                .recv_timeout(Duration::from_secs(1))
                .expect("both layouts reach the first-start negotiation");
        }
        negotiated_receiver
            .recv_timeout(Duration::from_secs(1))
            .expect("one layout enters the critical section");
        assert!(
            negotiated_receiver.try_recv().is_err(),
            "the other layout entered before negotiation was released"
        );
        release_first.wait();

        let results = [
            fixed.join().expect("join fixed layout"),
            dedicated.join().expect("join dedicated layout"),
        ];
        let mut owners = Vec::new();
        let mut failures = Vec::new();
        for (root_kind, outcome) in results {
            match outcome {
                Ok(state) => owners.push((root_kind, state)),
                Err(error) => failures.push((root_kind, error)),
            }
        }
        assert_eq!(owners.len(), 1, "exactly one layout may enter dsh");
        assert_eq!(failures.len(), 1, "the competing layout must fail");
        match &failures[0].1 {
            crate::Error::RuntimePrepare { source, .. } => {
                assert_eq!(source.kind(), std::io::ErrorKind::InvalidInput);
                assert!(source.to_string().contains("fixed Host home"));
            }
            crate::Error::RuntimeAlreadyRunning { .. } => {}
            error => panic!("unexpected layout negotiation failure: {error}"),
        }
        assert!(owners[0].1.published);
        let published: serde_json::Value = serde_json::from_str(
            &fs::read_to_string(&connection).expect("winner connection survives"),
        )
        .expect("winner published complete JSON");
        assert_eq!(published["pid"], 4_242);
        assert_ne!(
            root.join(super::STATE_ROOT_MARKER_NAME).exists(),
            home.join(super::STATE_ROOT_MARKER_NAME).exists(),
            "exactly one layout marker may be committed"
        );
    }

    #[test]
    fn failed_layout_negotiation_rolls_back_a_new_marker() {
        let directory = temporary_directory();
        let root = directory.0.join("state");
        let home = root.join(super::HOST_HOME_NAME);
        fs::create_dir_all(&home).expect("create Host home");
        let (lock, _) = super::open_private_lock(&root.join(super::HOST_LOCK_FILE_NAME))
            .expect("create external root owner");
        lock.lock().expect("hold external root ownership");

        let error = super::HostState::acquire(&home).expect_err("root owner excludes fixed start");
        assert!(matches!(error, crate::Error::RuntimeAlreadyRunning { .. }));
        assert!(!root.join(super::STATE_ROOT_MARKER_NAME).exists());
        drop(lock);

        let dedicated =
            super::HostState::acquire_with_root(&home, super::HostStateRoot::DedicatedHome)
                .expect("failed fixed negotiation does not pin the layout");
        assert!(home.join(super::STATE_ROOT_MARKER_NAME).is_file());
        drop(dedicated);
    }

    #[cfg(unix)]
    #[test]
    fn symlink_alias_cannot_bypass_lock_or_remove_live_connection() {
        let directory = temporary_directory();
        let root = directory.0.join("state");
        let home = root.join(super::HOST_HOME_NAME);
        fs::create_dir_all(&home).expect("create Host home");
        let alias = root.join("alias");
        std::os::unix::fs::symlink(&home, &alias).expect("create Host home alias");
        let mut first = super::HostState::acquire(&home).expect("acquire canonical Host home");
        let connection = home.join(super::CONNECTION_FILE_NAME);
        fs::write(&connection, "live connection").expect("publish live fixture");
        first.published = true;

        let error = super::HostState::acquire(&alias).expect_err("alias must share the lock");
        assert!(matches!(error, crate::Error::RuntimeAlreadyRunning { .. }));
        assert_eq!(
            fs::read_to_string(&connection).expect("live connection survives"),
            "live connection"
        );
        first.retire_and_release().expect("release canonical owner");
        let alias_owner = super::HostState::acquire(&alias).expect("released alias can start");
        assert_eq!(alias_owner.home(), first.home());
        assert!(!connection.exists());
    }

    #[test]
    fn windows_extended_paths_have_stable_exchange_forms() {
        let wide = |value: &str| value.encode_utf16().collect::<Vec<u16>>();
        let display = |value: &str| {
            let wide = super::extended_path_display(&wide(value)).expect("display path");
            String::from_utf16(&wide).expect("UTF-16 display path")
        };
        assert_eq!(display(r"\\?\C:\state\host"), r"C:\state\host");
        assert_eq!(
            display(r"\\?\UNC\server\share\host"),
            r"\\server\share\host"
        );
        assert!(super::extended_path_display(&wide(r"\\?\Volume{1234}\host")).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn failed_cleanup_retains_lock_and_stale_connection() {
        let directory = temporary_directory();
        let root = directory.0.join("state");
        let home = root.join(super::HOST_HOME_NAME);
        let mut state = super::HostState::acquire(&home).expect("acquire Host state");
        let connection = home.join(super::CONNECTION_FILE_NAME);
        fs::write(&connection, "unclean runtime").expect("write live connection");
        state.published = true;

        state.retain_failed_cleanup();
        drop(state);
        assert!(connection.is_file());
        let error =
            super::HostState::acquire(&home).expect_err("failed cleanup must stay exclusive");
        assert!(matches!(error, crate::Error::RuntimeAlreadyRunning { .. }));
    }

    #[test]
    fn stop_connection_validates_protocol_across_release_versions() {
        let write_fixture = |home: &Path, value: &serde_json::Value| {
            let path = home.join(super::CONNECTION_FILE_NAME);
            fs::write(&path, serde_json::to_vec(value).expect("serialize fixture"))
                .expect("write fixture");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
                    .expect("secure fixture");
            }
        };
        let base = serde_json::json!({
            "webUrl": "http://127.0.0.1:1234/",
            "authUrl": "http://127.0.0.1:1234/connect?token=stop-secret",
            "controlAddress": "127.0.0.1:12345",
            "protocol": super::SUPPORTED_HOST_PROTOCOL,
            "version": "9.9.9",
            "pid": 4242,
            "instance": 42,
            "mode": "service",
            "startedAt": 1234,
        });

        let directory = temporary_directory();
        write_fixture(&directory.0, &base);
        let connection = super::read_stop_connection(&directory.0)
            .expect("stop accepts compatible protocol with different release");
        assert_eq!(connection.target.host_pid, 4242);
        assert_eq!(connection.target.watchdog_pid, 42);

        let mut omitted_version = base.clone();
        omitted_version
            .as_object_mut()
            .expect("fixture object")
            .remove("version");
        write_fixture(&directory.0, &omitted_version);
        super::read_stop_connection(&directory.0)
            .expect("stop accepts compatible protocol with omitted release");

        let mut wrong_protocol = base;
        wrong_protocol["protocol"] = serde_json::json!(super::SUPPORTED_HOST_PROTOCOL + 1);
        write_fixture(&directory.0, &wrong_protocol);
        let error = super::read_stop_connection(&directory.0)
            .err()
            .expect("stop rejects incompatible protocol");
        let message = error.to_string();
        assert!(message.contains("uses protocol 2"), "{message}");
        assert!(!message.contains("stop-secret"), "{message}");
    }

    #[test]
    fn windows_acl_script_replaces_inherited_access_with_current_user_only() {
        assert!(super::WINDOWS_ACL_SCRIPT.contains("SetAccessRuleProtection($true, $false)"));
        assert!(super::WINDOWS_ACL_SCRIPT.contains("RemoveAccessRuleAll"));
        assert!(super::WINDOWS_ACL_SCRIPT.contains("WindowsIdentity]::GetCurrent().User"));
        assert!(super::WINDOWS_ACL_SCRIPT.contains("FileSystemRights]::FullControl"));
        assert!(super::WINDOWS_ACL_SCRIPT.contains("ContainerInherit"));
        assert!(super::WINDOWS_ACL_SCRIPT.contains("ObjectInherit"));
        assert!(super::WINDOWS_ACL_SCRIPT.contains("Set-Acl"));
        assert!(super::WINDOWS_ACL_SCRIPT.contains("$verified = Get-Acl"));
        assert!(super::WINDOWS_ACL_SCRIPT.contains("$actual.IsInherited"));
        assert!(super::WINDOWS_ACL_SCRIPT.contains("$actual.InheritanceFlags -ne $inheritance"));
    }

    #[cfg(unix)]
    #[test]
    fn host_security_unix_private_files_enforce_0600_and_reject_symlinks() {
        use std::os::unix::fs::{PermissionsExt as _, symlink};

        let directory = temporary_directory();
        let root = directory.0.join("state");
        let home = root.join(super::HOST_HOME_NAME);
        let state = super::HostState::acquire(&home).expect("acquire Host state");
        for path in [
            root.join(super::HOST_LOCK_FILE_NAME),
            root.join(super::STATE_ROOT_MARKER_NAME),
            home.join(super::LAYOUT_LOCK_FILE_NAME),
        ] {
            assert_eq!(
                fs::symlink_metadata(&path)
                    .expect("private file metadata")
                    .permissions()
                    .mode()
                    & 0o777,
                0o600,
                "expected 0600 on {}",
                path.display()
            );
        }
        drop(state);

        // Wide (0644) and symlinked files must fail closed across lock, marker,
        // and credentials paths.
        for (label, in_home, name, as_symlink) in [
            ("wide-host-lock", false, super::HOST_LOCK_FILE_NAME, false),
            ("symlink-host-lock", false, super::HOST_LOCK_FILE_NAME, true),
            (
                "wide-layout-lock",
                true,
                super::LAYOUT_LOCK_FILE_NAME,
                false,
            ),
            (
                "symlink-layout-lock",
                true,
                super::LAYOUT_LOCK_FILE_NAME,
                true,
            ),
            (
                "wide-state-marker",
                false,
                super::STATE_ROOT_MARKER_NAME,
                false,
            ),
            (
                "symlink-state-marker",
                false,
                super::STATE_ROOT_MARKER_NAME,
                true,
            ),
            (
                "wide-credentials",
                false,
                super::CREDENTIALS_FILE_NAME,
                false,
            ),
            (
                "symlink-credentials",
                false,
                super::CREDENTIALS_FILE_NAME,
                true,
            ),
        ] {
            let case_dir = temporary_directory();
            let case_root = case_dir.0.join("state");
            let case_home = case_root.join(super::HOST_HOME_NAME);
            fs::create_dir_all(&case_home).expect("create case home");
            let target = if in_home {
                case_home.join(name)
            } else {
                case_root.join(name)
            };
            if as_symlink {
                let decoy = case_dir.0.join("decoy");
                fs::write(&decoy, "").expect("write decoy");
                fs::set_permissions(&decoy, fs::Permissions::from_mode(0o600))
                    .expect("secure decoy");
                symlink(&decoy, &target).expect("create hostile symlink");
            } else {
                fs::write(&target, "").expect("write wide file");
                fs::set_permissions(&target, fs::Permissions::from_mode(0o644))
                    .expect("widen permissions");
            }
            let error = super::HostState::acquire(&case_home)
                .expect_err(&format!("{label} must fail closed"));
            assert!(
                matches!(error, crate::Error::RuntimePrepare { .. }),
                "{label}: unexpected error {error:?}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn host_security_connection_file_rejects_wide_mode_and_symlinks() {
        use std::os::unix::fs::{PermissionsExt as _, symlink};

        let conn_dir = temporary_directory();
        let conn_path = conn_dir.0.join(super::CONNECTION_FILE_NAME);
        fs::write(&conn_path, "{}").expect("write wide connection");
        fs::set_permissions(&conn_path, fs::Permissions::from_mode(0o644))
            .expect("widen connection");
        assert!(matches!(
            super::read_connection_bytes(&conn_dir.0),
            Err(super::ConnectionReadError::InsecurePermissions)
        ));
        fs::remove_file(&conn_path).expect("remove wide connection");
        let decoy = conn_dir.0.join("conn-decoy");
        fs::write(&decoy, "{}").expect("write decoy connection");
        fs::set_permissions(&decoy, fs::Permissions::from_mode(0o600))
            .expect("secure decoy connection");
        symlink(&decoy, &conn_path).expect("symlink connection");
        assert!(matches!(
            super::read_connection_bytes(&conn_dir.0),
            Err(super::ConnectionReadError::NotRegularFile)
        ));

        // Valid owner-read-only (0400) private files must remain readable.
        fs::remove_file(&conn_path).expect("remove symlink connection");
        fs::write(&conn_path, "{}").expect("write readonly connection");
        fs::set_permissions(&conn_path, fs::Permissions::from_mode(0o400))
            .expect("set 0400 connection");
        assert_eq!(
            super::read_connection_bytes(&conn_dir.0).expect("read 0400 connection"),
            b"{}"
        );
        assert!(super::open_existing_private_readonly_file(&conn_path, "test file").is_ok());
        assert!(super::is_nofollow_symlink_error(
            &io::Error::from_raw_os_error(nix::errno::Errno::ELOOP as i32)
        ));
    }

    #[test]
    fn connection_document_parses_present_absent_and_sanitized_build_id() {
        let directory = temporary_directory();
        let path = directory.0.join(super::CONNECTION_FILE_NAME);
        let write_doc = |build_id: Option<serde_json::Value>| {
            let mut map = serde_json::Map::new();
            map.insert(
                "webUrl".to_owned(),
                serde_json::json!("http://127.0.0.1:1234/"),
            );
            map.insert(
                "authUrl".to_owned(),
                serde_json::json!("http://127.0.0.1:1234/connect?token=example"),
            );
            map.insert(
                "controlAddress".to_owned(),
                serde_json::json!("127.0.0.1:12345"),
            );
            map.insert("protocol".to_owned(), serde_json::json!(1));
            map.insert("version".to_owned(), serde_json::json!("0.1.0"));
            if let Some(value) = build_id {
                map.insert("buildId".to_owned(), value);
            }
            map.insert("pid".to_owned(), serde_json::json!(4242));
            map.insert("instance".to_owned(), serde_json::json!(1));
            map.insert("mode".to_owned(), serde_json::json!("service"));
            map.insert("startedAt".to_owned(), serde_json::json!(1_234));
            fs::write(
                &path,
                serde_json::to_vec(&serde_json::Value::Object(map)).expect("json"),
            )
            .expect("write connection.json");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
                    .expect("chmod 0600 connection.json");
            }
            super::secure_private_path(&path).expect("secure connection.json");
        };

        // Present valid buildId (trimmed).
        write_doc(Some(serde_json::json!(" a1b2c3d4e5f6 ")));
        let parsed = super::read_connection_document(&directory.0).expect("present buildId");
        assert_eq!(parsed.build_id.as_deref(), Some("a1b2c3d4e5f6"));
        assert!(format!("{parsed:?}").contains("a1b2c3d4e5f6"));

        // Present valid buildId with allowed punctuation.
        write_doc(Some(serde_json::json!("a1b2c3d4e5f6-dirty_1.0+local")));
        let parsed = super::read_connection_document(&directory.0).expect("punctuated buildId");
        assert_eq!(
            parsed.build_id.as_deref(),
            Some("a1b2c3d4e5f6-dirty_1.0+local")
        );

        // Absent buildId stays protocol-1 backwards-compatible.
        write_doc(None);
        let parsed = super::read_connection_document(&directory.0).expect("absent buildId");
        assert_eq!(parsed.build_id, None);

        // Invalid, non-string, oversized, or unsafe ASCII buildId values sanitize to None
        // without rejecting the protocol-1 connection document.
        let oversized = "a".repeat(super::MAX_BUILD_ID_BYTES + 1);
        for bad in [
            serde_json::json!(null),
            serde_json::json!(12345),
            serde_json::json!(true),
            serde_json::json!(["abc"]),
            serde_json::json!(""),
            serde_json::json!("   "),
            serde_json::json!("abc\n\x1b[31m"),
            serde_json::json!("abc def"),
            serde_json::json!("../escape"),
            serde_json::json!("非ascii"),
            serde_json::json!(oversized),
        ] {
            write_doc(Some(bad));
            let parsed = super::read_connection_document(&directory.0)
                .expect("invalid buildId must not break protocol-1 document");
            assert_eq!(parsed.build_id, None);
        }

        // Compile-time BUILD_ID helper is non-empty and safe ASCII.
        assert_ne!(super::current_build_id(), "");
        assert_eq!(
            super::sanitize_build_id_str(super::current_build_id()).as_deref(),
            Some(super::current_build_id())
        );
    }
}
