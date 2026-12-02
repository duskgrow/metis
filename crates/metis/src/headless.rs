//! Persistent Host lifecycle used by the headless command-line entry point.
//!
//! The connection file is the handoff between the supervised Host and clients.
//! It contains launch credentials, so it is never copied to terminal output or
//! logs and is removed after the listener stops.

use std::{
    fs::{self, File, OpenOptions, TryLockError},
    future::Future,
    io::{self, Write},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde_json::json;

use crate::{
    Error, Result,
    runtime::{DshRuntime, DshRuntimeConfig, DshSupervisor},
};

/// Name of the fixed Host home below `METIS_HOME`.
pub const HOST_HOME_NAME: &str = "host";
/// Name of the lock shared by service and desktop-owned Hosts.
pub const HOST_LOCK_FILE_NAME: &str = "host.lock";
/// Name of the per-home file containing the current Host launch credentials.
pub const CONNECTION_FILE_NAME: &str = "connection.json";
const LEGACY_HOME_LOCK_FILE_NAME: &str = ".host.lock";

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

/// Exclusive ownership of one Host home and its published connection file.
/// The OS releases the lock on abnormal exit; durable state is never removed.
#[derive(Debug)]
pub(crate) struct HostState {
    connection_file: PathBuf,
    published: bool,
    _lock: File,
}

/// Canonical state uses `<root>/host`; explicitly supplied legacy Host homes
/// keep their original self-contained lock layout for API compatibility.
pub(crate) fn is_fixed_host_home(home: &Path) -> bool {
    home.file_name().is_some_and(|name| name == HOST_HOME_NAME)
}

impl HostState {
    pub(crate) fn acquire(home: &Path) -> Result<Self> {
        fs::create_dir_all(home).map_err(|source| Error::RuntimePrepare {
            path: home.to_owned(),
            source,
        })?;
        let lock_path = if is_fixed_host_home(home) {
            let root = home
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .unwrap_or_else(|| Path::new("."));
            root.join(HOST_LOCK_FILE_NAME)
        } else {
            home.join(LEGACY_HOME_LOCK_FILE_NAME)
        };
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        let lock = options
            .open(&lock_path)
            .map_err(|source| Error::RuntimePrepare {
                path: lock_path.clone(),
                source,
            })?;
        match lock.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => {
                return Err(Error::RuntimeAlreadyRunning {
                    home: home.to_owned(),
                });
            }
            Err(TryLockError::Error(source)) => {
                return Err(Error::RuntimePrepare {
                    path: lock_path,
                    source,
                });
            }
        }

        // Ownership makes a file left by a crashed predecessor stale. Remove it
        // before boot so clients cannot connect using obsolete credentials.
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
        Ok(Self {
            connection_file,
            published: false,
            _lock: lock,
        })
    }

    pub(crate) fn publish(
        &mut self,
        runtime: &DshRuntime,
        mode: HostMode,
        started_at: SystemTime,
    ) -> Result<()> {
        let host_pid = runtime
            .host_process_id()
            .expect("a ready Host has reported its process identity");
        write_connection_file(
            &self.connection_file,
            runtime.web_url(),
            runtime.auth_url(),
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

    pub(crate) fn retire(&mut self) -> Result<()> {
        if !self.published {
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
}

impl Drop for HostState {
    fn drop(&mut self) {
        let _ = self.retire();
    }
}

/// Runtime configuration and the interval used to notice an unexpected exit.
#[derive(Clone, Debug)]
pub struct HeadlessConfig {
    pub runtime: DshRuntimeConfig,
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
    /// One persistent Host exclusively owns its state directory at a time.
    pub fn start(supervisor: &DshSupervisor, config: &HeadlessConfig) -> Result<Self> {
        Self::start_at(supervisor, config, SystemTime::now())
    }

    /// Deterministic startup seam for tests and callers with an injected clock.
    pub fn start_at(
        supervisor: &DshSupervisor,
        config: &HeadlessConfig,
        started_at: SystemTime,
    ) -> Result<Self> {
        let mut state = HostState::acquire(&config.runtime.home)?;
        let runtime = supervisor.start(&config.runtime)?;
        state.publish(&runtime, HostMode::Service, started_at)?;
        Ok(Self {
            runtime,
            state,
            poll_interval: config.poll_interval,
        })
    }

    /// Path to the current launch credentials. The file is user-private on Unix.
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
                break Err(Error::RuntimeDshExit(status));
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
        let remove = self.state.retire();
        cleanup?;
        remove?;
        outcome
    }
}

impl Drop for Headless {
    fn drop(&mut self) {
        let _ = self.runtime.shutdown();
        let _ = self.state.retire();
    }
}

fn temporary_connection_path(path: &Path, instance: u32, attempt: u8) -> PathBuf {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .expect("the fixed connection file name is UTF-8");
    path.with_file_name(format!(
        ".{name}.{}.{}.{}.tmp",
        std::process::id(),
        instance,
        attempt
    ))
}

fn create_temporary_file(path: &Path, instance: u32) -> Result<(PathBuf, File)> {
    for attempt in 0..100 {
        let temporary = temporary_connection_path(path, instance, attempt);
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
            Err(source) => {
                return Err(Error::RuntimeConnection {
                    path: path.to_owned(),
                    source,
                });
            }
        }
    }
    Err(Error::RuntimeConnection {
        path: path.to_owned(),
        source: io::Error::new(
            io::ErrorKind::AlreadyExists,
            "could not allocate a private connection temporary file",
        ),
    })
}

#[allow(clippy::too_many_arguments)]
fn write_connection_file(
    path: &Path,
    web_url: &str,
    auth_url: &str,
    pid: u32,
    instance: u32,
    mode: HostMode,
    started_at: SystemTime,
) -> Result<()> {
    let invalid_time = |source: io::Error| Error::RuntimeConnection {
        path: path.to_owned(),
        source,
    };
    let started_at = started_at
        .duration_since(UNIX_EPOCH)
        .map_err(|source| invalid_time(io::Error::new(io::ErrorKind::InvalidData, source)))?;
    let started_at = u64::try_from(started_at.as_millis())
        .map_err(|source| invalid_time(io::Error::new(io::ErrorKind::InvalidData, source)))?;
    let (temporary, mut file) = create_temporary_file(path, instance)?;
    let result = (|| {
        serde_json::to_writer(
            &mut file,
            &json!({
                "webUrl": web_url,
                "authUrl": auth_url,
                "version": env!("CARGO_PKG_VERSION"),
                "pid": pid,
                "instance": instance,
                "mode": mode.as_str(),
                "startedAt": started_at,
            }),
        )
        .map_err(io::Error::other)?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        drop(file);

        // Unix rename replaces atomically. Windows requires retiring the old
        // file first; readers still get either a missing file or complete JSON.
        #[cfg(windows)]
        if path.exists() {
            fs::remove_file(path)?;
        }
        fs::rename(&temporary, path)
    })();
    if let Err(source) = result {
        let _ = fs::remove_file(&temporary);
        return Err(Error::RuntimeConnection {
            path: path.to_owned(),
            source,
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::{
        fs,
        path::PathBuf,
        sync::atomic::{AtomicU64, Ordering},
        time::{Duration, UNIX_EPOCH},
    };

    static NEXT_DIRECTORY: AtomicU64 = AtomicU64::new(0);

    struct TestDirectory(PathBuf);

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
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
        assert_eq!(value["version"], env!("CARGO_PKG_VERSION"));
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
    fn legacy_home_lock_rejects_overlap_and_retires_stale_credentials() {
        let directory = temporary_directory();
        let home = directory.0.join("home");
        fs::create_dir(&home).expect("create Host home");
        let stale = home.join(super::CONNECTION_FILE_NAME);
        fs::write(&stale, "obsolete").expect("write stale credentials");

        let first = super::HostState::acquire(&home).expect("acquire first home lock");
        assert!(home.join(super::LEGACY_HOME_LOCK_FILE_NAME).exists());
        assert!(!stale.exists());
        let error = super::HostState::acquire(&home).expect_err("second owner must be rejected");
        assert!(matches!(error, crate::Error::RuntimeAlreadyRunning { .. }));
        drop(first);
        let reacquired = super::HostState::acquire(&home).expect("released home lock is reusable");
        drop(reacquired);
    }

    #[test]
    fn fixed_home_lock_lives_beside_host_and_preserves_durable_state() {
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
        assert!(!home.join(super::LEGACY_HOME_LOCK_FILE_NAME).exists());
        assert!(!stale.exists());
        assert!(durable.exists());
        let error = super::HostState::acquire(&home).expect_err("second owner must be rejected");
        assert!(matches!(error, crate::Error::RuntimeAlreadyRunning { .. }));
        drop(first);
        let reacquired = super::HostState::acquire(&home).expect("released fixed lock is reusable");
        assert!(durable.exists());
        drop(reacquired);
    }
}
