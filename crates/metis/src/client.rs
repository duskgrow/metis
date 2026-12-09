//! Minimal asynchronous client for the public dsh Web protocol.
//!
//! Authentication material is deliberately absent from [`ClientError`]. HTTP
//! and WebSocket implementation errors are reduced to stable operations because
//! their displays can contain request URLs.

use std::{
    collections::{HashMap, HashSet},
    ffi::OsStr,
    fmt,
    io::Read as _,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use futures_util::{SinkExt as _, StreamExt as _, stream};
use reqwest::{
    StatusCode, Url,
    header::{CONTENT_TYPE, COOKIE, SET_COOKIE},
    redirect::Policy,
};
use serde_json::{Value, json};
use thiserror::Error;
use tokio::{
    net::TcpStream,
    sync::{mpsc, watch},
    task::JoinHandle,
    time::timeout,
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{
        Error as WebSocketError, Message, client::IntoClientRequest as _, http::HeaderValue,
        protocol::WebSocketConfig,
    },
};

const MAX_RPC_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
// A 4 MiB normalized image base64-encodes to ~5.33 MiB plus JSON envelope overhead.
const MAX_ATTACHMENT_RPC_RESPONSE_BYTES: usize = 12 * 1024 * 1024;
const FILE_UPLOAD_CHUNK_BYTES: usize = 64 * 1024;
const MAX_ATTACHMENT_NAME_BYTES: usize = 512;
const MAX_FILE_REFERENCE_PATH_BYTES: usize = 4096;
const MAX_FILE_REFERENCE_CANDIDATES: usize = 256;
/// Maximum number of `git status --porcelain=v1 -z` entries retained per parse.
pub const MAX_GIT_STATUS_ENTRIES: usize = 4096;
const MAX_WEBSOCKET_MESSAGE_BYTES: usize = 4 * 1024 * 1024;
const MUX_COMMAND_CAPACITY: usize = 64;
// `dsh-api-settings-controller` enforces `MAX_DESCRIBE_REFS = 64` per RPC call.
const MAX_DESCRIBE_CREDENTIAL_REFS: usize = 64;

/// Default deadline for `commands/execute` so long-running commands such as
/// `/compact` (which invoke an LLM summarization call) do not hit the shorter
/// unary `request_timeout`.
pub const DEFAULT_COMMAND_TIMEOUT: Duration = Duration::from_secs(300);

/// Default deadline for `work/deliver` so Host verification commands (which
/// default to 300s plus kill grace and Git probes) do not hit the shorter
/// unary `request_timeout`.
pub const DEFAULT_WORK_DELIVER_TIMEOUT: Duration = Duration::from_secs(330);

/// Deadlines used by one client. Long-lived stream reads have no implicit deadline.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DshClientConfig {
    /// Authentication and unary RPC deadline. For `wait`, the server wait duration is added.
    pub request_timeout: Duration,
    /// WebSocket connection and logical-stream opening deadline.
    pub stream_open_timeout: Duration,
}

impl Default for DshClientConfig {
    fn default() -> Self {
        Self {
            request_timeout: Duration::from_secs(15),
            stream_open_timeout: Duration::from_secs(10),
        }
    }
}

/// Branchable dsh client failures, with authentication material excluded.
#[derive(Clone, Debug, Error, PartialEq)]
pub enum ClientError {
    /// The supplied launch URL is not a loopback HTTP `/connect` URL.
    /// Allowed hosts are `127.0.0.1`, `::1`, and `localhost`.
    #[error("invalid dsh authentication URL")]
    InvalidAuthUrl,
    /// The launch token was rejected or the Host returned another non-302 response.
    #[error("dsh authentication failed with HTTP status {status}")]
    Authentication { status: StatusCode },
    /// The authentication response had no usable opaque cookie.
    #[error("dsh authentication response omitted a valid Set-Cookie header")]
    MissingCookie,
    /// An operation exceeded a caller-provided deadline.
    #[error("dsh {operation} timed out after {timeout:?}")]
    Timeout {
        operation: &'static str,
        timeout: Duration,
    },
    /// A transport operation failed. The source is intentionally not exposed.
    #[error("dsh {operation} failed")]
    Transport { operation: &'static str },
    /// A local file validation or read failed before sending bytes to the Host.
    #[error("dsh {operation} local file error: {message}")]
    LocalIo {
        operation: &'static str,
        kind: std::io::ErrorKind,
        message: String,
    },
    /// An RPC endpoint returned a non-success HTTP status.
    #[error("dsh RPC request returned HTTP status {status}")]
    HttpStatus { status: StatusCode },
    /// The Host violated the public envelope or stream protocol.
    #[error("dsh protocol violation: {0}")]
    Protocol(&'static str),
    /// A unary method or logical stream returned `ok: false` / `error`.
    #[error("dsh Remote error {code}: {message}")]
    Remote {
        code: String,
        message: String,
        details: Value,
    },
    /// A unary response exceeded the client's byte limit.
    #[error("dsh {operation} exceeded the {limit}-byte response limit")]
    ResponseTooLarge {
        operation: &'static str,
        limit: usize,
    },
    /// A logical stream exceeded its bounded downstream queue.
    #[error("dsh logical stream queue overflowed")]
    StreamOverflow,
    /// The bounded mux command queue cannot accept another control operation.
    #[error("dsh WebSocket command queue is full")]
    CommandQueueFull,
    /// The physical connection closed while an operation was pending.
    #[error("dsh connection is closed")]
    ConnectionClosed,
}

/// Convenience alias for dsh client operations.
pub type ClientResult<T> = std::result::Result<T, ClientError>;

/// Structured text-budget overflow details returned by the Host for
/// `git/budget-exceeded` or `project/budget-exceeded`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TextBudgetError {
    pub limit_bytes: u64,
    pub actual_bytes: Option<u64>,
    pub operation: Option<String>,
    pub path: Option<String>,
}

/// One parsed entry from `git status --porcelain=v1 -z`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GitStatusEntry {
    /// Repository-relative path (destination path for renames and copies).
    pub path: String,
    /// Index status column (`X` in `XY PATH`).
    pub index_status: char,
    /// Worktree status column (`Y` in `XY PATH`).
    pub worktree_status: char,
    /// Paired source path emitted for renames (`R`) and copies (`C`).
    pub orig_path: Option<String>,
}

impl GitStatusEntry {
    /// Whether this entry represents an untracked path (`??`).
    #[must_use]
    pub const fn is_untracked(&self) -> bool {
        self.index_status == '?' && self.worktree_status == '?'
    }
}

/// Response from `git/status`, pairing raw porcelain-v1 `-z` output with the
/// optional repository-root prefix when the project is opened in a subdirectory.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GitStatusResponse {
    pub status: String,
    pub repo_prefix: Option<String>,
}

/// Response from a per-file `git/diff` request, including truncation, binary,
/// and untracked metadata returned by the Host.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GitDiffFileResponse {
    pub patch: String,
    pub truncated: bool,
    pub binary: bool,
    pub untracked: bool,
    pub total_bytes: Option<u64>,
    pub limit_bytes: Option<u64>,
}

/// Bounded UTF-8 preview returned by `project/read` with `allowTruncated: true`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProjectReadPreview {
    pub content: String,
    pub truncated: bool,
    pub total_bytes: u64,
    pub limit_bytes: u64,
    pub binary: bool,
}

/// Deterministically parse `git status --porcelain=v1 -z` output into bounded
/// [`GitStatusEntry`] records, filtering malformed entries and control/bidi characters.
#[must_use]
pub fn parse_git_status_porcelain_z(status: &str) -> Vec<GitStatusEntry> {
    let mut entries = Vec::new();
    let mut tokens = status.split('\0');
    while let Some(token) = tokens.next() {
        if entries.len() >= MAX_GIT_STATUS_ENTRIES {
            break;
        }
        let bytes = token.as_bytes();
        if bytes.len() < 4 || bytes[2] != b' ' {
            continue;
        }
        let index_status = char::from(bytes[0]);
        let worktree_status = char::from(bytes[1]);
        if !is_valid_git_status_code(index_status) || !is_valid_git_status_code(worktree_status) {
            continue;
        }
        let has_orig_path =
            matches!(index_status, 'R' | 'C') || matches!(worktree_status, 'R' | 'C');
        let orig_token = if has_orig_path { tokens.next() } else { None };
        let path = &token[3..];
        if !is_valid_git_status_path(path) {
            continue;
        }
        let orig_path = if has_orig_path {
            let Some(orig) = orig_token.filter(|orig| is_valid_git_status_path(orig)) else {
                continue;
            };
            Some(orig.to_owned())
        } else {
            None
        };
        entries.push(GitStatusEntry {
            path: path.to_owned(),
            index_status,
            worktree_status,
            orig_path,
        });
    }
    entries
}

fn is_valid_git_status_code(ch: char) -> bool {
    matches!(ch, ' ' | '?' | '!' | 'A'..='Z')
}

fn is_valid_git_status_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= MAX_FILE_REFERENCE_PATH_BYTES
        && !path.chars().any(is_disallowed_wire_label_char)
}

/// Categorizes a non-recoverable [`ClientError`] for user-facing attribution
/// without leaking raw internal error strings.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TerminalErrorKind {
    /// The Session no longer exists or has been disposed on the Host.
    SessionNotFound,
    /// The Session requires a durable storage migration before it can be opened.
    MigrationRequired,
    /// The project directory or workspace is missing or unavailable.
    ProjectUnavailable,
    /// The Host violated the wire protocol or sent an incompatible/oversized payload.
    ProtocolError,
    /// The request was rejected as invalid or unauthorized at the application layer.
    Rejected,
}

/// Recovery disposition for a [`ClientError`] observed by a transport or unary RPC.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TransportErrorDisposition {
    /// Transient transport, queue, timeout, or 5xx error; retrying against the
    /// same Host endpoint (with backoff) is safe.
    RetryTransient,
    /// The cached Host endpoint or launch token is likely stale (for example,
    /// after a `service` Host restart rotated its port or token in
    /// `connection.json`). Callers should re-discover the Host before retrying.
    RediscoverHost,
    /// Non-recoverable failure that automatic reconnect cannot fix; surface an
    /// actionable message to the user and stop retrying.
    Terminal(TerminalErrorKind),
}

impl ClientError {
    /// Classify how a transport or unary caller should react to this failure.
    #[must_use]
    pub fn classify(&self) -> TransportErrorDisposition {
        match self {
            Self::InvalidAuthUrl | Self::Authentication { .. } | Self::MissingCookie => {
                TransportErrorDisposition::RediscoverHost
            }
            Self::Transport { operation } => match *operation {
                "authentication" | "WebSocket opening" => TransportErrorDisposition::RediscoverHost,
                _ => TransportErrorDisposition::RetryTransient,
            },
            Self::Timeout { .. }
            | Self::StreamOverflow
            | Self::CommandQueueFull
            | Self::ConnectionClosed => TransportErrorDisposition::RetryTransient,
            Self::HttpStatus { status } => {
                if *status == StatusCode::UNAUTHORIZED || *status == StatusCode::FORBIDDEN {
                    TransportErrorDisposition::RediscoverHost
                } else if status.is_server_error() || *status == StatusCode::TOO_MANY_REQUESTS {
                    TransportErrorDisposition::RetryTransient
                } else {
                    TransportErrorDisposition::Terminal(TerminalErrorKind::ProtocolError)
                }
            }
            Self::Protocol(_) | Self::ResponseTooLarge { .. } => {
                TransportErrorDisposition::Terminal(TerminalErrorKind::ProtocolError)
            }
            Self::LocalIo { .. } => {
                TransportErrorDisposition::Terminal(TerminalErrorKind::Rejected)
            }
            Self::Remote { code, .. } => match code.as_str() {
                "session/not-found" | "session/disposed" => {
                    TransportErrorDisposition::Terminal(TerminalErrorKind::SessionNotFound)
                }
                "session/migration-required" => {
                    TransportErrorDisposition::Terminal(TerminalErrorKind::MigrationRequired)
                }
                "project/not-found"
                | "project/unavailable"
                | "project/open-failed"
                | "workspace/not-found" => {
                    TransportErrorDisposition::Terminal(TerminalErrorKind::ProjectUnavailable)
                }
                "gateway/internal" | "gateway/cancelled" | "session/wait-timeout" => {
                    TransportErrorDisposition::RetryTransient
                }
                "gateway/unauthorized" => TransportErrorDisposition::RediscoverHost,
                _ => TransportErrorDisposition::Terminal(TerminalErrorKind::Rejected),
            },
        }
    }

    /// Whether this error indicates that the Host does not expose or support the
    /// requested endpoint or capability (for example, on an older or heterogeneous Host).
    #[must_use]
    pub fn is_endpoint_unsupported(&self) -> bool {
        match self {
            Self::HttpStatus { status } => {
                *status == StatusCode::NOT_FOUND || *status == StatusCode::NOT_IMPLEMENTED
            }
            Self::Remote { code, .. } => matches!(
                code.as_str(),
                "gateway/not-found"
                    | "gateway/invocation-unavailable"
                    | "gateway/service-unavailable"
                    | "gateway/method-unavailable"
                    | "gateway/definition-unavailable"
                    | "session/projections-unavailable"
                    | "permission/command-unavailable"
            ),
            _ => false,
        }
    }

    /// Whether this error represents a cancelled RPC (`gateway/cancelled`).
    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        matches!(self, Self::Remote { code, .. } if code == "gateway/cancelled")
    }

    /// Typed attachment rejection reason when the Host returned
    /// `session/attachment-invalid` or `subagent/attachment-invalid` with a
    /// string `details.reason`.
    #[must_use]
    pub fn attachment_error_reason(&self) -> Option<AttachmentErrorReason> {
        let Self::Remote { code, details, .. } = self else {
            return None;
        };
        if code != "session/attachment-invalid" && code != "subagent/attachment-invalid" {
            return None;
        }
        let reason = details
            .get("reason")
            .and_then(Value::as_str)
            .filter(|reason| !reason.is_empty())?;
        Some(AttachmentErrorReason::from_wire(reason))
    }

    /// Typed text-budget overflow details when the Host returned
    /// `git/budget-exceeded` or `project/budget-exceeded`.
    #[must_use]
    pub fn text_budget_error(&self) -> Option<TextBudgetError> {
        let Self::Remote { code, details, .. } = self else {
            return None;
        };
        if code != "git/budget-exceeded" && code != "project/budget-exceeded" {
            return None;
        }
        let limit_bytes = details
            .get("limitBytes")
            .and_then(Value::as_u64)
            .filter(|limit| *limit > 0)?;
        let actual_bytes = details.get("actualBytes").and_then(Value::as_u64);
        let operation = details
            .get("operation")
            .and_then(Value::as_str)
            .filter(|op| !op.is_empty())
            .map(str::to_owned);
        let path = details
            .get("path")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
            .map(str::to_owned);
        Some(TextBudgetError {
            limit_bytes,
            actual_bytes,
            operation,
            path,
        })
    }

    /// Concise, user-actionable description suitable for status notices without
    /// exposing raw internal transport or protocol dumps.
    #[must_use]
    pub fn user_message(&self) -> String {
        match self.classify() {
            TransportErrorDisposition::RetryTransient => {
                "Connection to the local Host was interrupted; reconnecting…".to_owned()
            }
            TransportErrorDisposition::RediscoverHost => {
                "The local Host endpoint or credentials changed; rediscovering the Host…"
                    .to_owned()
            }
            TransportErrorDisposition::Terminal(TerminalErrorKind::SessionNotFound) => {
                "This Session is no longer available on the Host. Open the project again to start a new Session.".to_owned()
            }
            TransportErrorDisposition::Terminal(TerminalErrorKind::MigrationRequired) => {
                "This Session requires a storage migration before it can be opened on this Host."
                    .to_owned()
            }
            TransportErrorDisposition::Terminal(TerminalErrorKind::ProjectUnavailable) => {
                "The project directory is unavailable on the Host. Check that the folder still exists and reopen it.".to_owned()
            }
            TransportErrorDisposition::Terminal(TerminalErrorKind::ProtocolError) => {
                "The Host returned an incompatible or malformed response; automatic reconnect was stopped.".to_owned()
            }
            TransportErrorDisposition::Terminal(TerminalErrorKind::Rejected) => match self {
                Self::Remote { message, .. } if !message.trim().is_empty() => {
                    format!("Host rejected the request: {}", message.trim())
                }
                Self::LocalIo { message, .. } if !message.trim().is_empty() => {
                    format!("Could not read local file: {}", message.trim())
                }
                Self::LocalIo { .. } => "Could not read the selected local file.".to_owned(),
                _ => "The Host rejected the request.".to_owned(),
            },
        }
    }
}

/// A project known to the Host, including a bounded recent Session summary.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Project {
    /// Host-assigned project identity.
    pub project_id: String,
    /// Project path on the Host.
    pub path: String,
    /// Human-readable project title.
    pub title: String,
    /// Most recent Sessions associated with the project.
    pub recent_session_ids: Vec<String>,
    /// Whether older associated Sessions exist beyond this summary.
    pub has_more_sessions: bool,
}

/// Provider-qualified identity from the Host's model catalog.
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct ModelRoute {
    pub provider: String,
    pub model: String,
}

/// A Session selection. An absent effort leaves the choice to the adapter.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ModelSelection {
    pub route: ModelRoute,
    pub effort: Option<String>,
}

/// A provider-owned effort identifier and its display name.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ModelEffort {
    pub id: String,
    pub name: String,
}

/// A model advertised by a routable Host provider.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CatalogModel {
    pub route: ModelRoute,
    pub name: String,
    pub provider_name: String,
    pub efforts: Vec<ModelEffort>,
    pub default_effort: Option<String>,
}

impl CatalogModel {
    /// Whether this model offers the exact selection. An omitted effort is valid
    /// even when the provider does not advertise a default.
    #[must_use]
    pub fn supports(&self, selection: &ModelSelection) -> bool {
        self.route == selection.route
            && selection
                .effort
                .as_ref()
                .is_none_or(|id| self.efforts.iter().any(|effort| &effort.id == id))
    }

    /// Human-facing provider label, falling back to the route provider id.
    #[must_use]
    pub fn provider_display_name(&self) -> &str {
        if self.provider_name.is_empty() {
            self.route.provider.as_str()
        } else {
            self.provider_name.as_str()
        }
    }

    /// Build a valid default selection for this model, preferring its advertised
    /// default effort and falling back to its first effort.
    #[must_use]
    pub fn default_selection(&self) -> ModelSelection {
        ModelSelection {
            route: self.route.clone(),
            effort: self
                .default_effort
                .clone()
                .or_else(|| self.efforts.first().map(|effort| effort.id.clone())),
        }
    }
}

/// One provider whose model catalog lookup failed.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CatalogProviderFailure {
    pub provider: String,
    pub provider_name: Option<String>,
    pub reason: String,
}

impl CatalogProviderFailure {
    /// Human-facing provider label, falling back to the provider id.
    #[must_use]
    pub fn display_name(&self) -> &str {
        self.provider_name
            .as_deref()
            .filter(|name| !name.is_empty())
            .unwrap_or(self.provider.as_str())
    }
}

/// Host-wide model availability at the time of the read. The configured default
/// may name a route that is unavailable, for example without credentials.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ModelCatalog {
    pub default: ModelSelection,
    pub models: Vec<CatalogModel>,
    pub failures: Vec<CatalogProviderFailure>,
}

impl ModelCatalog {
    /// Number of providers whose model catalog lookup failed.
    #[must_use]
    pub fn failed_providers(&self) -> usize {
        self.failures.len()
    }
}

/// Reserved derived-only permission state when effective sandbox/approval knobs
/// match no available preset. Never a switch target.
pub const PERMISSION_PRESET_CUSTOM: &str = "custom";
/// Canonical identity of the live current-session Auto review permission preset.
pub const PERMISSION_PRESET_AUTO: &str = "auto";
/// Built-in unrestricted permission preset requiring explicit user risk confirmation.
pub const PERMISSION_PRESET_DANGER_FULL_ACCESS: &str = "danger-full-access";

const MAX_PERMISSION_PRESET_BYTES: usize = 128;

/// One permission preset entry advertised by `permissionPresets/catalog`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PermissionPresetOption {
    /// Stable option value (configured preset key or live `auto`).
    pub value: String,
    /// Display label advertised by the Host (falls back to `value` when omitted).
    pub name: String,
    /// Optional one-sentence description configured on the Host.
    pub description: Option<String>,
}

/// Process-level permission preset catalog returned by `permissionPresets/catalog`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PermissionCatalog {
    /// Every currently selectable preset in Host contribution order.
    pub options: Vec<PermissionPresetOption>,
    /// Configured presets eligible as defaults for future sessions.
    pub default_options: Vec<PermissionPresetOption>,
    /// Effective default preset when no explicit user setting is stored.
    pub default_preset: String,
}

impl PermissionCatalog {
    /// Look up one selectable preset option by its wire `value`.
    #[must_use]
    pub fn option(&self, value: &str) -> Option<&PermissionPresetOption> {
        self.options.iter().find(|option| option.value == value)
    }

    /// Whether `value` is currently advertised as a switchable preset.
    ///
    /// Derived `custom` is always read-only and never selectable.
    #[must_use]
    pub fn is_selectable(&self, value: &str) -> bool {
        value != PERMISSION_PRESET_CUSTOM && self.option(value).is_some()
    }
}

/// Effective permission selection carried by the `permissions` Session projection.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PermissionSelection {
    /// Effective current value: a configured preset key, `auto`, or derived read-only `custom`.
    pub current_value: String,
}

impl PermissionSelection {
    /// Whether this selection is the derived read-only `custom` state.
    #[must_use]
    pub fn is_custom(&self) -> bool {
        self.current_value == PERMISSION_PRESET_CUSTOM
    }
}

/// Optional unstructured input metadata advertised by a slash command descriptor.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CommandInputDescriptor {
    /// Placeholder hint shown before the user supplies free-form input.
    pub hint: String,
    /// Whether composer attachments may accompany an invocation (`false` when omitted on the wire).
    pub attachments: bool,
}

/// Immutable slash-command descriptor returned by `commands/list`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CommandDescriptor {
    /// Stable plugin-owned identity, absent for definitions without identity-based client behavior.
    pub definition_id: Option<String>,
    /// Lowercase command name without the leading slash.
    pub name: String,
    /// Human-readable summary used in discovery UI.
    pub description: String,
    /// Optional free-form input hint and attachment capability.
    pub input: Option<CommandInputDescriptor>,
}

impl CommandDescriptor {
    /// Whether composer attachments may accompany an invocation of this command.
    #[must_use]
    pub fn accepts_attachments(&self) -> bool {
        self.input.as_ref().is_some_and(|input| input.attachments)
    }
}

/// Machine-readable reason carried inside `session/attachment-invalid` and
/// `subagent/attachment-invalid` Remote error details (`details.reason`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AttachmentErrorReason {
    TooManyImages,
    ImagesTooLarge,
    UnsupportedImageType,
    InvalidImageBase64,
    InvalidImage,
    ImageTypeMismatch,
    ImageTooLarge,
    ImageTooManyPixels,
    ImageDimensionTooLarge,
    ModelDoesNotSupportImages,
    SubagentFileUnsupported,
    FileNotStaged,
    InvalidFileBase64,
    InvalidAttachmentRef,
    AttachmentCorrupt,
    AttachmentWriteFailed,
    AttachmentNotFound,
    AttachmentReadFailed,
    AttachmentFilesUnsupported,
    QueueEditNonText,
    Other(String),
}

impl AttachmentErrorReason {
    fn from_wire(reason: &str) -> Self {
        match reason {
            "TOO_MANY_IMAGES" => Self::TooManyImages,
            "IMAGES_TOO_LARGE" => Self::ImagesTooLarge,
            "UNSUPPORTED_IMAGE_TYPE" => Self::UnsupportedImageType,
            "INVALID_IMAGE_BASE64" => Self::InvalidImageBase64,
            "INVALID_IMAGE" => Self::InvalidImage,
            "IMAGE_TYPE_MISMATCH" => Self::ImageTypeMismatch,
            "IMAGE_TOO_LARGE" => Self::ImageTooLarge,
            "IMAGE_TOO_MANY_PIXELS" => Self::ImageTooManyPixels,
            "IMAGE_DIMENSION_TOO_LARGE" => Self::ImageDimensionTooLarge,
            "MODEL_DOES_NOT_SUPPORT_IMAGES" => Self::ModelDoesNotSupportImages,
            "SUBAGENT_FILE_UNSUPPORTED" => Self::SubagentFileUnsupported,
            "FILE_NOT_STAGED" => Self::FileNotStaged,
            "INVALID_FILE_BASE64" => Self::InvalidFileBase64,
            "INVALID_ATTACHMENT_REF" => Self::InvalidAttachmentRef,
            "ATTACHMENT_CORRUPT" => Self::AttachmentCorrupt,
            "ATTACHMENT_WRITE_FAILED" => Self::AttachmentWriteFailed,
            "ATTACHMENT_NOT_FOUND" => Self::AttachmentNotFound,
            "ATTACHMENT_READ_FAILED" => Self::AttachmentReadFailed,
            "ATTACHMENT_FILES_UNSUPPORTED" => Self::AttachmentFilesUnsupported,
            "QUEUE_EDIT_NON_TEXT" => Self::QueueEditNonText,
            other => Self::Other(other.to_owned()),
        }
    }
}

/// One prompt content part submitted to `session/prompt`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PromptPart {
    /// Plain user text.
    Text(String),
    /// Opaque receipt returned by `POST /api/session/uploadFileBinary` for this Session.
    File { receipt_id: String },
    /// Canonical base64-encoded image upload (`image/png`, `image/jpeg`, `image/webp`, or `image/gif`).
    Image {
        media_type: String,
        data: String,
        name: Option<String>,
    },
}

/// Durable reference to one normalized image attachment stored by the Host.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ImageAttachmentRef {
    pub attachment_id: String,
    pub media_type: String,
    pub bytes: u64,
    pub width: u32,
    pub height: u32,
    pub name: Option<String>,
    pub original_dimensions: Option<(u32, u32)>,
}

/// Durable reference to one verbatim file attachment stored by the Host.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FileAttachmentRef {
    pub attachment_id: String,
    pub name: String,
    pub bytes: u64,
}

/// Staged file-upload receipt returned by `POST /api/session/uploadFileBinary` without `mediaType`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UploadedFileReceipt {
    pub receipt_id: String,
    pub file: FileAttachmentRef,
}

/// Staged image-upload receipt returned by `POST /api/session/uploadFileBinary` with `mediaType`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UploadedImageReceipt {
    pub receipt_id: String,
    pub image: ImageAttachmentRef,
}

/// Staged attachment receipt returned by `POST /api/session/uploadFileBinary`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum UploadedAttachment {
    File(UploadedFileReceipt),
    Image(UploadedImageReceipt),
}

impl UploadedAttachment {
    /// Opaque receipt id bound to the target Session for use in [`PromptPart::File`].
    #[must_use]
    pub fn receipt_id(&self) -> &str {
        match self {
            Self::File(receipt) => &receipt.receipt_id,
            Self::Image(receipt) => &receipt.receipt_id,
        }
    }
}

/// Verified image attachment reference and decoded raw bytes from `session/attachment`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ImageAttachmentData {
    pub attachment: ImageAttachmentRef,
    pub bytes: Vec<u8>,
}

/// Host-wide image-intake limits projected under `imageLimits`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ImageLimitsProjection {
    pub media_types: Vec<String>,
    pub max_image_bytes: u64,
    pub max_images_per_message: usize,
    pub max_message_image_bytes: u64,
    pub max_image_pixels: u64,
    pub max_image_dimension: u32,
}

/// Entry kind returned by `fileReferences/list`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FileReferenceKind {
    File,
    Directory,
}

/// One workspace path candidate returned by `fileReferences/list`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FileReferenceCandidate {
    pub path: String,
    pub kind: FileReferenceKind,
}

/// Parse the `imageLimits` Session projection value.
pub fn parse_image_limits(value: &Value) -> ClientResult<ImageLimitsProjection> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "imageLimits projection value must be an object",
    ))?;
    let media_types = object
        .get("mediaTypes")
        .and_then(Value::as_array)
        .ok_or(ClientError::Protocol(
            "imageLimits projection omitted mediaTypes",
        ))?
        .iter()
        .map(|entry| {
            entry
                .as_str()
                .filter(|media_type| !media_type.is_empty())
                .map(str::to_owned)
                .ok_or(ClientError::Protocol(
                    "imageLimits mediaTypes entry must be a non-empty string",
                ))
        })
        .collect::<ClientResult<Vec<_>>>()?;
    let max_image_bytes = required_positive_u64(
        object,
        "maxImageBytes",
        "imageLimits projection had invalid maxImageBytes",
    )?;
    let max_images_per_message = usize::try_from(required_positive_u64(
        object,
        "maxImagesPerMessage",
        "imageLimits projection had invalid maxImagesPerMessage",
    )?)
    .map_err(|_| ClientError::Protocol("imageLimits maxImagesPerMessage exceeded usize"))?;
    let max_message_image_bytes = required_positive_u64(
        object,
        "maxMessageImageBytes",
        "imageLimits projection had invalid maxMessageImageBytes",
    )?;
    let max_image_pixels = required_positive_u64(
        object,
        "maxImagePixels",
        "imageLimits projection had invalid maxImagePixels",
    )?;
    let max_image_dimension = required_positive_u32(
        object,
        "maxImageDimension",
        "imageLimits projection had invalid maxImageDimension",
    )?;
    Ok(ImageLimitsProjection {
        media_types,
        max_image_bytes,
        max_images_per_message,
        max_message_image_bytes,
        max_image_pixels,
        max_image_dimension,
    })
}

/// Parse one Host [`ImageAttachmentRef`] object.
pub fn parse_image_attachment_ref(value: &Value) -> ClientResult<ImageAttachmentRef> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "image attachment reference must be an object",
    ))?;
    let attachment_id = required_string_with_message(
        value,
        "attachmentId",
        "image attachment reference omitted attachmentId",
    )?;
    let media_type = required_string_with_message(
        value,
        "mediaType",
        "image attachment reference omitted mediaType",
    )?;
    let bytes = required_positive_u64(
        object,
        "bytes",
        "image attachment reference had invalid bytes",
    )?;
    let width = required_positive_u32(
        object,
        "width",
        "image attachment reference had invalid width",
    )?;
    let height = required_positive_u32(
        object,
        "height",
        "image attachment reference had invalid height",
    )?;
    let name = match parse_optional_string(
        object.get("name"),
        "image attachment reference had invalid name",
    )? {
        None => None,
        Some(name) if name.is_empty() => None,
        Some(name) => {
            validate_wire_label(
                &name,
                MAX_ATTACHMENT_NAME_BYTES,
                "image attachment reference had invalid name",
            )?;
            Some(name)
        }
    };
    let original_dimensions = match object.get("originalDimensions") {
        None | Some(Value::Null) => None,
        Some(dims) => {
            let dims_obj = dims.as_object().ok_or(ClientError::Protocol(
                "image attachment originalDimensions must be an object",
            ))?;
            let orig_w = required_positive_u32(
                dims_obj,
                "width",
                "image attachment originalDimensions had invalid width",
            )?;
            let orig_h = required_positive_u32(
                dims_obj,
                "height",
                "image attachment originalDimensions had invalid height",
            )?;
            Some((orig_w, orig_h))
        }
    };
    Ok(ImageAttachmentRef {
        attachment_id,
        media_type,
        bytes,
        width,
        height,
        name,
        original_dimensions,
    })
}

/// Parse one Host [`FileAttachmentRef`] object.
pub fn parse_file_attachment_ref(value: &Value) -> ClientResult<FileAttachmentRef> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "file attachment reference must be an object",
    ))?;
    let attachment_id = required_string_with_message(
        value,
        "attachmentId",
        "file attachment reference omitted attachmentId",
    )?;
    let name =
        required_string_with_message(value, "name", "file attachment reference omitted name")?;
    validate_wire_label(
        &name,
        MAX_ATTACHMENT_NAME_BYTES,
        "file attachment reference had invalid name",
    )?;
    let bytes = object
        .get("bytes")
        .and_then(Value::as_u64)
        .ok_or(ClientError::Protocol(
            "file attachment reference had invalid bytes",
        ))?;
    Ok(FileAttachmentRef {
        attachment_id,
        name,
        bytes,
    })
}

/// Validate prompt content parts before sending `session/prompt`.
///
/// Requires a non-empty list where every file and image part carries non-blank
/// wire fields and at least one non-blank text or attachment part is present.
pub fn validate_prompt_parts(parts: &[PromptPart]) -> ClientResult<()> {
    if parts.is_empty() {
        return Err(ClientError::Protocol(
            "session/prompt requires at least one part",
        ));
    }
    let mut has_content = false;
    for part in parts {
        match part {
            PromptPart::Text(text) => {
                if !text.trim().is_empty() {
                    has_content = true;
                }
            }
            PromptPart::File { receipt_id } => {
                if receipt_id.trim().is_empty() {
                    return Err(ClientError::Protocol(
                        "session/prompt file part requires a non-empty receiptId",
                    ));
                }
                has_content = true;
            }
            PromptPart::Image {
                media_type, data, ..
            } => {
                if media_type.trim().is_empty() || data.trim().is_empty() {
                    return Err(ClientError::Protocol(
                        "session/prompt image part requires non-empty mediaType and data",
                    ));
                }
                has_content = true;
            }
        }
    }
    if !has_content {
        return Err(ClientError::Protocol(
            "session/prompt requires at least one non-empty text or attachment part",
        ));
    }
    Ok(())
}

/// One attachment submitted alongside a `commands/execute` invocation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CommandSubmitAttachment {
    /// Staged file-upload receipt resolved by the Host's Session upload owner.
    File { receipt_id: String },
    /// Canonical base64-encoded image upload (`image/png`, `image/jpeg`, `image/webp`, or `image/gif`).
    Image {
        media_type: String,
        data: String,
        name: Option<String>,
    },
}

/// Normalized handler result returned inside a matched `commands/execute` response.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CommandExecuteOutcome {
    Success {
        text: Option<String>,
        source_event_seq: Option<i64>,
    },
    Error {
        text: String,
    },
}

/// Response from the unary `commands/execute` RPC.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CommandExecuteResponse {
    /// The Host returned `undefined` / `null` because syntax or command name did not resolve.
    NotMatched,
    /// The command resolved and settled with its lifecycle pairing id and outcome.
    Matched {
        command_id: String,
        result: CommandExecuteOutcome,
    },
}

/// Validate a permission preset key before formatting `/permission <preset>`.
///
/// Requires a non-empty, length-bounded ASCII identifier starting with an ASCII
/// alphanumeric character and containing only `[A-Za-z0-9._:-]`, and rejects
/// the reserved derived-only `custom` value.
pub fn validate_permission_preset(preset: &str) -> ClientResult<()> {
    let bytes = preset.as_bytes();
    if bytes.is_empty()
        || bytes.len() > MAX_PERMISSION_PRESET_BYTES
        || preset == PERMISSION_PRESET_CUSTOM
        || !bytes[0].is_ascii_alphanumeric()
        || !bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-'))
    {
        return Err(ClientError::Protocol("invalid permission preset name"));
    }
    Ok(())
}

/// Format the canonical `/permission <preset>` slash command after validating `preset`.
pub fn permission_preset_command_line(preset: &str) -> ClientResult<String> {
    validate_permission_preset(preset)?;
    Ok(format!("/permission {preset}"))
}

/// Parse the `permissions` Session projection value (`{ "currentValue": string }`).
pub fn parse_permission_selection(value: &Value) -> ClientResult<PermissionSelection> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "permissions projection value must be an object",
    ))?;
    let current_value = object
        .get("currentValue")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or(ClientError::Protocol(
            "permissions projection omitted currentValue",
        ))?;
    Ok(PermissionSelection { current_value })
}

/// Redacted status of one Host credential reference (`credentials/describe`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CredentialInfo {
    pub configured: bool,
    pub source: Option<String>,
    pub writable: bool,
    pub masked: Option<String>,
}

/// One redacted namespace returned by `settings/describe`, `settings/update`, or `settings/mutate`.
#[derive(Clone, Debug, PartialEq)]
pub struct SettingsNamespaceView {
    pub ns: String,
    pub auto_generate: bool,
    pub schema: Value,
    pub value: Value,
    pub base: Option<Value>,
    pub user: Option<Value>,
    pub revision: u64,
}

/// Complete redacted settings view returned by `settings/describe`.
#[derive(Clone, Debug, PartialEq)]
pub struct SettingsDescription {
    pub writable: bool,
    pub has_document: bool,
    pub namespaces: Vec<SettingsNamespaceView>,
}

/// One path-addressed edit for `settings/mutate`.
#[derive(Clone, Debug, PartialEq)]
pub enum SettingsPathOp {
    Set { path: Vec<String>, value: Value },
    Unset { path: Vec<String> },
}

/// Native authentication metadata advertised for a built-in provider by
/// `llm/listConfigurableProviders`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NativeAuth {
    pub env: Vec<String>,
    pub oauth: bool,
}

/// One configurable provider entry returned by `llm/listConfigurableProviders`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfigurableProvider {
    pub provider: String,
    pub display_name: String,
    pub settings_ns: String,
    pub settings_path: Vec<String>,
    pub declared: Option<bool>,
    pub default_base_url: Option<String>,
    pub native_auth: Option<NativeAuth>,
    pub base_url_env: Vec<String>,
    pub error: Option<String>,
}

/// Draft provider request for `llm/discoverModels`.
///
/// The optional `api_key` is redacted in [`fmt::Debug`] so callers cannot log
/// secrets accidentally.
#[derive(Clone, Default, Eq, PartialEq)]
pub struct ModelDiscoveryRequest {
    pub provider: Option<String>,
    pub base_url: Option<String>,
    pub api: Option<String>,
    pub api_key: Option<String>,
}

impl fmt::Debug for ModelDiscoveryRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ModelDiscoveryRequest")
            .field("provider", &self.provider)
            .field("base_url", &self.base_url)
            .field("api", &self.api)
            .field("api_key", &self.api_key.as_ref().map(|_| "[redacted]"))
            .finish()
    }
}

/// One candidate model returned by `llm/discoverModels`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DiscoveredModel {
    pub id: String,
    pub name: Option<String>,
    pub context_window: Option<u64>,
    pub max_tokens: Option<u64>,
}

/// One approval delivered by the answering `$events` generation.
#[derive(Clone, Debug, PartialEq)]
pub struct ApprovalRequest {
    pub client_id: String,
    /// Opaque correlation ID delivered at most once within this client generation.
    pub event_id: String,
    pub agent_id: String,
    /// Original Host approval request after transport-only Agent/signal removal.
    pub request: Value,
}

/// Decisions supported by the minimal client.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ApprovalOutcome {
    AllowedOnce,
    Rejected,
}

impl ApprovalOutcome {
    fn as_str(self) -> &'static str {
        match self {
            Self::AllowedOnce => "allowed-once",
            Self::Rejected => "rejected",
        }
    }
}

/// One selectable option offered on a user question.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UserQuestionOption {
    pub label: String,
    pub description: Option<String>,
}

/// Optional caller-declared presentation intent on a user question.
///
/// Unknown tags degrade gracefully to generic question UI instead of failing wire decode.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum UserQuestionIntent {
    PlanReview {
        approve: String,
        call_id: Option<String>,
    },
    Approval {
        approve: String,
        reject: String,
        always: Option<String>,
        subject_name: Option<String>,
        display_question: Option<String>,
        display_detail: Option<String>,
        display_approve: Option<String>,
    },
    Unknown(String),
}

/// One structured question carried by a `user-questions/request` waterfall.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UserQuestionItem {
    pub id: String,
    pub question: String,
    pub header: Option<String>,
    pub detail: Option<String>,
    pub options: Vec<UserQuestionOption>,
    pub multi_select: bool,
    pub intent: Option<UserQuestionIntent>,
}

/// Optional foreground wait metadata attached to a user-question request.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UserQuestionWait {
    pub call_id: String,
    pub timed: bool,
}

/// One `user-questions/request` waterfall delivered by the answering `$events` generation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UserQuestionRequest {
    pub client_id: String,
    /// Opaque correlation ID delivered at most once within this client generation.
    pub event_id: String,
    pub agent_id: String,
    pub questions: Vec<UserQuestionItem>,
    pub wait: Option<UserQuestionWait>,
}

/// Structured answer for one question item.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UserQuestionAnswer {
    pub id: String,
    pub selected: Vec<String>,
    pub custom: Option<String>,
}

/// Wire error codes recognized by `@deepseek-ai/dsh-user-questions`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum UserQuestionErrorCode {
    AskCancelled,
    AskAborted,
    AskTimedOut,
}

impl UserQuestionErrorCode {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AskCancelled => "ASK_CANCELLED",
            Self::AskAborted => "ASK_ABORTED",
            Self::AskTimedOut => "ASK_TIMED_OUT",
        }
    }
}

/// Outcome returned for a `user-questions/request` waterfall via `$events/result`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum UserQuestionOutcome {
    Answered {
        answers: Vec<UserQuestionAnswer>,
    },
    Rejected {
        code: UserQuestionErrorCode,
        message: String,
    },
    Delegate,
}

/// Lifecycle state of a Host background job (`@deepseek-ai/dsh-jobs/view`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum JobStatus {
    Running,
    Stopping,
    Completed,
    Killed,
    Failed,
}

impl JobStatus {
    /// True once the job reached a terminal outcome (`completed`, `killed`, or `failed`).
    #[must_use]
    pub const fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Killed | Self::Failed)
    }
}

/// Output ring coordinates and retained spill-file paths for one job.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct JobOutputMeta {
    pub total: u64,
    pub earliest: u64,
    pub spill_paths: Vec<String>,
}

/// Read-only projection of one background job from `job/list` or `job/follow`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobView {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub owner: Option<String>,
    pub output_limit_bytes: Option<u64>,
    pub status: JobStatus,
    pub progress: Option<String>,
    pub detail: Option<String>,
    pub started_at: u64,
    pub finished_at: Option<u64>,
    pub output: JobOutputMeta,
}

/// One frame from the `job/list` whole-set roster stream.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum JobListFrame {
    Rows { jobs: Vec<JobView> },
}

/// Stream channel label of one output chunk (`@deepseek-ai/dsh-jobs/view`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum JobChunkChannel {
    Stdout,
    Stderr,
    Log,
}

/// One retained chunk from a job's output ring.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobChunk {
    pub at: u64,
    pub text: String,
    pub channel: Option<JobChunkChannel>,
    pub gap_before: bool,
}

/// One frame from the on-demand `job/follow` observation stream.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum JobFollowFrame {
    Opened {
        job: JobView,
        from: u64,
    },
    Output {
        chunks: Vec<JobChunk>,
        next: u64,
        lossy: bool,
    },
    Status {
        job: JobView,
    },
}

/// Outcome of a human-initiated `job/kill` RPC.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum JobKillOutcome {
    Requested,
    AlreadyFinished,
    NotFound,
}

/// Persistence format status reported on a `session/list` entry.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SessionFormatStatus {
    Current,
    MigrationRequired,
}

/// Origin tag reported on a `session/list` entry.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SessionOrigin {
    Subagent,
}

/// Sequence space of a `session/list` row's summary projection block.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SessionProjectionHintsKind {
    /// Live registry snapshot whose `as_of_seq` shares the Session's sequence space.
    Sequenced,
    /// Persisted projection-cache view whose `as_of_seq` must not be compared with live seqs.
    Cached,
}

/// Summary projection hints carried on a `session/list` entry.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionProjectionHints {
    pub kind: SessionProjectionHintsKind,
    pub as_of_seq: i64,
    pub values: HashMap<String, Value>,
}

/// One Session list entry returned by `session/list`.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionSummary {
    pub session_id: String,
    pub updated_at: u64,
    pub agent_available: bool,
    pub format_status: Option<SessionFormatStatus>,
    pub running: bool,
    pub blank: bool,
    pub parent_session_id: Option<String>,
    pub origin: Option<SessionOrigin>,
    pub cwd: Option<String>,
    /// Extracted non-empty `title` string from `projections.values["title"]`, when present.
    pub title: Option<String>,
    pub projections: Option<SessionProjectionHints>,
    /// Optional pending-input classifications reported on `session/list`, when present.
    pub pending_input: Vec<SessionPendingInput>,
}

/// One message-content hit returned by `session/search`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SessionSearchHit {
    pub session_id: String,
    pub snippet: String,
}

/// Bounded response returned by `session/search`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SessionSearchResult {
    pub items: Vec<SessionSearchHit>,
    pub has_more: bool,
}

/// Request payload for `session/fork`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SessionForkRequest {
    pub session_id: String,
    pub at_seq: Option<i64>,
    pub allow_migration: Option<bool>,
}

/// Identity of a newly forked Session returned by `session/fork`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SessionForkResult {
    pub session_id: String,
}

/// Cross-session attention summary extracted from a `userQuestions` projection value.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct UserQuestionsAttention {
    /// Whether at least one unanswered user question is currently active.
    pub has_pending: bool,
    /// Number of active unanswered question calls.
    pub active_count: usize,
    /// Best-effort short display title/prompt from the first active question, when available.
    pub title: Option<String>,
}

/// Complete projection values for one Session at an exact event cursor.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionProjectionBaseline {
    pub as_of_seq: i64,
    pub values: HashMap<String, Value>,
}

impl SessionProjectionBaseline {
    /// Extract cross-session `userQuestions` attention metadata when this baseline
    /// carries a recognizable `userQuestions` projection value.
    #[must_use]
    pub fn user_questions_attention(&self) -> Option<UserQuestionsAttention> {
        self.values
            .get("userQuestions")
            .and_then(parse_user_questions_projection)
    }
}

/// Complete projection snapshot returned by the unary `session/projections` RPC.
#[derive(Clone, Debug, PartialEq)]
pub enum SessionProjections {
    /// Exact projections for a live or observed durable Session at `as_of_seq`.
    Sequenced(SessionProjectionBaseline),
    /// Cached projection hints for a Session awaiting durable storage migration.
    MigrationRequired { values: HashMap<String, Value> },
}

impl SessionProjections {
    /// Sequence cursor of this snapshot when it is in the Session's live sequence space.
    #[must_use]
    pub const fn as_of_seq(&self) -> Option<i64> {
        match self {
            Self::Sequenced(baseline) => Some(baseline.as_of_seq),
            Self::MigrationRequired { .. } => None,
        }
    }

    /// Keyed projection values carried by this snapshot.
    #[must_use]
    pub const fn values(&self) -> &HashMap<String, Value> {
        match self {
            Self::Sequenced(baseline) => &baseline.values,
            Self::MigrationRequired { values } => values,
        }
    }

    /// Parse the `permissions` projection when the Host composes permission presets.
    ///
    /// Returns `Ok(None)` when the `permissions` key is absent (capability unavailable).
    pub fn permission_selection(&self) -> ClientResult<Option<PermissionSelection>> {
        self.values()
            .get("permissions")
            .map(parse_permission_selection)
            .transpose()
    }

    /// Parse the `imageLimits` projection when the Host advertises image-intake limits.
    ///
    /// Returns `Ok(None)` when the `imageLimits` key is absent.
    pub fn image_limits(&self) -> ClientResult<Option<ImageLimitsProjection>> {
        self.values()
            .get("imageLimits")
            .map(parse_image_limits)
            .transpose()
    }
}

/// One changed projection key/value entry inside a projection update.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionProjectionChange {
    pub key: String,
    pub val: Value,
}

impl SessionProjectionChange {
    /// Extract cross-session `userQuestions` attention metadata when this change
    /// updates `"userQuestions"` with a recognizable payload.
    #[must_use]
    pub fn user_questions_attention(&self) -> Option<UserQuestionsAttention> {
        (self.key == "userQuestions")
            .then(|| parse_user_questions_projection(&self.val))
            .flatten()
    }
}

/// One incremental projection update frame from `session/observeProjections`.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionProjectionUpdate {
    /// Committed event sequence that caused every listed change.
    pub seq: i64,
    /// Client-visible projection keys whose value changed at `seq`.
    pub changes: Vec<SessionProjectionChange>,
}

/// One frame from the Host-wide `session/control` stream.
#[derive(Clone, Debug, PartialEq)]
pub enum SessionControlEvent {
    Baseline {
        projections: HashMap<String, SessionProjectionBaseline>,
    },
    Projection {
        session_id: String,
        seq: i64,
        changes: Vec<SessionProjectionChange>,
    },
}

/// One durable Workspace projection from `workspace/*` RPCs and `workspace/follow`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkspaceRecord {
    pub id: String,
    pub path: String,
    pub title: String,
    pub session_ids: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// Complete Workspace baseline or replacement snapshot from `workspace/follow`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkspaceSnapshot {
    pub items: Vec<WorkspaceRecord>,
    pub archived_session_ids: Vec<String>,
    pub pinned_session_ids: Vec<String>,
}

/// One frame from the `workspace/follow` state stream.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum WorkspaceFollowEvent {
    Baseline(WorkspaceSnapshot),
    Replace(WorkspaceSnapshot),
    Upsert(WorkspaceRecord),
    Remove { workspace_id: String },
    Order { workspace_ids: Vec<String> },
    Archived { archived_session_ids: Vec<String> },
    Pinned { pinned_session_ids: Vec<String> },
}

/// Delivery mode for `session/prompt`.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum PromptMode {
    #[default]
    Queue,
    Steer,
}

impl PromptMode {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Queue => "queue",
            Self::Steer => "steer",
        }
    }
}

/// Placement of a pending item inside the Host's live Agent inbox.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum QueuePlacement {
    Queued,
    Steering,
    Context,
}

/// One pending live-Agent inbox item returned by `session/state` and `session/observeState`.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionQueuedItem {
    pub id: String,
    pub placement: QueuePlacement,
    pub rpc_id: Option<String>,
    pub content: Vec<Value>,
}

impl SessionQueuedItem {
    /// Concatenate all `"text"` content blocks separated by newlines.
    #[must_use]
    pub fn text(&self) -> String {
        let mut text = String::new();
        for block in &self.content {
            if block.get("type").and_then(Value::as_str) != Some("text") {
                continue;
            }
            let Some(part) = block.get("text").and_then(Value::as_str) else {
                continue;
            };
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(part);
        }
        text
    }

    /// Whether any content block is not a `"text"` block (for example, an image or file attachment).
    ///
    /// Queued items with non-text parts cannot be edited in place (`QUEUE_EDIT_NON_TEXT`).
    #[must_use]
    pub fn has_non_text_parts(&self) -> bool {
        self.content
            .iter()
            .any(|block| block.get("type").and_then(Value::as_str) != Some("text"))
    }

    /// Count of non-`"text"` content blocks carried by this queued item.
    #[must_use]
    pub fn non_text_part_count(&self) -> usize {
        self.content
            .iter()
            .filter(|block| block.get("type").and_then(Value::as_str) != Some("text"))
            .count()
    }

    /// Extract durable file references from `"file"` content blocks.
    #[must_use]
    pub fn file_attachments(&self) -> Vec<FileAttachmentRef> {
        self.content
            .iter()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("file"))
            .filter_map(|block| block.get("attachment"))
            .filter_map(|attachment| parse_file_attachment_ref(attachment).ok())
            .collect()
    }

    /// Extract durable image references from `"image"` content blocks.
    #[must_use]
    pub fn image_attachments(&self) -> Vec<ImageAttachmentRef> {
        self.content
            .iter()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("image"))
            .filter_map(|block| block.get("attachment"))
            .filter_map(|attachment| parse_image_attachment_ref(attachment).ok())
            .collect()
    }
}

/// State-owned classification of pending forwarded Remote events in `SessionStateSnapshot`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SessionPendingInput {
    Approval,
    Question,
    Other,
}

/// Complete passive Session state snapshot from `session/state` or `session/observeState`.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionStateSnapshot {
    pub cursor: i64,
    pub active: bool,
    pub running: bool,
    pub queue: Option<Vec<SessionQueuedItem>>,
    pub pending_input: Vec<SessionPendingInput>,
}

/// Client-requested mutation of a still-pending Host queue item via `session/updateQueue`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum QueueUpdateAction {
    Edit { text: String },
    Remove,
    Steer,
}

/// One item from the automatically opened `$events` stream.
#[derive(Clone, Debug, PartialEq)]
pub enum HostEvent {
    Emit {
        event: String,
        args: Value,
    },
    /// Payload-free notification (`permission-presets/catalog-changed`) that the
    /// Host's process-level permission preset catalog changed and should be re-read.
    PermissionPresetsCatalogChanged,
    /// Payload-free notification (`commands/change`) that the Host's slash-command
    /// registry changed and active command lists should be re-read.
    CommandsChanged,
    Approval(ApprovalRequest),
    UserQuestion(UserQuestionRequest),
    /// A non-approval, non-user-question waterfall, retained as raw JSON for the caller.
    Waterfall {
        event: String,
        event_id: String,
        agent_id: String,
        request: Value,
    },
    Cancelled {
        event_id: String,
    },
}

/// One logical Remote stream. Items are endpoint-owned JSON values, without mux framing.
/// Each downstream queue is bounded; overflow fails only this logical stream.
pub struct DshStream {
    id: String,
    opening: Option<Value>,
    receiver: mpsc::Receiver<StreamMessage>,
    commands: mpsc::Sender<MuxCommand>,
    shared: Arc<MuxShared>,
    overflowed: Arc<AtomicBool>,
    active: bool,
}

impl DshStream {
    /// Read the next raw item. `Ok(None)` is a Host `end` frame.
    pub async fn next(&mut self) -> ClientResult<Option<Value>> {
        if let Some(opening) = self.opening.take() {
            return Ok(Some(opening));
        }
        match self.receiver.recv().await {
            Some(StreamMessage::Item(value)) => Ok(Some(value)),
            Some(StreamMessage::End) => {
                self.active = false;
                Ok(None)
            }
            Some(StreamMessage::Failed(error)) => {
                self.active = false;
                Err(error)
            }
            None => {
                self.active = false;
                if self.overflowed.load(Ordering::Acquire) {
                    return Err(ClientError::StreamOverflow);
                }
                Err(self
                    .shared
                    .terminal_failure()
                    .unwrap_or(ClientError::ConnectionClosed))
            }
        }
    }

    /// Cancel this logical stream. Dropping the handle has the same effect.
    pub fn cancel(&mut self) {
        if !self.active {
            return;
        }
        self.active = false;
        // Wake a mux send blocked on a full queue; cancellation must not require more reads.
        self.receiver.close();
        lock_streams(&self.shared).remove(&self.id);
        cancel_or_stop(&self.commands, &self.shared, self.id.clone());
    }
}

impl Drop for DshStream {
    fn drop(&mut self) {
        self.cancel();
    }
}

/// Typed wrapper over a `job/list` logical stream.
pub struct JobListStream {
    stream: DshStream,
}

impl JobListStream {
    /// Read and parse the next `job/list` frame. `Ok(None)` is a Host `end` frame.
    pub async fn next(&mut self) -> ClientResult<Option<JobListFrame>> {
        match self.stream.next().await? {
            Some(value) => parse_job_list_frame(&value).map(Some),
            None => Ok(None),
        }
    }

    /// Cancel this logical stream. Dropping the handle has the same effect.
    pub fn cancel(&mut self) {
        self.stream.cancel();
    }
}

/// Typed wrapper over a `job/follow` logical stream.
pub struct JobFollowStream {
    stream: DshStream,
}

impl JobFollowStream {
    /// Read and parse the next `job/follow` frame. `Ok(None)` is a Host `end` frame.
    pub async fn next(&mut self) -> ClientResult<Option<JobFollowFrame>> {
        match self.stream.next().await? {
            Some(value) => parse_job_follow_frame(&value).map(Some),
            None => Ok(None),
        }
    }

    /// Cancel this logical stream. Dropping the handle has the same effect.
    pub fn cancel(&mut self) {
        self.stream.cancel();
    }
}

/// Typed wrapper over the Host-wide `session/control` logical stream.
pub struct SessionControlStream {
    stream: DshStream,
}

impl SessionControlStream {
    /// Read and parse the next `session/control` frame. `Ok(None)` is a Host `end` frame.
    pub async fn next(&mut self) -> ClientResult<Option<SessionControlEvent>> {
        match self.stream.next().await? {
            Some(value) => parse_session_control_event(&value).map(Some),
            None => Ok(None),
        }
    }

    /// Cancel this logical stream. Dropping the handle has the same effect.
    pub fn cancel(&mut self) {
        self.stream.cancel();
    }
}

/// Typed wrapper over the `workspace/follow` logical stream.
pub struct WorkspaceFollowStream {
    stream: DshStream,
}

impl WorkspaceFollowStream {
    /// Read and parse the next `workspace/follow` frame. `Ok(None)` is a Host `end` frame.
    pub async fn next(&mut self) -> ClientResult<Option<WorkspaceFollowEvent>> {
        match self.stream.next().await? {
            Some(value) => parse_workspace_follow_event(&value).map(Some),
            None => Ok(None),
        }
    }

    /// Cancel this logical stream. Dropping the handle has the same effect.
    pub fn cancel(&mut self) {
        self.stream.cancel();
    }
}

/// Typed wrapper over the `session/observeState` logical stream.
pub struct SessionObserveStateStream {
    stream: DshStream,
}

impl SessionObserveStateStream {
    /// Read and parse the next `session/observeState` snapshot. `Ok(None)` is a Host `end` frame.
    pub async fn next(&mut self) -> ClientResult<Option<SessionStateSnapshot>> {
        match self.stream.next().await? {
            Some(value) => parse_session_state_snapshot(&value).map(Some),
            None => Ok(None),
        }
    }

    /// Cancel this logical stream. Dropping the handle has the same effect.
    pub fn cancel(&mut self) {
        self.stream.cancel();
    }
}

/// Typed wrapper over the `session/observeProjections` logical stream.
///
/// [`DshClient::observe_projections`] consumes and verifies the opening
/// `{ "type": "ready" }` frame before returning this handle, so every item
/// yielded by [`Self::next`] is an incremental [`SessionProjectionUpdate`].
pub struct SessionObserveProjectionsStream {
    stream: DshStream,
}

impl SessionObserveProjectionsStream {
    /// Read and parse the next `session/observeProjections` update frame.
    /// `Ok(None)` is a Host `end` frame.
    pub async fn next(&mut self) -> ClientResult<Option<SessionProjectionUpdate>> {
        match self.stream.next().await? {
            Some(value) => parse_session_projection_update(&value).map(Some),
            None => Ok(None),
        }
    }

    /// Cancel this logical stream. Dropping the handle has the same effect.
    pub fn cancel(&mut self) {
        self.stream.cancel();
    }
}

/// Selector and optional resume cursor for the `work/follow` event stream.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct WorkFollowRequest {
    pub space_id: Option<String>,
    pub project_id: Option<String>,
    pub cwd: Option<String>,
    pub global: Option<bool>,
    pub after_seq: Option<u64>,
}

/// One persisted or live ledger mutation event yielded by `work/follow`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkChangeEvent {
    pub seq: u64,
    pub space_id: String,
    pub event_type: String,
    pub item_id: Option<String>,
    pub batch_id: Option<String>,
    pub at: String,
}

/// Typed wrapper over the `work/follow` logical stream.
///
/// Unlike baseline-first streams (`session/control`, `workspace/follow`),
/// `work/follow` emits no synthetic opening frame when no persisted events
/// follow `afterSeq`; live mutations arrive via [`Self::next_event`].
pub struct WorkFollowStream {
    stream: DshStream,
}

impl WorkFollowStream {
    /// Read and parse the next `work/follow` change event. `Ok(None)` is a Host `end` frame.
    pub async fn next_event(&mut self) -> ClientResult<Option<WorkChangeEvent>> {
        match self.stream.next().await? {
            Some(value) => parse_work_change_event(&value).map(Some),
            None => Ok(None),
        }
    }

    /// Cancel this logical stream. Dropping the handle has the same effect.
    pub fn cancel(&mut self) {
        self.stream.cancel();
    }
}

/// Point-in-time summary of live Host work returned by `metis/hostActivity`.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct HostActivitySnapshot {
    pub running_sessions: u64,
    pub queued_prompt_count: u64,
    pub pending_inputs: u64,
    pub running_jobs: u64,
    pub verifying_deliveries: u64,
}

impl HostActivitySnapshot {
    /// Whether the Host has no active sessions, queued prompts, pending user
    /// inputs, running jobs, or in-flight delivery verifications.
    #[must_use]
    pub const fn is_quiescent(&self) -> bool {
        self.running_sessions == 0
            && self.queued_prompt_count == 0
            && self.pending_inputs == 0
            && self.running_jobs == 0
            && self.verifying_deliveries == 0
    }

    /// Concise human-readable summary of active Host work for CLI and upgrade
    /// diagnostics.
    #[must_use]
    pub fn summary(&self) -> String {
        if self.is_quiescent() {
            return "idle".to_owned();
        }
        let mut parts = Vec::with_capacity(5);
        for (count, singular, plural) in [
            (self.running_sessions, "running session", "running sessions"),
            (self.queued_prompt_count, "queued prompt", "queued prompts"),
            (self.pending_inputs, "pending input", "pending inputs"),
            (self.running_jobs, "running job", "running jobs"),
            (
                self.verifying_deliveries,
                "verifying delivery",
                "verifying deliveries",
            ),
        ] {
            if count > 0 {
                let label = if count == 1 { singular } else { plural };
                parts.push(format!("{count} {label}"));
            }
        }
        parts.join(", ")
    }
}

impl fmt::Display for HostActivitySnapshot {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.summary())
    }
}

/// Request payload for `metis/prepareRestart`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct PrepareRestartRequest {
    pub old_build_sha: Option<String>,
    pub target_build_sha: Option<String>,
    pub reason: Option<String>,
    pub ttl_ms: Option<u64>,
}

/// Restart handoff metadata returned by `metis/prepareRestart`.
///
/// The handoff `token` is redacted in [`fmt::Debug`] so callers cannot log
/// sensitive handoff credentials accidentally.
#[derive(Clone, Eq, PartialEq)]
pub struct PrepareRestartResult {
    pub path: String,
    pub token: String,
    pub session_count: u64,
    pub captured_at: String,
}

impl fmt::Debug for PrepareRestartResult {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PrepareRestartResult")
            .field("path", &self.path)
            .field("token", &"[redacted]")
            .field("session_count", &self.session_count)
            .field("captured_at", &self.captured_at)
            .finish()
    }
}

/// The `$events` stream split from its [`DshClient`], retaining the opaque
/// client generation so approval correlation stays exact.
pub struct HostEvents {
    stream: DshStream,
    client_id: String,
}

impl HostEvents {
    /// Read and parse one forwarded Host event.
    pub async fn next(&mut self) -> ClientResult<HostEvent> {
        let value = self
            .stream
            .next()
            .await?
            .ok_or(ClientError::ConnectionClosed)?;
        parse_host_event(&value, &self.client_id)
    }

    /// Cancel the logical stream. Dropping the handle has the same effect.
    pub fn cancel(&mut self) {
        self.stream.cancel();
    }
}

/// Authenticated public dsh client sharing one WebSocket across logical streams.
pub struct DshClient {
    http: reqwest::Client,
    base_url: Url,
    cookie: Cookie,
    sensitive: Arc<Sensitive>,
    config: DshClientConfig,
    next_id: AtomicU64,
    commands: mpsc::Sender<MuxCommand>,
    shared: Arc<MuxShared>,
    events: Option<DshStream>,
    client_id: String,
    task: Option<JoinHandle<()>>,
}

impl DshClient {
    /// Exchange `runtime.auth_url()` for an API cookie and wait for `$events` ready.
    /// Redirects are never followed and `interactions=answer` is always explicit.
    pub async fn connect(auth_url: &str, config: DshClientConfig) -> ClientResult<Self> {
        let (http, base_url, cookie, sensitive) = authenticate(auth_url, config).await?;
        let mut ws_url = base_url
            .join("/api/remote.mux")
            .map_err(|_| ClientError::InvalidAuthUrl)?;
        ws_url
            .set_scheme("ws")
            .map_err(|()| ClientError::InvalidAuthUrl)?;
        let mut request =
            ws_url
                .as_str()
                .into_client_request()
                .map_err(|_| ClientError::Transport {
                    operation: "WebSocket request construction",
                })?;
        let cookie_header = HeaderValue::from_str(&cookie.0)
            .map_err(|_| ClientError::Protocol("authentication cookie is not a valid header"))?;
        request.headers_mut().insert(COOKIE, cookie_header);
        let socket_config = WebSocketConfig::default()
            .max_message_size(Some(MAX_WEBSOCKET_MESSAGE_BYTES))
            .max_frame_size(Some(MAX_WEBSOCKET_MESSAGE_BYTES));
        let (socket, _) = timeout(
            config.stream_open_timeout,
            connect_async_with_config(request, Some(socket_config), false),
        )
        .await
        .map_err(|_| ClientError::Timeout {
            operation: "WebSocket opening",
            timeout: config.stream_open_timeout,
        })?
        .map_err(|_| ClientError::Transport {
            operation: "WebSocket opening",
        })?;

        let (command_sender, command_receiver) = mpsc::channel(MUX_COMMAND_CAPACITY);
        let shared = Arc::new(MuxShared::new());
        let task = tokio::spawn(run_mux(
            socket,
            command_receiver,
            config.stream_open_timeout,
            Arc::clone(&shared),
            Arc::clone(&sensitive),
        ));
        let next_id = AtomicU64::new(0);
        let mut events = match open_mux_stream(
            &command_sender,
            &shared,
            &next_id,
            config,
            "$events",
            json!({}),
        )
        .await
        {
            Ok(stream) => stream,
            Err(error) => {
                task.abort();
                return Err(error);
            }
        };
        let ready = events.opening.take().ok_or(ClientError::Protocol(
            "event stream opening item is missing",
        ))?;
        let client_id = match parse_ready_client_id(&ready) {
            Ok(id) => id,
            Err(error) => {
                task.abort();
                return Err(error);
            }
        };

        Ok(Self {
            http,
            base_url,
            cookie,
            sensitive,
            config,
            next_id,
            commands: command_sender,
            shared,
            events: Some(events),
            client_id,
            task: Some(task),
        })
    }

    /// Exchange `runtime.auth_url()` for an API cookie without opening the
    /// WebSocket `/api/remote.mux` or `$events` stream.
    ///
    /// Intended for short-lived unary RPC callers (such as one-shot CLI
    /// commands) that do not consume host events or mux streams. Stream
    /// operations on this client fail immediately with [`ClientError::ConnectionClosed`].
    pub async fn connect_rpc_only(auth_url: &str, config: DshClientConfig) -> ClientResult<Self> {
        let (http, base_url, cookie, sensitive) =
            authenticate_with_options(auth_url, config, false).await?;
        let (commands, _) = mpsc::channel(1);
        let shared = Arc::new(MuxShared::new());
        shared.terminate(ClientError::ConnectionClosed);
        Ok(Self {
            http,
            base_url,
            cookie,
            sensitive,
            config,
            next_id: AtomicU64::new(0),
            commands,
            shared,
            events: None,
            client_id: String::new(),
            task: None,
        })
    }

    /// Opaque identity of this `$events` generation.
    #[must_use]
    pub fn client_id(&self) -> &str {
        &self.client_id
    }

    /// Create or reuse a Session attached to `project_id`.
    pub async fn create_session(&self, project_id: &str) -> ClientResult<String> {
        let value = self
            .rpc(
                "session/create",
                json!({ "request": { "workspaceId": project_id } }),
            )
            .await?;
        parse_session_id(&value)
    }

    /// Read all visible Session summaries without activating an Agent.
    pub async fn list_sessions(&self) -> ClientResult<Vec<SessionSummary>> {
        let value = self.rpc("session/list", session_list_args()).await?;
        parse_session_list(&value)
    }

    /// Search visible Session message content without activating any Session.
    pub async fn search_sessions(&self, query: &str) -> ClientResult<SessionSearchResult> {
        let value = self
            .rpc("session/search", session_search_args(query))
            .await?;
        parse_session_search(&value)
    }

    /// Fork a Session from an exact inclusive `at_seq` or the latest completed-turn prefix.
    pub async fn fork_session(
        &self,
        session_id: &str,
        at_seq: Option<i64>,
        allow_migration: Option<bool>,
    ) -> ClientResult<SessionForkResult> {
        let request = SessionForkRequest {
            session_id: session_id.to_owned(),
            at_seq,
            allow_migration,
        };
        let value = self
            .rpc("session/fork", session_fork_args(&request)?)
            .await?;
        parse_session_fork(&value)
    }

    /// Open the Host-wide `session/control` stream. The opening frame is verified to be a `baseline`.
    pub async fn control_sessions(&self) -> ClientResult<SessionControlStream> {
        let stream = self.open_stream("session/control", json!({})).await?;
        let Some(opening) = stream.opening.as_ref() else {
            return Err(ClientError::Protocol(
                "session/control did not open with a baseline frame",
            ));
        };
        if !matches!(
            parse_session_control_event(opening)?,
            SessionControlEvent::Baseline { .. }
        ) {
            return Err(ClientError::Protocol(
                "session/control did not open with a baseline frame",
            ));
        }
        Ok(SessionControlStream { stream })
    }

    /// Open the `workspace/follow` state stream. The opening frame is verified to be a `baseline`.
    pub async fn follow_workspaces(&self) -> ClientResult<WorkspaceFollowStream> {
        let stream = self.open_stream("workspace/follow", json!({})).await?;
        let Some(opening) = stream.opening.as_ref() else {
            return Err(ClientError::Protocol(
                "workspace/follow did not open with a baseline frame",
            ));
        };
        if !matches!(
            parse_workspace_follow_event(opening)?,
            WorkspaceFollowEvent::Baseline(_)
        ) {
            return Err(ClientError::Protocol(
                "workspace/follow did not open with a baseline frame",
            ));
        }
        Ok(WorkspaceFollowStream { stream })
    }

    /// Archive a Session from Workspace grouping surfaces, optionally requesting running work to stop.
    pub async fn archive_session(&self, session_id: &str, stop_activity: bool) -> ClientResult<()> {
        self.rpc(
            "workspace/archiveSession",
            workspace_archive_session_args(session_id, stop_activity),
        )
        .await?;
        Ok(())
    }

    /// Restore an archived Session to Workspace grouping surfaces.
    pub async fn unarchive_session(&self, session_id: &str) -> ClientResult<()> {
        self.rpc(
            "workspace/unarchiveSession",
            workspace_session_id_args(session_id),
        )
        .await?;
        Ok(())
    }

    /// Pin an unarchived Session ahead of unpinned Sessions on Workspace grouping surfaces.
    pub async fn pin_session(&self, session_id: &str) -> ClientResult<()> {
        self.rpc(
            "workspace/pinSession",
            workspace_session_id_args(session_id),
        )
        .await?;
        Ok(())
    }

    /// Remove a Session from the Workspace pin set.
    pub async fn unpin_session(&self, session_id: &str) -> ClientResult<()> {
        self.rpc(
            "workspace/unpinSession",
            workspace_session_id_args(session_id),
        )
        .await?;
        Ok(())
    }

    /// Rename a Workspace to a unique non-blank title.
    pub async fn rename_workspace(&self, workspace_id: &str, title: &str) -> ClientResult<()> {
        self.rpc(
            "workspace/rename",
            workspace_rename_args(workspace_id, title),
        )
        .await?;
        Ok(())
    }

    /// Delete one Workspace registration while retaining its directory and Sessions.
    pub async fn delete_workspace(&self, workspace_id: &str) -> ClientResult<()> {
        let value = self
            .rpc("workspace/delete", workspace_delete_args(workspace_id))
            .await?;
        if value.get("deleted").and_then(Value::as_bool) != Some(true) {
            return Err(ClientError::Protocol(
                "workspace/delete response omitted deleted: true",
            ));
        }
        Ok(())
    }

    /// Open the project at `path` and return its current Host metadata.
    pub async fn open_project(&self, path: &str) -> ClientResult<Project> {
        let value = self
            .rpc("project/open", json!({ "request": { "path": path } }))
            .await?;
        parse_project(&value)
    }

    /// Read one project's current metadata and recent Session summary.
    pub async fn get_project(&self, project_id: &str) -> ClientResult<Project> {
        let value = self
            .rpc(
                "project/get",
                json!({ "request": { "projectId": project_id } }),
            )
            .await?;
        parse_project(&value)
    }

    /// Read one UTF-8 file from a Host project and return its content.
    pub async fn read_project_file(&self, project_id: &str, path: &str) -> ClientResult<String> {
        let value = self
            .rpc(
                "project/read",
                json!({ "request": { "projectId": project_id, "path": path } }),
            )
            .await?;
        required_text(&value, "content", "project/read response omitted content")
    }

    /// Read a bounded UTF-8 preview of one file from a Host project via `project/read`
    /// with `allowTruncated: true`.
    pub async fn read_project_file_preview(
        &self,
        project_id: &str,
        path: &str,
        max_bytes: Option<usize>,
    ) -> ClientResult<ProjectReadPreview> {
        let mut request = serde_json::Map::new();
        request.insert("projectId".to_owned(), Value::String(project_id.to_owned()));
        request.insert("path".to_owned(), Value::String(path.to_owned()));
        request.insert("allowTruncated".to_owned(), Value::Bool(true));
        if let Some(max_bytes) = max_bytes {
            request.insert("maxBytes".to_owned(), json!(max_bytes));
        }
        let value = self
            .rpc("project/read", json!({ "request": Value::Object(request) }))
            .await?;
        parse_project_read_preview(&value, max_bytes)
    }

    /// Replace one existing UTF-8 file in a Host project.
    pub async fn write_project_file(
        &self,
        project_id: &str,
        path: &str,
        content: &str,
    ) -> ClientResult<()> {
        self.rpc(
            "project/write",
            json!({ "request": { "projectId": project_id, "path": path, "content": content } }),
        )
        .await?;
        Ok(())
    }

    /// Return the project's UTF-8 porcelain-v1, NUL-delimited Git status.
    pub async fn git_status(&self, project_id: &str) -> ClientResult<String> {
        self.git_status_response(project_id)
            .await
            .map(|response| response.status)
    }

    /// Return the project's UTF-8 porcelain-v1, NUL-delimited Git status along with
    /// the optional repository prefix when the project root is a subdirectory.
    pub async fn git_status_response(&self, project_id: &str) -> ClientResult<GitStatusResponse> {
        let value = self
            .rpc(
                "git/status",
                json!({ "request": { "projectId": project_id } }),
            )
            .await?;
        parse_git_status_response(&value)
    }

    /// Return the project's UTF-8 Git diff patch.
    pub async fn git_diff(&self, project_id: &str) -> ClientResult<String> {
        let value = self
            .rpc(
                "git/diff",
                json!({ "request": { "projectId": project_id } }),
            )
            .await?;
        required_text(&value, "patch", "git/diff response omitted patch")
    }

    /// Return one file's UTF-8 Git diff patch and metadata via `git/diff`.
    ///
    /// When `allow_truncated` is true, oversized diffs return a bounded UTF-8 prefix
    /// (`truncated: true`) rather than failing with `git/budget-exceeded`.
    pub async fn git_diff_file(
        &self,
        project_id: &str,
        path: &str,
        allow_truncated: bool,
    ) -> ClientResult<GitDiffFileResponse> {
        let value = self
            .rpc(
                "git/diff",
                json!({
                    "request": {
                        "projectId": project_id,
                        "path": path,
                        "allowTruncated": allow_truncated,
                    }
                }),
            )
            .await?;
        parse_git_diff_file_response(&value)
    }

    /// Read the Host's routable model and reasoning-effort catalog.
    pub async fn model_catalog(&self) -> ClientResult<ModelCatalog> {
        parse_model_catalog_with_sensitive(
            &self.rpc("session/modelCatalog", json!({})).await?,
            &self.sensitive,
        )
    }

    /// Read the Host's process-level permission preset catalog (`permissionPresets/catalog`).
    pub async fn permission_presets_catalog(&self) -> ClientResult<PermissionCatalog> {
        parse_permission_catalog(&self.rpc("permissionPresets/catalog", json!({})).await?)
    }

    /// Effective timeout for long-running slash commands (`commands/execute`).
    #[must_use]
    pub fn command_timeout(&self) -> Duration {
        self.config.request_timeout.max(DEFAULT_COMMAND_TIMEOUT)
    }

    /// List the effective slash-command descriptors for `session_id` via `commands/list`.
    pub async fn list_commands(&self, session_id: &str) -> ClientResult<Vec<CommandDescriptor>> {
        let value = self
            .rpc("commands/list", json!({ "agentId": session_id }))
            .await?;
        parse_command_list(&value)
    }

    /// Execute one slash-command line against `session_id` via `commands/execute`
    /// with no attachments and the long-running command timeout.
    pub async fn execute_command(
        &self,
        session_id: &str,
        line: &str,
    ) -> ClientResult<CommandExecuteResponse> {
        self.execute_command_with_attachments(session_id, line, &[])
            .await
    }

    /// Execute one slash-command line with optional submitted attachments via
    /// `commands/execute` using the long-running command timeout (`>= 300s`).
    ///
    /// Dropping the returned future aborts the underlying HTTP request, closing
    /// the connection so the Host triggers the handler's `AbortSignal`.
    pub async fn execute_command_with_attachments(
        &self,
        session_id: &str,
        line: &str,
        submitted_attachments: &[CommandSubmitAttachment],
    ) -> ClientResult<CommandExecuteResponse> {
        self.execute_command_with_timeout(
            session_id,
            line,
            submitted_attachments,
            self.command_timeout(),
        )
        .await
    }

    /// Execute one slash-command line with optional submitted attachments and an
    /// explicit deadline via `commands/execute`.
    ///
    /// Dropping the returned future aborts the underlying HTTP request, closing
    /// the connection so the Host triggers the handler's `AbortSignal`.
    pub async fn execute_command_with_timeout(
        &self,
        session_id: &str,
        line: &str,
        submitted_attachments: &[CommandSubmitAttachment],
        deadline: Duration,
    ) -> ClientResult<CommandExecuteResponse> {
        let value = self
            .rpc_with_timeout(
                "commands/execute",
                execute_command_args(session_id, line, submitted_attachments),
                deadline,
            )
            .await?;
        parse_command_execute_response(&value, &self.sensitive)
    }

    /// Switch the Session's active permission preset via `/permission <preset>`.
    ///
    /// Validates `preset` before dispatch and turns both unmatched commands and
    /// handler-level error outcomes into explicit [`ClientError`] failures.
    pub async fn set_permission_preset(&self, session_id: &str, preset: &str) -> ClientResult<()> {
        let line = permission_preset_command_line(preset)?;
        match self
            .execute_command_with_timeout(session_id, &line, &[], self.config.request_timeout)
            .await?
        {
            CommandExecuteResponse::Matched {
                result: CommandExecuteOutcome::Success { .. },
                ..
            } => Ok(()),
            CommandExecuteResponse::Matched {
                result: CommandExecuteOutcome::Error { text },
                ..
            } => Err(ClientError::Remote {
                code: "permission/rejected".to_owned(),
                message: text,
                details: json!({ "preset": preset }),
            }),
            CommandExecuteResponse::NotMatched => Err(ClientError::Remote {
                code: "permission/command-unavailable".to_owned(),
                message: "the Host offers no /permission command".to_owned(),
                details: json!({ "command": "permission" }),
            }),
        }
    }

    /// Describe one batch of Host credential references (masked metadata only).
    ///
    /// Deduplicates while preserving first-seen order and splits requests into
    /// chunks of at most 64 refs to stay within the Host RPC limit.
    pub async fn describe_credentials(
        &self,
        refs: &[&str],
    ) -> ClientResult<HashMap<String, CredentialInfo>> {
        if refs.is_empty() {
            return Ok(HashMap::new());
        }
        let mut seen = HashSet::with_capacity(refs.len());
        let unique: Vec<&str> = refs
            .iter()
            .copied()
            .filter(|reference| seen.insert(*reference))
            .collect();
        let mut described = HashMap::with_capacity(unique.len());
        for chunk in unique.chunks(MAX_DESCRIBE_CREDENTIAL_REFS) {
            let value = self
                .rpc("credentials/describe", json!({ "refs": chunk }))
                .await?;
            described.extend(parse_credentials_describe(&value)?);
        }
        Ok(described)
    }

    /// Store one API key under `reference` in the Host's `credentials.yaml`.
    pub async fn set_credential(&self, reference: &str, value: &str) -> ClientResult<()> {
        self.rpc_with_extra_secrets(
            "credentials/set",
            json!({ "ref": reference, "value": value }),
            self.config.request_timeout,
            &[value],
        )
        .await?;
        Ok(())
    }

    /// Remove one stored API key reference from the Host's `credentials.yaml`.
    pub async fn unset_credential(&self, reference: &str) -> ClientResult<()> {
        self.rpc("credentials/unset", json!({ "ref": reference }))
            .await?;
        Ok(())
    }

    /// Describe every configurable settings namespace with secrets redacted.
    pub async fn describe_settings(&self) -> ClientResult<SettingsDescription> {
        let value = self.rpc("settings/describe", json!({})).await?;
        parse_settings_description(&value)
    }

    /// Merge `patch` into one settings namespace and hot-reload the Host entry.
    pub async fn update_settings(
        &self,
        ns: &str,
        patch: Value,
        expected_revision: Option<u64>,
    ) -> ClientResult<SettingsNamespaceView> {
        let mut args = json!({ "ns": ns, "patch": patch });
        if let Some(revision) = expected_revision {
            args["expectedRevision"] = json!(revision);
        }
        let value = self.rpc("settings/update", args).await?;
        parse_settings_namespace(&value)
    }

    /// Apply path-addressed edits to one settings namespace and hot-reload it.
    pub async fn mutate_settings(
        &self,
        ns: &str,
        ops: &[SettingsPathOp],
        expected_revision: Option<u64>,
    ) -> ClientResult<SettingsNamespaceView> {
        let args = encode_settings_mutate_args(ns, ops, expected_revision);
        let value = self.rpc("settings/mutate", args).await?;
        parse_settings_namespace(&value)
    }

    /// List every declared configurable LLM provider, registered or dormant.
    pub async fn list_configurable_providers(&self) -> ClientResult<Vec<ConfigurableProvider>> {
        let value = self.rpc("llm/listConfigurableProviders", json!({})).await?;
        parse_configurable_providers(&value)
    }

    /// Interrogate a draft provider endpoint for advertised models.
    pub async fn discover_models(
        &self,
        settings_ns: &str,
        request: &ModelDiscoveryRequest,
    ) -> ClientResult<Vec<DiscoveredModel>> {
        let mut payload = serde_json::Map::new();
        if let Some(provider) = &request.provider {
            payload.insert("provider".to_owned(), json!(provider));
        }
        if let Some(base_url) = &request.base_url {
            payload.insert("baseURL".to_owned(), json!(base_url));
        }
        if let Some(api) = &request.api {
            payload.insert("api".to_owned(), json!(api));
        }
        if let Some(api_key) = &request.api_key {
            payload.insert("apiKey".to_owned(), json!(api_key));
        }
        let extra = request
            .api_key
            .as_deref()
            .map_or_default(|secret| vec![secret]);
        let value = self
            .rpc_with_extra_secrets(
                "llm/discoverModels",
                json!({ "settingsNs": settings_ns, "request": Value::Object(payload) }),
                self.config.request_timeout,
                &extra,
            )
            .await?;
        parse_discovered_models(&value)
    }

    /// Select a Session-level model and optional reasoning effort (`session/selectModel`).
    /// Returns the Host-normalized selection recorded for the Session.
    pub async fn select_model(
        &self,
        session_id: &str,
        selection: &ModelSelection,
    ) -> ClientResult<ModelSelection> {
        let value = self
            .rpc(
                "session/selectModel",
                select_model_args(session_id, selection),
            )
            .await?;
        let selected = value.get("selected").ok_or(ClientError::Protocol(
            "session/selectModel response omitted selected",
        ))?;
        parse_model_selection(selected)
    }

    /// Queue a text prompt (`mode: "queue"`). The caller owns `request_id`; retries can
    /// reuse it unchanged. Every invocation still receives a fresh outer RPC correlation id.
    ///
    /// Success means only that the Host admitted the prompt to the Agent inbox, not that
    /// model execution, tools, or persistence completed.
    pub async fn prompt(&self, session_id: &str, request_id: &str, text: &str) -> ClientResult<()> {
        self.prompt_with_mode(session_id, request_id, text, PromptMode::Queue)
            .await
    }

    /// Submit a text prompt with explicit delivery mode (`queue` or `steer`) via `session/prompt`.
    /// The caller owns `request_id`; retries of an unconfirmed submission can reuse it unchanged.
    pub async fn prompt_with_mode(
        &self,
        session_id: &str,
        request_id: &str,
        text: &str,
        mode: PromptMode,
    ) -> ClientResult<()> {
        self.prompt_parts(
            session_id,
            request_id,
            &[PromptPart::Text(text.to_owned())],
            mode,
        )
        .await
    }

    /// Submit a multi-part prompt (text, staged file receipts, or inline images) via `session/prompt`.
    /// The caller owns `request_id`; retries of an unconfirmed submission can reuse it unchanged.
    pub async fn prompt_parts(
        &self,
        session_id: &str,
        request_id: &str,
        parts: &[PromptPart],
        mode: PromptMode,
    ) -> ClientResult<()> {
        validate_prompt_parts(parts)?;
        let value = self
            .rpc(
                "session/prompt",
                prompt_parts_args(session_id, request_id, parts, mode),
            )
            .await?;
        expect_accepted(&value, "session/prompt response was not accepted")
    }

    /// Upload a raw binary payload to `POST /api/session/uploadFileBinary` for `session_id`.
    ///
    /// Supplying `media_type` stages the body as a normalized prompt image; omitting it stores
    /// the bytes verbatim as a staged file receipt.
    pub async fn upload_file_binary(
        &self,
        session_id: &str,
        name: Option<&str>,
        media_type: Option<&str>,
        body: reqwest::Body,
    ) -> ClientResult<UploadedAttachment> {
        self.upload_file_binary_with_timeout(
            session_id,
            name,
            media_type,
            body,
            self.config.request_timeout,
        )
        .await
    }

    /// Upload a raw binary payload to `POST /api/session/uploadFileBinary` with an explicit deadline.
    pub async fn upload_file_binary_with_timeout(
        &self,
        session_id: &str,
        name: Option<&str>,
        media_type: Option<&str>,
        body: reqwest::Body,
        deadline: Duration,
    ) -> ClientResult<UploadedAttachment> {
        let name = name.filter(|value| !value.is_empty());
        let media_type = media_type.filter(|value| !value.is_empty());
        let url = build_upload_file_binary_url(&self.base_url, session_id, name, media_type)?;
        let expect_image = media_type.is_some();
        let request = self
            .http
            .post(url)
            .header(COOKIE, self.cookie.0.clone())
            .header(CONTENT_TYPE, "application/octet-stream")
            .body(body);
        timeout(deadline, async {
            let response = request.send().await.map_err(|_| ClientError::Transport {
                operation: "file upload request",
            })?;
            if response.status() != StatusCode::OK {
                return Err(ClientError::HttpStatus {
                    status: response.status(),
                });
            }
            let body =
                read_http_body(response, "file upload response", MAX_RPC_RESPONSE_BYTES).await?;
            parse_upload_response(&body, expect_image, &self.sensitive)
        })
        .await
        .map_err(|_| ClientError::Timeout {
            operation: "file upload request",
            timeout: deadline,
        })?
    }

    /// Upload an in-memory byte buffer to `POST /api/session/uploadFileBinary`.
    pub async fn upload_file_bytes(
        &self,
        session_id: &str,
        name: Option<&str>,
        media_type: Option<&str>,
        bytes: Vec<u8>,
    ) -> ClientResult<UploadedAttachment> {
        self.upload_file_binary(session_id, name, media_type, reqwest::Body::from(bytes))
            .await
    }

    /// Stream a local file from `path` to `POST /api/session/uploadFileBinary` without buffering
    /// the entire file in memory. When `name` is `None`, the filename leaf of `path` is used if
    /// it is valid UTF-8.
    pub async fn upload_file_path(
        &self,
        session_id: &str,
        path: &Path,
        name: Option<&str>,
        media_type: Option<&str>,
    ) -> ClientResult<UploadedAttachment> {
        let deadline = self.config.request_timeout;
        let owned_path = path.to_path_buf();
        let file = timeout(
            deadline,
            tokio::task::spawn_blocking(move || open_regular_upload_file(&owned_path)),
        )
        .await
        .map_err(|_| ClientError::Timeout {
            operation: "file upload open",
            timeout: deadline,
        })?
        .map_err(|_| ClientError::LocalIo {
            operation: "file upload open",
            kind: std::io::ErrorKind::Other,
            message: "blocking file open task terminated".to_owned(),
        })??;
        let leaf_name = name
            .filter(|value| !value.is_empty())
            .or_else(|| path.file_name().and_then(OsStr::to_str));
        let body = stream_file_body(file);
        self.upload_file_binary_with_timeout(session_id, leaf_name, media_type, body, deadline)
            .await
    }

    /// Read back a stored image attachment via `session/attachment` and decode its base64 bytes.
    ///
    /// Uses a dedicated response body limit larger than the standard unary RPC cap so normalized
    /// images up to 4 MiB round-trip cleanly after base64 expansion.
    pub async fn session_attachment(
        &self,
        session_id: &str,
        attachment: &ImageAttachmentRef,
    ) -> ClientResult<ImageAttachmentData> {
        let value = self
            .rpc_with_options(
                "session/attachment",
                session_attachment_args(session_id, attachment),
                self.config.request_timeout,
                &[],
                MAX_ATTACHMENT_RPC_RESPONSE_BYTES,
            )
            .await?;
        parse_session_attachment_value(&value, &attachment.attachment_id)
    }

    /// Query workspace file and directory candidates for `@` completion via `fileReferences/list`.
    pub async fn list_file_references(
        &self,
        session_id: &str,
        query: &str,
    ) -> ClientResult<Vec<FileReferenceCandidate>> {
        let value = self
            .rpc(
                "fileReferences/list",
                json!({ "agentId": session_id, "query": query }),
            )
            .await?;
        parse_file_reference_candidates(&value)
    }

    /// Mutate one still-pending Host queue item (`edit`, `remove`, or `steer`) via
    /// `session/updateQueue`.
    pub async fn update_queue(
        &self,
        session_id: &str,
        item_id: &str,
        action: QueueUpdateAction,
    ) -> ClientResult<()> {
        let value = self
            .rpc(
                "session/updateQueue",
                update_queue_args(session_id, item_id, &action),
            )
            .await?;
        expect_accepted(&value, "session/updateQueue response was not accepted")
    }

    /// Open `session/observeState` for live Session execution and Host queue snapshots.
    /// The opening frame is verified to be a valid [`SessionStateSnapshot`].
    pub async fn observe_state(&self, session_id: &str) -> ClientResult<SessionObserveStateStream> {
        let stream = self
            .open_stream(
                "session/observeState",
                json!({ "request": { "sessionId": session_id } }),
            )
            .await?;
        let Some(opening) = stream.opening.as_ref() else {
            return Err(ClientError::Protocol(
                "session/observeState did not open with a state snapshot",
            ));
        };
        parse_session_state_snapshot(opening)?;
        Ok(SessionObserveStateStream { stream })
    }

    /// Read the current projection snapshot for `session_id` (`session/projections`).
    ///
    /// Returns `Ok(None)` when the Host responds with `null` (Session not found).
    pub async fn session_projections(
        &self,
        session_id: &str,
    ) -> ClientResult<Option<SessionProjections>> {
        let value = self
            .rpc(
                "session/projections",
                json!({ "request": { "sessionId": session_id } }),
            )
            .await?;
        parse_session_projections(&value)
    }

    /// Open `session/observeProjections` and consume its opening `{ "type": "ready" }` frame.
    ///
    /// Returning `Ok` proves the Host has registered its projection listener, so a
    /// subsequent [`Self::session_projections`] call cannot miss updates emitted
    /// after that snapshot cut.
    pub async fn observe_projections(
        &self,
        session_id: &str,
    ) -> ClientResult<SessionObserveProjectionsStream> {
        let mut stream = self
            .open_stream(
                "session/observeProjections",
                json!({ "request": { "sessionId": session_id } }),
            )
            .await?;
        let ready = stream.opening.take().ok_or(ClientError::Protocol(
            "session/observeProjections did not open with a ready frame",
        ))?;
        parse_observe_projections_ready(&ready)?;
        Ok(SessionObserveProjectionsStream { stream })
    }

    /// Rename a Session and wait for the Host to commit the title event.
    pub async fn rename_session(&self, session_id: &str, title: &str) -> ClientResult<()> {
        self.rpc(
            "session/rename",
            json!({ "request": { "sessionId": session_id, "title": title } }),
        )
        .await?;
        Ok(())
    }

    /// Request cancellation of the active turn.
    ///
    /// Success means cancellation was accepted by the live Agent, not that the turn has
    /// already stopped or that its final durable state has been written.
    pub async fn cancel(&self, session_id: &str) -> ClientResult<()> {
        let value = self
            .rpc(
                "session/cancel",
                json!({ "request": { "sessionId": session_id } }),
            )
            .await?;
        expect_accepted(&value, "session/cancel response was not accepted")
    }

    /// Read the current passive Session state as raw JSON.
    pub async fn state(&self, session_id: &str) -> ClientResult<Value> {
        self.rpc(
            "session/state",
            json!({ "request": { "sessionId": session_id } }),
        )
        .await
    }

    /// Read an older durable Session page ending at inclusive `through_seq`.
    /// `before_seq` excludes records at or above that sequence from the page.
    pub async fn session_page(
        &self,
        session_id: &str,
        through_seq: i64,
        before_seq: Option<i64>,
    ) -> ClientResult<Value> {
        let mut request = json!({
            "address": { "kind": "session", "sessionId": session_id },
            "throughSeq": through_seq,
        });
        if let Some(before_seq) = before_seq {
            request
                .as_object_mut()
                .ok_or(ClientError::Protocol(
                    "failed to build Session page request",
                ))?
                .insert("beforeSeq".to_owned(), json!(before_seq));
        }
        self.rpc("session/events", json!({ "request": request }))
            .await
    }

    /// Wait for idle, required input, or the server-side deadline and return raw JSON.
    pub async fn wait(&self, session_id: &str, wait_timeout: Duration) -> ClientResult<Value> {
        let timeout_ms = u64::try_from(wait_timeout.as_millis()).unwrap_or(u64::MAX);
        self.rpc_with_timeout(
            "session/wait",
            json!({ "request": { "sessionId": session_id, "timeoutMs": timeout_ms } }),
            self.config.request_timeout.saturating_add(wait_timeout),
        )
        .await
    }

    /// Open `session/follow` with activation and assistant streaming enabled.
    /// The first item is guaranteed to be a `snapshot`; later items retain `event` and
    /// `assistant-stream` JSON unchanged.
    pub async fn follow(&self, session_id: &str) -> ClientResult<DshStream> {
        self.follow_with_options(session_id, None).await
    }

    /// Open a follow whose snapshot budgets at most `max_messages` messages.
    /// Non-message records ride along with that window and are not separately capped.
    pub async fn follow_with_limit(
        &self,
        session_id: &str,
        max_messages: u64,
    ) -> ClientResult<DshStream> {
        if max_messages == 0 {
            return Err(ClientError::Protocol(
                "Session follow message limit must be positive",
            ));
        }
        self.follow_with_options(session_id, Some(max_messages))
            .await
    }

    async fn follow_with_options(
        &self,
        session_id: &str,
        max_messages: Option<u64>,
    ) -> ClientResult<DshStream> {
        let mut request = json!({
            "address": { "kind": "session", "sessionId": session_id },
            "activate": true,
            "assistantStream": true,
        });
        if let Some(max_messages) = max_messages {
            request
                .as_object_mut()
                .ok_or(ClientError::Protocol(
                    "failed to build Session follow request",
                ))?
                .insert("maxMessages".to_owned(), json!(max_messages));
        }
        let stream = self
            .open_stream("session/follow", json!({ "request": request }))
            .await?;
        if stream
            .opening
            .as_ref()
            .and_then(|value| value.get("type"))
            .and_then(Value::as_str)
            != Some("snapshot")
        {
            return Err(ClientError::Protocol(
                "session/follow did not open with a snapshot",
            ));
        }
        Ok(stream)
    }

    /// Open the per-session `job/list` stream mirroring visible background jobs.
    pub async fn open_job_list(&self, session_id: &str) -> ClientResult<JobListStream> {
        let stream = self
            .open_stream("job/list", job_list_args(session_id))
            .await?;
        let Some(opening) = stream.opening.as_ref() else {
            return Err(ClientError::Protocol(
                "job/list did not open with a rows frame",
            ));
        };
        parse_job_list_frame(opening)?;
        Ok(JobListStream { stream })
    }

    /// Open an on-demand `job/follow` output observation stream for one job.
    pub async fn open_job_follow(
        &self,
        session_id: Option<&str>,
        job_id: &str,
        from: Option<u64>,
    ) -> ClientResult<JobFollowStream> {
        let stream = self
            .open_stream("job/follow", job_follow_args(session_id, job_id, from))
            .await?;
        let Some(opening) = stream.opening.as_ref() else {
            return Err(ClientError::Protocol(
                "job/follow did not open with an opened frame",
            ));
        };
        if !matches!(
            parse_job_follow_frame(opening)?,
            JobFollowFrame::Opened { .. }
        ) {
            return Err(ClientError::Protocol(
                "job/follow did not open with an opened frame",
            ));
        }
        Ok(JobFollowStream { stream })
    }

    /// Request human cancellation of a background job visible to `session_id`.
    /// Maps Remote `job/not-found` cleanly into [`JobKillOutcome::NotFound`].
    pub async fn kill_job(&self, session_id: &str, job_id: &str) -> ClientResult<JobKillOutcome> {
        let response = self
            .rpc("job/kill", job_kill_args(session_id, job_id))
            .await;
        map_job_kill_result(response)
    }

    /// Effective timeout for `work/deliver`, which may execute a verification
    /// command on the Host.
    #[must_use]
    pub fn work_deliver_timeout(&self) -> Duration {
        self.config
            .request_timeout
            .max(DEFAULT_WORK_DELIVER_TIMEOUT)
    }

    /// Invoke a unary `work/*` Host RPC with `{ "request": request }` args.
    ///
    /// `method` must be a valid `work/<name>` endpoint. `Value::Null` requests
    /// are normalized to `{}`; non-object requests are rejected before sending.
    /// Uses [`Self::work_deliver_timeout`] for `work/deliver` and
    /// `config.request_timeout` for all other endpoints.
    pub async fn work_rpc(&self, method: &str, request: Value) -> ClientResult<Value> {
        let deadline = if method == "work/deliver" {
            self.work_deliver_timeout()
        } else {
            self.config.request_timeout
        };
        self.work_rpc_with_timeout(method, request, deadline).await
    }

    /// Invoke a unary `work/*` Host RPC with an explicit deadline.
    pub async fn work_rpc_with_timeout(
        &self,
        method: &str,
        request: Value,
        deadline: Duration,
    ) -> ClientResult<Value> {
        validate_work_rpc_method(method)?;
        let args = normalize_work_rpc_args(request)?;
        self.rpc_with_options(method, args, deadline, &[], work_rpc_response_limit(method))
            .await
    }

    /// Resolve, list, or fetch a work space via `work/space`.
    pub async fn work_space(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/space", request).await
    }

    /// Read the work status overview for a space via `work/status`.
    pub async fn work_status(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/status", request).await
    }

    /// List work items in a space via `work/list`.
    pub async fn work_list(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/list", request).await
    }

    /// Inspect full detail for one work item via `work/show`.
    pub async fn work_show(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/show", request).await
    }

    /// Create a work item via `work/add`.
    pub async fn work_add(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/add", request).await
    }

    /// Edit a work item via `work/edit` (owner-only).
    pub async fn work_edit(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/edit", request).await
    }

    /// Approve a proposed work item via `work/approve` (owner-only).
    pub async fn work_approve(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/approve", request).await
    }

    /// Defer a work item via `work/defer` (owner-only).
    pub async fn work_defer(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/defer", request).await
    }

    /// Drop a work item via `work/drop` (owner-only).
    pub async fn work_drop(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/drop", request).await
    }

    /// Record an owner triage decision on a work item via `work/decide` (owner-only).
    pub async fn work_decide(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/decide", request).await
    }

    /// Delete a work item via `work/delete` (owner-only).
    pub async fn work_delete(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/delete", request).await
    }

    /// Reopen a work item via `work/reopen` (owner-only).
    pub async fn work_reopen(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/reopen", request).await
    }

    /// Review a delivery on a work item via `work/review` (owner-only).
    pub async fn work_review(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/review", request).await
    }

    /// Claim and start a work item via `work/start`.
    pub async fn work_start(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/start", request).await
    }

    /// Renew an active work item lease via `work/heartbeat`.
    pub async fn work_heartbeat(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/heartbeat", request).await
    }

    /// Release an active work item lease via `work/release`.
    pub async fn work_release(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/release", request).await
    }

    /// Record a handoff note on a work item via `work/handoff`.
    pub async fn work_handoff(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/handoff", request).await
    }

    /// Attach or update a work plan on a work item via `work/plan`.
    pub async fn work_plan(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/plan", request).await
    }

    /// Deliver a work item (including Host verification) via `work/deliver`
    /// using [`Self::work_deliver_timeout`].
    pub async fn work_deliver(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/deliver", request).await
    }

    /// Deliver a work item via `work/deliver` with an explicit deadline.
    pub async fn work_deliver_with_timeout(
        &self,
        request: Value,
        deadline: Duration,
    ) -> ClientResult<Value> {
        self.work_rpc_with_timeout("work/deliver", request, deadline)
            .await
    }

    /// Split a goal into child tasks via `work/split`.
    pub async fn work_split(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/split", request).await
    }

    /// Create, suggest, decide, assign, list, or inspect work batches via `work/batch`.
    pub async fn work_batch(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/batch", request).await
    }

    /// Search work items via `work/search`.
    pub async fn work_search(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/search", request).await
    }

    /// Export a work space via `work/export`.
    pub async fn work_export(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/export", request).await
    }

    /// Store, read, or list work artifacts via `work/artifact`.
    pub async fn work_artifact(&self, request: Value) -> ClientResult<Value> {
        self.work_rpc("work/artifact", request).await
    }

    /// Open the `work/follow` stream for real-time work ledger mutations.
    ///
    /// Unlike baseline-first streams, `work/follow` emits no synthetic opening
    /// frame when no persisted events follow `request.after_seq`, so this returns
    /// as soon as the `open` frame is queued on the mux.
    pub async fn follow_work(&self, request: WorkFollowRequest) -> ClientResult<WorkFollowStream> {
        let stream = self
            .open_stream_without_opening_item("work/follow", work_follow_args(&request))
            .await?;
        Ok(WorkFollowStream { stream })
    }

    /// Query a point-in-time snapshot of live Host work via `metis/hostActivity`.
    ///
    /// Older Hosts that do not expose this endpoint return an error for which
    /// [`ClientError::is_endpoint_unsupported`] is `true`.
    pub async fn host_activity(&self) -> ClientResult<HostActivitySnapshot> {
        let value = self.rpc("metis/hostActivity", json!({})).await?;
        parse_host_activity_snapshot(&value)
    }

    /// Ask the running Host to persist a restart handoff snapshot via
    /// `metis/prepareRestart` before a planned service restart or upgrade.
    ///
    /// Older Hosts that do not expose this endpoint return an error for which
    /// [`ClientError::is_endpoint_unsupported`] is `true`.
    pub async fn prepare_restart(
        &self,
        request: &PrepareRestartRequest,
    ) -> ClientResult<PrepareRestartResult> {
        let value = self
            .rpc("metis/prepareRestart", prepare_restart_args(request))
            .await?;
        parse_prepare_restart_result(&value)
    }

    /// Open a Remote stream with `payload.args` and wait for its first item.
    async fn open_stream(&self, endpoint: &str, args: Value) -> ClientResult<DshStream> {
        if endpoint.is_empty() {
            return Err(ClientError::Protocol("stream endpoint is empty"));
        }
        open_mux_stream(
            &self.commands,
            &self.shared,
            &self.next_id,
            self.config,
            endpoint,
            args,
        )
        .await
    }

    /// Open a Remote stream with `payload.args` without waiting for an opening item.
    async fn open_stream_without_opening_item(
        &self,
        endpoint: &str,
        args: Value,
    ) -> ClientResult<DshStream> {
        if endpoint.is_empty() {
            return Err(ClientError::Protocol("stream endpoint is empty"));
        }
        open_mux_stream_without_opening_item(
            &self.commands,
            &self.shared,
            &self.next_id,
            self.config,
            endpoint,
            args,
        )
        .await
    }

    /// Read and parse one forwarded Host event.
    pub async fn next_event(&mut self) -> ClientResult<HostEvent> {
        let events = self.events.as_mut().ok_or_else(|| {
            if self.task.is_none() {
                ClientError::ConnectionClosed
            } else {
                ClientError::Protocol("the $events stream was split from this client")
            }
        })?;
        let value = events.next().await?.ok_or(ClientError::ConnectionClosed)?;
        parse_host_event(&value, &self.client_id)
    }

    /// Split the `$events` stream out so event reads and RPC calls can make
    /// progress concurrently on independent tasks. The stream keeps the opaque
    /// generation id; afterwards `next_event` fails instead of reading twice.
    pub fn take_events(&mut self) -> Option<HostEvents> {
        let stream = self.events.take()?;
        Some(HostEvents {
            stream,
            client_id: self.client_id.clone(),
        })
    }

    /// Answer one approval through the `$events/result` unary endpoint.
    pub async fn answer(
        &self,
        approval: &ApprovalRequest,
        outcome: ApprovalOutcome,
    ) -> ClientResult<()> {
        if approval.client_id != self.client_id {
            return Err(ClientError::Protocol(
                "approval belongs to a different event generation",
            ));
        }
        self.rpc("$events/result", approval_args(approval, outcome))
            .await?;
        Ok(())
    }

    /// Answer, reject, or delegate one user-question waterfall through `$events/result`.
    pub async fn answer_user_question(
        &self,
        request: &UserQuestionRequest,
        outcome: &UserQuestionOutcome,
    ) -> ClientResult<()> {
        if request.client_id != self.client_id {
            return Err(ClientError::Protocol(
                "user question belongs to a different event generation",
            ));
        }
        self.rpc(
            "$events/result",
            user_question_result_args(request, outcome),
        )
        .await?;
        Ok(())
    }

    /// Close the physical socket and wait for its task and logical streams to finish.
    pub async fn close(mut self) -> ClientResult<()> {
        if let Some(events) = &mut self.events {
            events.cancel();
        }
        let Some(mut task) = self.task.take() else {
            return Ok(());
        };
        if timeout(
            self.config.request_timeout,
            self.commands.send(MuxCommand::Close),
        )
        .await
        .is_err()
        {
            task.abort();
            return Err(ClientError::Timeout {
                operation: "WebSocket shutdown",
                timeout: self.config.request_timeout,
            });
        }
        match timeout(self.config.request_timeout, &mut task).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => Err(ClientError::Transport {
                operation: "WebSocket shutdown",
            }),
            Err(_) => {
                task.abort();
                Err(ClientError::Timeout {
                    operation: "WebSocket shutdown",
                    timeout: self.config.request_timeout,
                })
            }
        }
    }

    async fn rpc(&self, method: &str, args: Value) -> ClientResult<Value> {
        self.rpc_with_timeout(method, args, self.config.request_timeout)
            .await
    }

    async fn rpc_with_timeout(
        &self,
        method: &str,
        args: Value,
        deadline: Duration,
    ) -> ClientResult<Value> {
        self.rpc_with_extra_secrets(method, args, deadline, &[])
            .await
    }

    async fn rpc_with_extra_secrets(
        &self,
        method: &str,
        args: Value,
        deadline: Duration,
        extra_secrets: &[&str],
    ) -> ClientResult<Value> {
        self.rpc_with_options(
            method,
            args,
            deadline,
            extra_secrets,
            MAX_RPC_RESPONSE_BYTES,
        )
        .await
    }

    async fn rpc_with_options(
        &self,
        method: &str,
        args: Value,
        deadline: Duration,
        extra_secrets: &[&str],
        response_limit: usize,
    ) -> ClientResult<Value> {
        let rpc_id = next_wire_id(&self.next_id, "rpc");
        let url = self
            .base_url
            .join(&format!("/api/{method}"))
            .map_err(|_| ClientError::Protocol("invalid RPC method"))?;
        let body = serde_json::to_vec(&rpc_envelope(&rpc_id, method, &args)).map_err(|_| {
            ClientError::Transport {
                operation: "RPC request serialization",
            }
        })?;
        let request = self
            .http
            .post(url)
            .header(COOKIE, self.cookie.0.clone())
            .header(CONTENT_TYPE, "application/json")
            .body(body);
        let sensitive = self.sensitive.with_extra(extra_secrets);
        timeout(deadline, async {
            let response = request.send().await.map_err(|_| ClientError::Transport {
                operation: "RPC request",
            })?;
            if response.status() != StatusCode::OK {
                return Err(ClientError::HttpStatus {
                    status: response.status(),
                });
            }
            let body = read_http_body(response, "RPC response", response_limit).await?;
            parse_rpc_response(&body, &rpc_id, &sensitive)
        })
        .await
        .map_err(|_| ClientError::Timeout {
            operation: "RPC request",
            timeout: deadline,
        })?
    }
}

#[cfg(test)]
async fn read_rpc_body(response: reqwest::Response) -> ClientResult<Vec<u8>> {
    read_http_body(response, "RPC response", MAX_RPC_RESPONSE_BYTES).await
}

async fn read_http_body(
    response: reqwest::Response,
    operation: &'static str,
    limit: usize,
) -> ClientResult<Vec<u8>> {
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(ClientError::ResponseTooLarge { operation, limit });
    }
    let mut body = Vec::new();
    let mut chunks = response.bytes_stream();
    while let Some(chunk) = chunks.next().await {
        let chunk = chunk.map_err(|_| ClientError::Transport { operation })?;
        if chunk.len() > limit.saturating_sub(body.len()) {
            return Err(ClientError::ResponseTooLarge { operation, limit });
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

fn open_regular_upload_file(path: &Path) -> ClientResult<std::fs::File> {
    let meta = std::fs::metadata(path).map_err(|error| ClientError::LocalIo {
        operation: "file upload open",
        kind: error.kind(),
        message: error.to_string(),
    })?;
    if !meta.is_file() {
        return Err(ClientError::LocalIo {
            operation: "file upload open",
            kind: std::io::ErrorKind::InvalidInput,
            message: "path is not a regular file".to_owned(),
        });
    }
    let file = std::fs::File::open(path).map_err(|error| ClientError::LocalIo {
        operation: "file upload open",
        kind: error.kind(),
        message: error.to_string(),
    })?;
    let opened_meta = file.metadata().map_err(|error| ClientError::LocalIo {
        operation: "file upload open",
        kind: error.kind(),
        message: error.to_string(),
    })?;
    if !opened_meta.is_file() {
        return Err(ClientError::LocalIo {
            operation: "file upload open",
            kind: std::io::ErrorKind::InvalidInput,
            message: "path is not a regular file".to_owned(),
        });
    }
    Ok(file)
}

fn stream_file_body(mut file: std::fs::File) -> reqwest::Body {
    let (tx, rx) = mpsc::channel::<std::io::Result<Vec<u8>>>(4);
    tokio::task::spawn_blocking(move || {
        let mut buffer = vec![0_u8; FILE_UPLOAD_CHUNK_BYTES];
        loop {
            match file.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => {
                    if tx.blocking_send(Ok(buffer[..read].to_vec())).is_err() {
                        break;
                    }
                }
                Err(error) => {
                    let _ = tx.blocking_send(Err(error));
                    break;
                }
            }
        }
    });
    reqwest::Body::wrap_stream(stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    }))
}

impl Drop for DshClient {
    fn drop(&mut self) {
        self.shared.terminate(ClientError::ConnectionClosed);
        let _ = self.commands.try_send(MuxCommand::Close);
        // Drop cannot await a graceful close; aborting still drops the socket and all senders.
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

async fn authenticate(
    auth_url: &str,
    config: DshClientConfig,
) -> ClientResult<(reqwest::Client, Url, Cookie, Arc<Sensitive>)> {
    authenticate_with_options(auth_url, config, true).await
}

async fn authenticate_with_options(
    auth_url: &str,
    config: DshClientConfig,
    answer_interactions: bool,
) -> ClientResult<(reqwest::Client, Url, Cookie, Arc<Sensitive>)> {
    let mut connect_url = Url::parse(auth_url).map_err(|_| ClientError::InvalidAuthUrl)?;
    if connect_url.scheme() != "http"
        || connect_url.path() != "/connect"
        || !connect_url.username().is_empty()
        || connect_url.password().is_some()
        || !connect_url.host_str().is_some_and(|host| {
            host == "127.0.0.1"
                || host == "::1"
                || host == "[::1]"
                || host.eq_ignore_ascii_case("localhost")
        })
    {
        return Err(ClientError::InvalidAuthUrl);
    }
    let token = connect_url
        .query_pairs()
        .find(|(name, _)| name == "token")
        .map(|(_, value)| value.into_owned());
    if answer_interactions {
        connect_url
            .query_pairs_mut()
            .append_pair("interactions", "answer");
    }
    let mut base_url = connect_url.clone();
    base_url.set_query(None);
    base_url.set_fragment(None);
    base_url.set_path("/");
    let http = reqwest::Client::builder()
        .redirect(Policy::none())
        .build()
        .map_err(|_| ClientError::Transport {
            operation: "HTTP client construction",
        })?;
    let response = timeout(config.request_timeout, http.get(connect_url.clone()).send())
        .await
        .map_err(|_| ClientError::Timeout {
            operation: "authentication",
            timeout: config.request_timeout,
        })?
        .map_err(|_| ClientError::Transport {
            operation: "authentication",
        })?;
    if response.status() != StatusCode::FOUND {
        return Err(ClientError::Authentication {
            status: response.status(),
        });
    }
    let raw_cookie = response
        .headers()
        .get(SET_COOKIE)
        .ok_or(ClientError::MissingCookie)?
        .to_str()
        .map_err(|_| ClientError::MissingCookie)?;
    let pair = raw_cookie
        .split(';')
        .next()
        .map(str::trim)
        .filter(|pair| {
            pair.split_once('=')
                .is_some_and(|(name, value)| !name.is_empty() && !value.is_empty())
        })
        .ok_or(ClientError::MissingCookie)?;
    HeaderValue::from_str(pair).map_err(|_| ClientError::MissingCookie)?;
    let cookie = Cookie(pair.to_owned());
    let cookie_value = pair.split_once('=').map_or("", |(_, value)| value);
    let sensitive = Arc::new(Sensitive::new(&[
        auth_url,
        connect_url.as_str(),
        token.as_deref().unwrap_or(""),
        raw_cookie,
        pair,
        cookie_value,
    ]));
    Ok((http, base_url, cookie, sensitive))
}

struct Cookie(String);

impl fmt::Debug for Cookie {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Cookie([redacted])")
    }
}

struct Sensitive {
    values: Vec<String>,
}

impl Sensitive {
    fn new(values: &[&str]) -> Self {
        Self {
            values: values
                .iter()
                .filter(|value| !value.is_empty())
                .map(|value| (*value).to_owned())
                .collect(),
        }
    }

    fn with_extra(&self, extra: &[&str]) -> Self {
        let mut values = self.values.clone();
        values.extend(
            extra
                .iter()
                .filter(|value| !value.is_empty())
                .map(|value| (*value).to_owned()),
        );
        Self { values }
    }

    fn redact(&self, text: &str) -> String {
        let scrubbed = self.values.iter().fold(text.to_owned(), |text, secret| {
            text.replace(secret, "[redacted]")
        });
        crate::runtime::redact_diagnostics(&scrubbed)
    }

    fn redact_value(&self, value: &Value) -> Value {
        match value {
            Value::String(text) => Value::String(self.redact(text)),
            Value::Array(items) => {
                Value::Array(items.iter().map(|item| self.redact_value(item)).collect())
            }
            Value::Object(items) => Value::Object(
                items
                    .iter()
                    .map(|(key, item)| {
                        let redacted_key = self.redact(key);
                        let redacted_item = if is_sensitive_json_key(key) {
                            redact_sensitive_subtree(item)
                        } else {
                            self.redact_value(item)
                        };
                        (redacted_key, redacted_item)
                    })
                    .collect(),
            ),
            _ => value.clone(),
        }
    }
}

fn is_sensitive_json_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "token"
            | "authurl"
            | "auth_url"
            | "auth-url"
            | "api_key"
            | "apikey"
            | "api-key"
            | "x-api-key"
            | "x_api_key"
            | "authorization"
            | "cookie"
            | "set-cookie"
            | "set_cookie"
            | "secret"
            | "password"
    ) || lower.ends_with("_api_key")
        || lower.ends_with("-api-key")
        || lower.ends_with("_token")
        || lower.ends_with("-token")
        || lower.ends_with("_secret")
        || lower.ends_with("-secret")
}

fn redact_sensitive_subtree(value: &Value) -> Value {
    match value {
        Value::Null => Value::Null,
        Value::Array(items) => Value::Array(items.iter().map(redact_sensitive_subtree).collect()),
        Value::Object(items) => Value::Object(
            items
                .iter()
                .map(|(key, item)| (key.clone(), redact_sensitive_subtree(item)))
                .collect(),
        ),
        Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            Value::String("[redacted]".to_owned())
        }
    }
}

fn next_wire_id(next: &AtomicU64, kind: &str) -> String {
    format!("metis-{kind}-{}", next.fetch_add(1, Ordering::Relaxed))
}

fn rpc_envelope(rpc_id: &str, method: &str, args: &Value) -> Value {
    json!({
        "type": "client-request",
        "rpcId": rpc_id,
        "method": method,
        "payload": { "args": args },
    })
}

fn validate_work_rpc_method(method: &str) -> ClientResult<()> {
    let Some(suffix) = method.strip_prefix("work/") else {
        return Err(ClientError::Protocol(
            "work RPC method must start with work/",
        ));
    };
    if suffix.is_empty()
        || !suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err(ClientError::Protocol("invalid work RPC method name"));
    }
    Ok(())
}

fn normalize_work_rpc_args(request: Value) -> ClientResult<Value> {
    let normalized = match request {
        Value::Null => Value::Object(serde_json::Map::new()),
        Value::Object(_) => request,
        _ => {
            return Err(ClientError::Protocol(
                "work RPC request must be a JSON object",
            ));
        }
    };
    Ok(json!({ "request": normalized }))
}

fn work_rpc_response_limit(method: &str) -> usize {
    match method {
        "work/artifact" | "work/export" => MAX_ATTACHMENT_RPC_RESPONSE_BYTES,
        _ => MAX_RPC_RESPONSE_BYTES,
    }
}

fn work_follow_args(request: &WorkFollowRequest) -> Value {
    let mut map = serde_json::Map::new();
    if let Some(space_id) = &request.space_id {
        map.insert("spaceId".to_owned(), json!(space_id));
    }
    if let Some(project_id) = &request.project_id {
        map.insert("projectId".to_owned(), json!(project_id));
    }
    if let Some(cwd) = &request.cwd {
        map.insert("cwd".to_owned(), json!(cwd));
    }
    if let Some(global) = request.global {
        map.insert("global".to_owned(), json!(global));
    }
    if let Some(after_seq) = request.after_seq {
        map.insert("afterSeq".to_owned(), json!(after_seq));
    }
    json!({ "request": Value::Object(map) })
}

fn parse_work_change_event(value: &Value) -> ClientResult<WorkChangeEvent> {
    let object = value
        .as_object()
        .ok_or(ClientError::Protocol("work/follow event must be an object"))?;
    let seq = object
        .get("seq")
        .and_then(Value::as_u64)
        .ok_or(ClientError::Protocol(
            "work/follow event omitted a valid seq",
        ))?;
    let space_id =
        required_string_with_message(value, "spaceId", "work/follow event omitted spaceId")?;
    let event_type = required_string_with_message(value, "type", "work/follow event omitted type")?;
    let item_id = parse_optional_non_empty_string(
        object.get("itemId"),
        "work/follow event itemId must be a string",
    )?;
    let batch_id = parse_optional_non_empty_string(
        object.get("batchId"),
        "work/follow event batchId must be a string",
    )?;
    let at = required_string_with_message(value, "at", "work/follow event omitted at")?;
    Ok(WorkChangeEvent {
        seq,
        space_id,
        event_type,
        item_id,
        batch_id,
        at,
    })
}

fn parse_activity_count(
    object: &serde_json::Map<String, Value>,
    key: &str,
    allow_array: bool,
    message: &'static str,
) -> ClientResult<u64> {
    match object.get(key) {
        Some(value) if value.is_u64() => Ok(value.as_u64().expect("checked u64")),
        Some(Value::Array(items)) if allow_array => {
            u64::try_from(items.len()).map_err(|_| ClientError::Protocol(message))
        }
        _ => Err(ClientError::Protocol(message)),
    }
}

fn parse_host_activity_snapshot(value: &Value) -> ClientResult<HostActivitySnapshot> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "metis/hostActivity response must be an object",
    ))?;
    let running_sessions = parse_activity_count(
        object,
        "runningSessions",
        true,
        "metis/hostActivity response omitted a valid runningSessions count",
    )?;
    let queued_prompt_count = parse_activity_count(
        object,
        "queuedPromptCount",
        false,
        "metis/hostActivity response omitted a valid queuedPromptCount",
    )?;
    let pending_inputs = parse_activity_count(
        object,
        "pendingInputs",
        true,
        "metis/hostActivity response omitted a valid pendingInputs count",
    )?;
    let running_jobs = parse_activity_count(
        object,
        "runningJobs",
        true,
        "metis/hostActivity response omitted a valid runningJobs count",
    )?;
    let verifying_deliveries = parse_activity_count(
        object,
        "verifyingDeliveries",
        true,
        "metis/hostActivity response omitted a valid verifyingDeliveries count",
    )?;
    Ok(HostActivitySnapshot {
        running_sessions,
        queued_prompt_count,
        pending_inputs,
        running_jobs,
        verifying_deliveries,
    })
}

fn prepare_restart_args(request: &PrepareRestartRequest) -> Value {
    let mut map = serde_json::Map::new();
    if let Some(old_build_sha) = &request.old_build_sha {
        map.insert("oldBuildSha".to_owned(), json!(old_build_sha));
    }
    if let Some(target_build_sha) = &request.target_build_sha {
        map.insert("targetBuildSha".to_owned(), json!(target_build_sha));
    }
    if let Some(reason) = &request.reason {
        map.insert("reason".to_owned(), json!(reason));
    }
    if let Some(ttl_ms) = request.ttl_ms {
        map.insert("ttlMs".to_owned(), json!(ttl_ms));
    }
    json!({ "request": Value::Object(map) })
}

fn parse_prepare_restart_result(value: &Value) -> ClientResult<PrepareRestartResult> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "metis/prepareRestart response must be an object",
    ))?;
    let path =
        required_string_with_message(value, "path", "metis/prepareRestart response omitted path")?;
    let token = required_string_with_message(
        value,
        "token",
        "metis/prepareRestart response omitted token",
    )?;
    let session_count =
        object
            .get("sessionCount")
            .and_then(Value::as_u64)
            .ok_or(ClientError::Protocol(
                "metis/prepareRestart response omitted a valid sessionCount",
            ))?;
    let captured_at = match object.get("capturedAt") {
        Some(Value::String(text)) if !text.is_empty() => text.clone(),
        Some(value) if value.is_u64() => value.as_u64().expect("checked u64").to_string(),
        _ => {
            return Err(ClientError::Protocol(
                "metis/prepareRestart response omitted a valid capturedAt",
            ));
        }
    };
    Ok(PrepareRestartResult {
        path,
        token,
        session_count,
        captured_at,
    })
}

fn parse_rpc_response(
    body: &[u8],
    expected_rpc_id: &str,
    sensitive: &Sensitive,
) -> ClientResult<Value> {
    let envelope: Value = serde_json::from_slice(body)
        .map_err(|_| ClientError::Protocol("RPC response is not valid JSON"))?;
    if envelope.get("type").and_then(Value::as_str) != Some("server-response") {
        return Err(ClientError::Protocol(
            "RPC response is not a server-response envelope",
        ));
    }
    if envelope.get("rpcId").and_then(Value::as_str) != Some(expected_rpc_id) {
        return Err(ClientError::Protocol("RPC response correlation mismatch"));
    }
    let result = envelope
        .get("result")
        .and_then(Value::as_object)
        .ok_or(ClientError::Protocol("RPC response omitted result"))?;
    match result.get("ok").and_then(Value::as_bool) {
        Some(true) => Ok(result.get("value").cloned().unwrap_or(Value::Null)),
        Some(false) => Err(remote_failure(
            result
                .get("error")
                .ok_or(ClientError::Protocol("failed RPC response omitted error"))?,
            sensitive,
        )?),
        None => Err(ClientError::Protocol("RPC response omitted result.ok")),
    }
}

fn remote_failure(value: &Value, sensitive: &Sensitive) -> ClientResult<ClientError> {
    let error = value
        .as_object()
        .ok_or(ClientError::Protocol("Remote error is not an object"))?;
    let code = error
        .get("code")
        .and_then(Value::as_str)
        .ok_or(ClientError::Protocol("Remote error omitted code"))?;
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .ok_or(ClientError::Protocol("Remote error omitted message"))?;
    let details = error
        .get("details")
        .filter(|details| details.is_object())
        .ok_or(ClientError::Protocol("Remote error omitted details"))?;
    Ok(ClientError::Remote {
        code: sensitive.redact(code),
        message: sensitive.redact(message),
        details: sensitive.redact_value(details),
    })
}

const INVALID_MODEL_CATALOG: ClientError = ClientError::Protocol("invalid Host model catalog");
const INVALID_PERMISSION_CATALOG: ClientError =
    ClientError::Protocol("invalid Host permission preset catalog");
const MAX_CATALOG_FAILURE_NAME_BYTES: usize = 128;
const MAX_CATALOG_FAILURE_REASON_BYTES: usize = 256;

fn parse_permission_catalog(value: &Value) -> ClientResult<PermissionCatalog> {
    let object = value.as_object().ok_or(INVALID_PERMISSION_CATALOG)?;
    let options = parse_permission_preset_options(object.get("options"))?;
    let default_options = parse_permission_preset_options(object.get("defaultOptions"))?;
    let default_preset = required_string_with_message(
        value,
        "defaultPreset",
        "invalid Host permission preset catalog",
    )?;
    Ok(PermissionCatalog {
        options,
        default_options,
        default_preset,
    })
}

fn parse_permission_preset_options(
    value: Option<&Value>,
) -> ClientResult<Vec<PermissionPresetOption>> {
    let entries = value
        .and_then(Value::as_array)
        .ok_or(INVALID_PERMISSION_CATALOG)?;
    let mut seen = HashSet::with_capacity(entries.len());
    let mut parsed = Vec::with_capacity(entries.len());
    for entry in entries {
        let object = entry.as_object().ok_or(INVALID_PERMISSION_CATALOG)?;
        let preset_value =
            required_string_with_message(entry, "value", "invalid Host permission preset catalog")?;
        if !seen.insert(preset_value.clone()) {
            return Err(INVALID_PERMISSION_CATALOG);
        }
        let name =
            required_string_with_message(entry, "name", "invalid Host permission preset catalog")?;
        let description = match object.get("description") {
            None | Some(Value::Null) => None,
            Some(Value::String(text)) => {
                if text.is_empty() {
                    None
                } else {
                    Some(text.clone())
                }
            }
            Some(_) => return Err(INVALID_PERMISSION_CATALOG),
        };
        parsed.push(PermissionPresetOption {
            value: preset_value,
            name,
            description,
        });
    }
    Ok(parsed)
}

fn parse_command_list(value: &Value) -> ClientResult<Vec<CommandDescriptor>> {
    let entries = value.as_array().ok_or(ClientError::Protocol(
        "commands/list response must be an array",
    ))?;
    let mut parsed = Vec::with_capacity(entries.len());
    for entry in entries {
        let object = entry.as_object().ok_or(ClientError::Protocol(
            "commands/list entry must be an object",
        ))?;
        let definition_id = match object.get("definitionId") {
            None | Some(Value::Null) => None,
            Some(Value::String(id)) if !id.is_empty() => Some(id.clone()),
            Some(Value::String(_)) => {
                return Err(ClientError::Protocol(
                    "commands/list entry definitionId must be non-empty",
                ));
            }
            Some(_) => {
                return Err(ClientError::Protocol(
                    "commands/list entry definitionId must be a string",
                ));
            }
        };
        let name = required_string_with_message(entry, "name", "commands/list entry omitted name")?;
        let description = required_text(
            entry,
            "description",
            "commands/list entry omitted description",
        )?;
        let input = match object.get("input") {
            None | Some(Value::Null) => None,
            Some(Value::Object(input_obj)) => {
                let hint = input_obj
                    .get("hint")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
                    .ok_or(ClientError::Protocol(
                        "commands/list entry input omitted hint",
                    ))?;
                let attachments = match input_obj.get("attachments") {
                    None | Some(Value::Null) => false,
                    Some(Value::Bool(flag)) => *flag,
                    Some(_) => {
                        return Err(ClientError::Protocol(
                            "commands/list entry input.attachments must be a boolean",
                        ));
                    }
                };
                Some(CommandInputDescriptor { hint, attachments })
            }
            Some(_) => {
                return Err(ClientError::Protocol(
                    "commands/list entry input must be an object",
                ));
            }
        };
        parsed.push(CommandDescriptor {
            definition_id,
            name,
            description,
            input,
        });
    }
    Ok(parsed)
}

fn command_submit_attachment_to_value(attachment: &CommandSubmitAttachment) -> Value {
    match attachment {
        CommandSubmitAttachment::File { receipt_id } => json!({
            "type": "file",
            "receiptId": receipt_id,
        }),
        CommandSubmitAttachment::Image {
            media_type,
            data,
            name,
        } => {
            let mut object = serde_json::Map::with_capacity(4);
            object.insert("type".to_owned(), Value::String("image".to_owned()));
            object.insert("mediaType".to_owned(), Value::String(media_type.clone()));
            object.insert("data".to_owned(), Value::String(data.clone()));
            if let Some(name) = name {
                object.insert("name".to_owned(), Value::String(name.clone()));
            }
            Value::Object(object)
        }
    }
}

fn execute_command_args(
    session_id: &str,
    line: &str,
    submitted_attachments: &[CommandSubmitAttachment],
) -> Value {
    let attachments: Vec<Value> = submitted_attachments
        .iter()
        .map(command_submit_attachment_to_value)
        .collect();
    json!({
        "agentId": session_id,
        "line": line,
        "submittedAttachments": attachments,
    })
}

fn parse_command_execute_response(
    value: &Value,
    sensitive: &Sensitive,
) -> ClientResult<CommandExecuteResponse> {
    if value.is_null() {
        return Ok(CommandExecuteResponse::NotMatched);
    }
    let object = value.as_object().ok_or(ClientError::Protocol(
        "commands/execute response must be an object or null",
    ))?;
    let command_id = required_string_with_message(
        value,
        "commandId",
        "commands/execute response omitted commandId",
    )?;
    let result_obj =
        object
            .get("result")
            .and_then(Value::as_object)
            .ok_or(ClientError::Protocol(
                "commands/execute response omitted result",
            ))?;
    let kind = result_obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or(ClientError::Protocol(
            "commands/execute response omitted result.kind",
        ))?;
    let result = match kind {
        "success" => {
            let text = match result_obj.get("text") {
                None | Some(Value::Null) => None,
                Some(Value::String(text)) => Some(sensitive.redact(text)),
                Some(_) => {
                    return Err(ClientError::Protocol(
                        "commands/execute success text must be a string",
                    ));
                }
            };
            let source_event_seq = match result_obj.get("sourceEventSeq") {
                None | Some(Value::Null) => None,
                Some(seq) => Some(seq.as_i64().filter(|value| *value >= 0).ok_or(
                    ClientError::Protocol(
                        "commands/execute sourceEventSeq must be a non-negative integer",
                    ),
                )?),
            };
            CommandExecuteOutcome::Success {
                text,
                source_event_seq,
            }
        }
        "error" => {
            let text = result_obj
                .get("text")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .map(|text| sensitive.redact(text))
                .ok_or(ClientError::Protocol(
                    "commands/execute error outcome omitted text",
                ))?;
            CommandExecuteOutcome::Error { text }
        }
        _ => {
            return Err(ClientError::Protocol(
                "commands/execute response had unknown result.kind",
            ));
        }
    };
    Ok(CommandExecuteResponse::Matched { command_id, result })
}
const DEFAULT_CATALOG_FAILURE_REASON: &str = "Failed to load models";

#[cfg(test)]
fn parse_model_catalog(value: &Value) -> ClientResult<ModelCatalog> {
    parse_model_catalog_with_sensitive(value, &Sensitive::new(&[]))
}

fn parse_model_catalog_with_sensitive(
    value: &Value,
    sensitive: &Sensitive,
) -> ClientResult<ModelCatalog> {
    let default = parse_model_selection(&value["default"])?;
    let groups = value["groups"].as_array().ok_or(INVALID_MODEL_CATALOG)?;
    let failures = value["failures"]
        .as_array()
        .ok_or(INVALID_MODEL_CATALOG)?
        .iter()
        .map(|entry| parse_catalog_failure(entry, sensitive))
        .collect::<ClientResult<Vec<_>>>()?;
    let mut routes = HashSet::new();
    let mut models = Vec::new();
    for group in groups {
        let provider = required_string(group, "id")?;
        let provider_name = required_string(group, "name")?;
        for model in group["models"].as_array().ok_or(INVALID_MODEL_CATALOG)? {
            let route = ModelRoute {
                provider: provider.clone(),
                model: required_string(model, "id")?,
            };
            if !routes.insert(route.clone()) {
                return Err(INVALID_MODEL_CATALOG);
            }
            let (efforts, default_effort) = match model.get("reasoning") {
                Some(reasoning) => parse_reasoning(reasoning)?,
                None => (Vec::new(), None),
            };
            models.push(CatalogModel {
                route,
                name: required_string(model, "name")?,
                provider_name: provider_name.clone(),
                efforts,
                default_effort,
            });
        }
    }
    Ok(ModelCatalog {
        default,
        models,
        failures,
    })
}

fn parse_catalog_failure(
    value: &Value,
    sensitive: &Sensitive,
) -> ClientResult<CatalogProviderFailure> {
    let entry = value.as_object().ok_or(INVALID_MODEL_CATALOG)?;
    let provider = first_non_empty_str(entry, &["id", "provider"])
        .map(|id| sanitize_catalog_text(id, sensitive, MAX_CATALOG_FAILURE_NAME_BYTES))
        .filter(|id| !id.is_empty())
        .ok_or(INVALID_MODEL_CATALOG)?;
    let provider_name = first_non_empty_str(entry, &["name", "providerName"])
        .map(|name| sanitize_catalog_text(name, sensitive, MAX_CATALOG_FAILURE_NAME_BYTES))
        .filter(|name| !name.is_empty());
    let reason = first_non_empty_str(entry, &["message", "error", "reason", "code"])
        .map(|text| sanitize_catalog_text(text, sensitive, MAX_CATALOG_FAILURE_REASON_BYTES))
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| DEFAULT_CATALOG_FAILURE_REASON.to_owned());
    Ok(CatalogProviderFailure {
        provider,
        provider_name,
        reason,
    })
}

fn first_non_empty_str<'a>(
    object: &'a serde_json::Map<String, Value>,
    keys: &[&str],
) -> Option<&'a str> {
    keys.iter().find_map(|key| {
        object
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
    })
}

fn sanitize_catalog_text(text: &str, sensitive: &Sensitive, max_bytes: usize) -> String {
    let redacted = redact_catalog_secrets(&sensitive.redact(text));
    let mut normalized = redacted
        .split(|ch: char| ch.is_whitespace() || ch.is_control())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if normalized.len() > max_bytes {
        let mut boundary = max_bytes;
        while !normalized.is_char_boundary(boundary) {
            boundary -= 1;
        }
        normalized.truncate(boundary);
        normalized.push('…');
    }
    normalized
}

fn redact_catalog_secrets(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut output = String::with_capacity(input.len());
    let mut cursor = 0;
    let mut scan = 0;
    while scan < input.len() {
        if let Some((secret_start, secret_end)) =
            match_query_key_secret(input, scan).or_else(|| match_google_api_key(bytes, scan))
        {
            output.push_str(&input[cursor..secret_start]);
            output.push_str("[REDACTED]");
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

fn match_query_key_secret(input: &str, index: usize) -> Option<(usize, usize)> {
    let bytes = input.as_bytes();
    if !matches!(bytes.get(index), Some(b'?' | b'&')) {
        return None;
    }
    if !bytes
        .get(index + 1..index + 5)
        .is_some_and(|slice| slice.eq_ignore_ascii_case(b"key="))
    {
        return None;
    }
    let value_start = index + 5;
    let mut end = value_start;
    for (offset, ch) in input[value_start..].char_indices() {
        if ch.is_whitespace() || ch.is_control() || matches!(ch, '&' | '"' | '\'') {
            break;
        }
        end = value_start + offset + ch.len_utf8();
    }
    (end > value_start).then_some((value_start, end))
}

fn match_google_api_key(bytes: &[u8], index: usize) -> Option<(usize, usize)> {
    const MIN_SUFFIX_LEN: usize = 20;
    let boundary_before = index == 0
        || !(bytes[index - 1].is_ascii_alphanumeric() || matches!(bytes[index - 1], b'_' | b'-'));
    if !boundary_before || bytes.get(index..index + 4) != Some(b"AIza") {
        return None;
    }
    let mut end = index + 4;
    while end < bytes.len()
        && (bytes[end].is_ascii_alphanumeric() || matches!(bytes[end], b'_' | b'-'))
    {
        end += 1;
    }
    (end - (index + 4) >= MIN_SUFFIX_LEN).then_some((index, end))
}

fn parse_reasoning(value: &Value) -> ClientResult<(Vec<ModelEffort>, Option<String>)> {
    let mut ids = HashSet::new();
    let efforts = value["efforts"]
        .as_array()
        .ok_or(INVALID_MODEL_CATALOG)?
        .iter()
        .map(|effort| {
            let id = required_string(effort, "id")?;
            if !ids.insert(id.clone()) {
                return Err(INVALID_MODEL_CATALOG);
            }
            Ok(ModelEffort {
                id,
                name: required_string(effort, "name")?,
            })
        })
        .collect::<ClientResult<Vec<_>>>()?;
    let default = optional_model_effort(value, "defaultEffort")?;
    if default.as_ref().is_some_and(|id| !ids.contains(id)) {
        return Err(INVALID_MODEL_CATALOG);
    }
    Ok((efforts, default))
}

/// Decode the selection shared by the catalog, select receipt and Session projection.
#[doc(hidden)]
pub fn parse_model_selection(value: &Value) -> ClientResult<ModelSelection> {
    Ok(ModelSelection {
        route: ModelRoute {
            provider: required_string_with_message(
                value,
                "provider",
                "model selection omitted its provider",
            )?,
            model: required_string_with_message(
                value,
                "model",
                "model selection omitted its model",
            )?,
        },
        effort: optional_model_effort(value, "reasoningEffort")?,
    })
}

fn optional_model_effort(value: &Value, field: &str) -> ClientResult<Option<String>> {
    value
        .get(field)
        .map(|_| required_string(value, field))
        .transpose()
}

fn parse_credentials_describe(value: &Value) -> ClientResult<HashMap<String, CredentialInfo>> {
    let entries = value.as_object().ok_or(ClientError::Protocol(
        "credentials/describe must return an object",
    ))?;
    let mut parsed = HashMap::with_capacity(entries.len());
    for (reference, item) in entries {
        let info = item.as_object().ok_or(ClientError::Protocol(
            "credentials/describe entry must be an object",
        ))?;
        let configured =
            info.get("configured")
                .and_then(Value::as_bool)
                .ok_or(ClientError::Protocol(
                    "credentials/describe entry omitted configured",
                ))?;
        let writable =
            info.get("writable")
                .and_then(Value::as_bool)
                .ok_or(ClientError::Protocol(
                    "credentials/describe entry omitted writable",
                ))?;
        let source = info
            .get("source")
            .map(|field| {
                field
                    .as_str()
                    .map(str::to_owned)
                    .ok_or(ClientError::Protocol(
                        "credentials/describe entry had non-string source",
                    ))
            })
            .transpose()?;
        let masked = info
            .get("masked")
            .map(|field| {
                field
                    .as_str()
                    .map(str::to_owned)
                    .ok_or(ClientError::Protocol(
                        "credentials/describe entry had non-string masked value",
                    ))
            })
            .transpose()?;
        parsed.insert(
            reference.clone(),
            CredentialInfo {
                configured,
                source,
                writable,
                masked,
            },
        );
    }
    Ok(parsed)
}

fn encode_settings_mutate_args(
    ns: &str,
    ops: &[SettingsPathOp],
    expected_revision: Option<u64>,
) -> Value {
    let encoded_ops: Vec<Value> = ops
        .iter()
        .map(|op| match op {
            SettingsPathOp::Set { path, value } => {
                json!({ "op": "set", "path": path, "value": value })
            }
            SettingsPathOp::Unset { path } => json!({ "op": "unset", "path": path }),
        })
        .collect();
    let mut args = json!({ "ns": ns, "ops": encoded_ops });
    if let Some(revision) = expected_revision {
        args["expectedRevision"] = json!(revision);
    }
    args
}

fn parse_settings_description(value: &Value) -> ClientResult<SettingsDescription> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "settings/describe must return an object",
    ))?;
    let writable = object
        .get("writable")
        .and_then(Value::as_bool)
        .ok_or(ClientError::Protocol("settings/describe omitted writable"))?;
    let has_document =
        object
            .get("hasDocument")
            .and_then(Value::as_bool)
            .ok_or(ClientError::Protocol(
                "settings/describe omitted hasDocument",
            ))?;
    let namespaces = object
        .get("namespaces")
        .and_then(Value::as_array)
        .ok_or(ClientError::Protocol(
            "settings/describe omitted namespaces",
        ))?
        .iter()
        .map(parse_settings_namespace)
        .collect::<ClientResult<Vec<_>>>()?;
    Ok(SettingsDescription {
        writable,
        has_document,
        namespaces,
    })
}

fn parse_settings_namespace(value: &Value) -> ClientResult<SettingsNamespaceView> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "settings namespace view must be an object",
    ))?;
    let ns = required_string_with_message(value, "ns", "settings namespace view omitted ns")?;
    let auto_generate =
        object
            .get("autoGenerate")
            .and_then(Value::as_bool)
            .ok_or(ClientError::Protocol(
                "settings namespace view omitted autoGenerate",
            ))?;
    let schema = object.get("schema").cloned().ok_or(ClientError::Protocol(
        "settings namespace view omitted schema",
    ))?;
    let resolved_value = object.get("value").cloned().ok_or(ClientError::Protocol(
        "settings namespace view omitted value",
    ))?;
    let revision = object
        .get("revision")
        .and_then(Value::as_u64)
        .ok_or(ClientError::Protocol(
            "settings namespace view omitted revision",
        ))?;
    Ok(SettingsNamespaceView {
        ns,
        auto_generate,
        schema,
        value: resolved_value,
        base: object.get("base").cloned(),
        user: object.get("user").cloned(),
        revision,
    })
}

fn parse_optional_native_auth(
    object: &serde_json::Map<String, Value>,
) -> ClientResult<Option<NativeAuth>> {
    let Some(field) = object.get("nativeAuth").filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    let auth = field.as_object().ok_or(ClientError::Protocol(
        "configurable provider nativeAuth was not an object",
    ))?;
    let env = auth
        .get("env")
        .and_then(Value::as_array)
        .ok_or(ClientError::Protocol(
            "configurable provider nativeAuth omitted env array",
        ))?
        .iter()
        .map(|item| {
            item.as_str()
                .map(str::to_owned)
                .ok_or(ClientError::Protocol(
                    "configurable provider nativeAuth.env contained non-string",
                ))
        })
        .collect::<ClientResult<Vec<_>>>()?;
    let oauth = auth
        .get("oauth")
        .and_then(Value::as_bool)
        .ok_or(ClientError::Protocol(
            "configurable provider nativeAuth omitted boolean oauth",
        ))?;
    Ok(Some(NativeAuth { env, oauth }))
}

fn parse_optional_string_array(
    object: &serde_json::Map<String, Value>,
    key: &str,
    not_array_msg: &'static str,
    non_string_msg: &'static str,
) -> ClientResult<Vec<String>> {
    let Some(field) = object.get(key).filter(|value| !value.is_null()) else {
        return Ok(Vec::new());
    };
    field
        .as_array()
        .ok_or(ClientError::Protocol(not_array_msg))?
        .iter()
        .map(|item| {
            item.as_str()
                .map(str::to_owned)
                .ok_or(ClientError::Protocol(non_string_msg))
        })
        .collect()
}

fn parse_configurable_providers(value: &Value) -> ClientResult<Vec<ConfigurableProvider>> {
    let items = value.as_array().ok_or(ClientError::Protocol(
        "llm/listConfigurableProviders must return an array",
    ))?;
    items
        .iter()
        .map(|entry| {
            let object = entry.as_object().ok_or(ClientError::Protocol(
                "configurable provider entry must be an object",
            ))?;
            let provider = required_string_with_message(
                entry,
                "provider",
                "configurable provider omitted provider",
            )?;
            let display_name = required_string_with_message(
                entry,
                "displayName",
                "configurable provider omitted displayName",
            )?;
            let settings_ns = required_string_with_message(
                entry,
                "settingsNs",
                "configurable provider omitted settingsNs",
            )?;
            let settings_path = object
                .get("settingsPath")
                .and_then(Value::as_array)
                .ok_or(ClientError::Protocol(
                    "configurable provider omitted settingsPath",
                ))?
                .iter()
                .map(|segment| {
                    segment
                        .as_str()
                        .map(str::to_owned)
                        .ok_or(ClientError::Protocol(
                            "configurable provider settingsPath contained non-string",
                        ))
                })
                .collect::<ClientResult<Vec<_>>>()?;
            let declared = object
                .get("declared")
                .map(|field| {
                    field.as_bool().ok_or(ClientError::Protocol(
                        "configurable provider declared was not boolean",
                    ))
                })
                .transpose()?;
            let default_base_url = object
                .get("defaultBaseURL")
                .map(|field| {
                    field
                        .as_str()
                        .map(str::to_owned)
                        .ok_or(ClientError::Protocol(
                            "configurable provider defaultBaseURL was not string",
                        ))
                })
                .transpose()?;
            let native_auth = parse_optional_native_auth(object)?;
            let base_url_env = parse_optional_string_array(
                object,
                "baseURLEnv",
                "configurable provider baseURLEnv was not an array",
                "configurable provider baseURLEnv contained non-string",
            )?;
            let error = object
                .get("error")
                .map(|field| {
                    field
                        .as_str()
                        .map(str::to_owned)
                        .ok_or(ClientError::Protocol(
                            "configurable provider error was not string",
                        ))
                })
                .transpose()?;
            Ok(ConfigurableProvider {
                provider,
                display_name,
                settings_ns,
                settings_path,
                declared,
                default_base_url,
                native_auth,
                base_url_env,
                error,
            })
        })
        .collect()
}

fn parse_discovered_models(value: &Value) -> ClientResult<Vec<DiscoveredModel>> {
    let items = value.as_array().ok_or(ClientError::Protocol(
        "llm/discoverModels must return an array",
    ))?;
    items
        .iter()
        .map(|entry| {
            let object = entry.as_object().ok_or(ClientError::Protocol(
                "discovered model entry must be an object",
            ))?;
            let id = required_string_with_message(entry, "id", "discovered model omitted id")?;
            let name = object
                .get("name")
                .map(|field| {
                    field
                        .as_str()
                        .map(str::to_owned)
                        .ok_or(ClientError::Protocol(
                            "discovered model name was not string",
                        ))
                })
                .transpose()?;
            let context_window = object
                .get("contextWindow")
                .map(|field| {
                    field.as_u64().ok_or(ClientError::Protocol(
                        "discovered model contextWindow was not unsigned integer",
                    ))
                })
                .transpose()?;
            let max_tokens = object
                .get("maxTokens")
                .map(|field| {
                    field.as_u64().ok_or(ClientError::Protocol(
                        "discovered model maxTokens was not unsigned integer",
                    ))
                })
                .transpose()?;
            Ok(DiscoveredModel {
                id,
                name,
                context_window,
                max_tokens,
            })
        })
        .collect()
}

fn select_model_args(session_id: &str, selection: &ModelSelection) -> Value {
    let mut request = json!({
        "sessionId": session_id,
        "provider": selection.route.provider,
        "model": selection.route.model,
    });
    if let Some(effort) = &selection.effort {
        request["reasoningEffort"] = json!(effort);
    }
    json!({ "request": request })
}

fn prompt_part_to_value(part: &PromptPart) -> Value {
    match part {
        PromptPart::Text(text) => json!({ "type": "text", "text": text }),
        PromptPart::File { receipt_id } => json!({ "type": "file", "receiptId": receipt_id }),
        PromptPart::Image {
            media_type,
            data,
            name,
        } => {
            let mut object = serde_json::Map::with_capacity(4);
            object.insert("type".to_owned(), Value::String("image".to_owned()));
            object.insert("mediaType".to_owned(), Value::String(media_type.clone()));
            object.insert("data".to_owned(), Value::String(data.clone()));
            if let Some(name) = name {
                object.insert("name".to_owned(), Value::String(name.clone()));
            }
            Value::Object(object)
        }
    }
}

fn prompt_parts_args(
    session_id: &str,
    request_id: &str,
    parts: &[PromptPart],
    mode: PromptMode,
) -> Value {
    let content: Vec<Value> = parts.iter().map(prompt_part_to_value).collect();
    json!({ "request": {
        "requestId": request_id,
        "sessionId": session_id,
        "mode": mode.as_str(),
        "content": content,
    }})
}

#[cfg(test)]
fn prompt_args(session_id: &str, request_id: &str, text: &str, mode: PromptMode) -> Value {
    prompt_parts_args(
        session_id,
        request_id,
        &[PromptPart::Text(text.to_owned())],
        mode,
    )
}

fn build_upload_file_binary_url(
    base_url: &Url,
    session_id: &str,
    name: Option<&str>,
    media_type: Option<&str>,
) -> ClientResult<Url> {
    if session_id.is_empty() {
        return Err(ClientError::Protocol("upload sessionId must not be empty"));
    }
    let mut url = base_url
        .join("/api/session/uploadFileBinary")
        .map_err(|_| ClientError::Protocol("invalid file upload URL"))?;
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("sessionId", session_id);
        if let Some(name) = name.filter(|value| !value.is_empty()) {
            pairs.append_pair("name", name);
        }
        if let Some(media_type) = media_type.filter(|value| !value.is_empty()) {
            pairs.append_pair("mediaType", media_type);
        }
    }
    Ok(url)
}

fn parse_upload_response(
    body: &[u8],
    expect_image: bool,
    sensitive: &Sensitive,
) -> ClientResult<UploadedAttachment> {
    let envelope: Value = serde_json::from_slice(body)
        .map_err(|_| ClientError::Protocol("file upload response is not valid JSON"))?;
    let object = envelope.as_object().ok_or(ClientError::Protocol(
        "file upload response must be an object",
    ))?;
    match object.get("ok").and_then(Value::as_bool) {
        Some(true) => {
            let value = object
                .get("value")
                .ok_or(ClientError::Protocol("file upload response omitted value"))?;
            parse_uploaded_attachment_value(value, expect_image)
        }
        Some(false) => Err(remote_failure(
            object.get("error").ok_or(ClientError::Protocol(
                "failed file upload response omitted error",
            ))?,
            sensitive,
        )?),
        None => Err(ClientError::Protocol("file upload response omitted ok")),
    }
}

fn parse_uploaded_attachment_value(
    value: &Value,
    expect_image: bool,
) -> ClientResult<UploadedAttachment> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "file upload result value must be an object",
    ))?;
    let receipt_id =
        required_string_with_message(value, "receiptId", "file upload result omitted receiptId")?;
    if expect_image {
        let image = parse_image_attachment_ref(
            object
                .get("image")
                .ok_or(ClientError::Protocol("image upload result omitted image"))?,
        )?;
        Ok(UploadedAttachment::Image(UploadedImageReceipt {
            receipt_id,
            image,
        }))
    } else {
        let file = parse_file_attachment_ref(
            object
                .get("file")
                .ok_or(ClientError::Protocol("file upload result omitted file"))?,
        )?;
        Ok(UploadedAttachment::File(UploadedFileReceipt {
            receipt_id,
            file,
        }))
    }
}

fn image_attachment_ref_to_value(attachment: &ImageAttachmentRef) -> Value {
    let mut object = serde_json::Map::with_capacity(7);
    object.insert(
        "attachmentId".to_owned(),
        Value::String(attachment.attachment_id.clone()),
    );
    object.insert(
        "mediaType".to_owned(),
        Value::String(attachment.media_type.clone()),
    );
    object.insert("bytes".to_owned(), json!(attachment.bytes));
    object.insert("width".to_owned(), json!(attachment.width));
    object.insert("height".to_owned(), json!(attachment.height));
    if let Some(name) = &attachment.name {
        object.insert("name".to_owned(), Value::String(name.clone()));
    }
    if let Some((width, height)) = attachment.original_dimensions {
        object.insert(
            "originalDimensions".to_owned(),
            json!({ "width": width, "height": height }),
        );
    }
    Value::Object(object)
}

fn session_attachment_args(session_id: &str, attachment: &ImageAttachmentRef) -> Value {
    json!({
        "request": {
            "sessionId": session_id,
            "attachment": image_attachment_ref_to_value(attachment),
        }
    })
}

fn parse_session_attachment_value(
    value: &Value,
    expected_attachment_id: &str,
) -> ClientResult<ImageAttachmentData> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "session/attachment response must be an object",
    ))?;
    let attachment = parse_image_attachment_ref(object.get("attachment").ok_or(
        ClientError::Protocol("session/attachment response omitted attachment"),
    )?)?;
    if attachment.attachment_id != expected_attachment_id {
        return Err(ClientError::Protocol(
            "session/attachment response attachmentId did not match request",
        ));
    }
    let encoded = object
        .get("data")
        .and_then(Value::as_str)
        .ok_or(ClientError::Protocol(
            "session/attachment response omitted data",
        ))?;
    let bytes = decode_base64(encoded)?;
    if u64::try_from(bytes.len()).ok() != Some(attachment.bytes) {
        return Err(ClientError::Protocol(
            "session/attachment decoded byte length did not match attachment.bytes",
        ));
    }
    Ok(ImageAttachmentData { attachment, bytes })
}

fn is_disallowed_wire_label_char(ch: char) -> bool {
    ch.is_control()
        || matches!(
            ch,
            '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
        )
}

fn validate_wire_label(
    value: &str,
    max_bytes: usize,
    invalid_message: &'static str,
) -> ClientResult<()> {
    if value.is_empty()
        || value.len() > max_bytes
        || value.chars().any(is_disallowed_wire_label_char)
    {
        return Err(ClientError::Protocol(invalid_message));
    }
    Ok(())
}

fn parse_file_reference_candidates(value: &Value) -> ClientResult<Vec<FileReferenceCandidate>> {
    let entries = value.as_array().ok_or(ClientError::Protocol(
        "fileReferences/list response must be an array",
    ))?;
    entries
        .iter()
        .take(MAX_FILE_REFERENCE_CANDIDATES)
        .map(|entry| {
            let object = entry.as_object().ok_or(ClientError::Protocol(
                "fileReferences/list entry must be an object",
            ))?;
            let path = required_string_with_message(
                entry,
                "path",
                "fileReferences/list entry omitted path",
            )?;
            validate_wire_label(
                &path,
                MAX_FILE_REFERENCE_PATH_BYTES,
                "fileReferences/list entry had invalid path",
            )?;
            let kind = match object.get("kind").and_then(Value::as_str) {
                Some("file") => FileReferenceKind::File,
                Some("directory") => FileReferenceKind::Directory,
                _ => {
                    return Err(ClientError::Protocol(
                        "fileReferences/list entry had an invalid kind",
                    ));
                }
            };
            Ok(FileReferenceCandidate { path, kind })
        })
        .collect()
}

fn required_positive_u64(
    object: &serde_json::Map<String, Value>,
    key: &str,
    message: &'static str,
) -> ClientResult<u64> {
    object
        .get(key)
        .and_then(Value::as_u64)
        .filter(|value| *value > 0)
        .ok_or(ClientError::Protocol(message))
}

fn required_positive_u32(
    object: &serde_json::Map<String, Value>,
    key: &str,
    message: &'static str,
) -> ClientResult<u32> {
    let value = required_positive_u64(object, key, message)?;
    u32::try_from(value).map_err(|_| ClientError::Protocol(message))
}

fn b64_val(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Decode standard RFC 4648 base64 (padded or unpadded) with strict alphabet,
/// padding placement, and canonical trailing-bit validation.
fn decode_base64(input: &str) -> ClientResult<Vec<u8>> {
    const INVALID: ClientError = ClientError::Protocol("attachment data is not valid base64");
    let raw = input.as_bytes();
    let bytes = if raw.ends_with(b"==") {
        if !raw.len().is_multiple_of(4) {
            return Err(INVALID);
        }
        &raw[..raw.len() - 2]
    } else if raw.ends_with(b"=") {
        if !raw.len().is_multiple_of(4) {
            return Err(INVALID);
        }
        &raw[..raw.len() - 1]
    } else {
        raw
    };
    let rem = bytes.len() % 4;
    if rem == 1 {
        return Err(INVALID);
    }
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3 + rem.saturating_sub(1));
    let (full, tail) = bytes.as_chunks::<4>();
    for chunk in full {
        let a = b64_val(chunk[0]).ok_or(INVALID)?;
        let b = b64_val(chunk[1]).ok_or(INVALID)?;
        let c = b64_val(chunk[2]).ok_or(INVALID)?;
        let d = b64_val(chunk[3]).ok_or(INVALID)?;
        out.push((a << 2) | (b >> 4));
        out.push((b << 4) | (c >> 2));
        out.push((c << 6) | d);
    }
    if tail.len() == 2 {
        let a = b64_val(tail[0]).ok_or(INVALID)?;
        let b = b64_val(tail[1]).ok_or(INVALID)?;
        if b & 0x0f != 0 {
            return Err(INVALID);
        }
        out.push((a << 2) | (b >> 4));
    } else if tail.len() == 3 {
        let a = b64_val(tail[0]).ok_or(INVALID)?;
        let b = b64_val(tail[1]).ok_or(INVALID)?;
        let c = b64_val(tail[2]).ok_or(INVALID)?;
        if c & 0x03 != 0 {
            return Err(INVALID);
        }
        out.push((a << 2) | (b >> 4));
        out.push((b << 4) | (c >> 2));
    }
    Ok(out)
}

#[cfg(test)]
fn encode_base64(input: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);
        out.push(ALPHABET[usize::from(b0 >> 2)] as char);
        out.push(ALPHABET[usize::from(((b0 & 0x03) << 4) | (b1 >> 4))] as char);
        if chunk.len() > 1 {
            out.push(ALPHABET[usize::from(((b1 & 0x0f) << 2) | (b2 >> 6))] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(ALPHABET[usize::from(b2 & 0x3f)] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn update_queue_args(session_id: &str, item_id: &str, action: &QueueUpdateAction) -> Value {
    let encoded_action = match action {
        QueueUpdateAction::Edit { text } => json!({
            "kind": "edit",
            "content": [{ "type": "text", "text": text }],
        }),
        QueueUpdateAction::Remove => json!({ "kind": "remove" }),
        QueueUpdateAction::Steer => json!({ "kind": "steer" }),
    };
    json!({ "request": {
        "sessionId": session_id,
        "itemId": item_id,
        "action": encoded_action,
    }})
}

fn parse_queue_placement(value: &Value) -> ClientResult<QueuePlacement> {
    match value.as_str() {
        Some("queued") => Ok(QueuePlacement::Queued),
        Some("steering") => Ok(QueuePlacement::Steering),
        Some("context") => Ok(QueuePlacement::Context),
        _ => Err(ClientError::Protocol(
            "session queue item had an invalid placement",
        )),
    }
}

fn parse_session_queued_item(value: &Value) -> ClientResult<SessionQueuedItem> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "session queue item must be an object",
    ))?;
    let id = required_string_with_message(value, "id", "session queue item omitted id")?;
    let placement = parse_queue_placement(object.get("placement").ok_or(
        ClientError::Protocol("session queue item omitted placement"),
    )?)?;
    let rpc_id = parse_optional_non_empty_string(
        object.get("rpcId"),
        "session queue item had an invalid rpcId",
    )?;
    let content = object
        .get("content")
        .and_then(Value::as_array)
        .ok_or(ClientError::Protocol("session queue item omitted content"))?
        .clone();
    Ok(SessionQueuedItem {
        id,
        placement,
        rpc_id,
        content,
    })
}

fn parse_session_pending_input(value: &Value) -> ClientResult<SessionPendingInput> {
    match value.as_str() {
        Some("approval") => Ok(SessionPendingInput::Approval),
        Some("question") => Ok(SessionPendingInput::Question),
        Some("other") => Ok(SessionPendingInput::Other),
        _ => Err(ClientError::Protocol(
            "session state had an invalid pendingInput entry",
        )),
    }
}

fn parse_session_state_snapshot(value: &Value) -> ClientResult<SessionStateSnapshot> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "session state frame must be an object",
    ))?;
    let cursor = object
        .get("cursor")
        .and_then(Value::as_i64)
        .filter(|cursor| *cursor >= -1)
        .ok_or(ClientError::Protocol(
            "session state omitted a valid cursor",
        ))?;
    let active = object
        .get("active")
        .and_then(Value::as_bool)
        .ok_or(ClientError::Protocol("session state omitted active"))?;
    let running = object
        .get("running")
        .and_then(Value::as_bool)
        .ok_or(ClientError::Protocol("session state omitted running"))?;
    let queue = match object.get("queue") {
        Some(Value::Null) => None,
        Some(Value::Array(items)) => Some(
            items
                .iter()
                .map(parse_session_queued_item)
                .collect::<ClientResult<Vec<_>>>()?,
        ),
        _ => {
            return Err(ClientError::Protocol(
                "session state omitted queue array or null",
            ));
        }
    };
    let pending_input = match object.get("pendingInput") {
        None => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .map(parse_session_pending_input)
            .collect::<ClientResult<Vec<_>>>()?,
        Some(_) => {
            return Err(ClientError::Protocol(
                "session state pendingInput must be an array",
            ));
        }
    };
    Ok(SessionStateSnapshot {
        cursor,
        active,
        running,
        queue,
        pending_input,
    })
}

fn approval_args(approval: &ApprovalRequest, outcome: ApprovalOutcome) -> Value {
    json!({
        "clientId": approval.client_id,
        "eventId": approval.event_id,
        "outcome": { "kind": "result", "value": outcome.as_str() },
    })
}

fn user_question_result_args(
    request: &UserQuestionRequest,
    outcome: &UserQuestionOutcome,
) -> Value {
    let encoded_outcome = match outcome {
        UserQuestionOutcome::Answered { answers } => {
            let encoded_answers = answers
                .iter()
                .map(|answer| {
                    let mut entry = serde_json::Map::new();
                    entry.insert("id".to_owned(), Value::String(answer.id.clone()));
                    entry.insert(
                        "selected".to_owned(),
                        Value::Array(answer.selected.iter().cloned().map(Value::String).collect()),
                    );
                    if let Some(custom) = answer.custom.as_deref().filter(|text| !text.is_empty()) {
                        entry.insert("custom".to_owned(), Value::String(custom.to_owned()));
                    }
                    Value::Object(entry)
                })
                .collect::<Vec<_>>();
            json!({
                "kind": "result",
                "value": { "answers": encoded_answers },
            })
        }
        UserQuestionOutcome::Rejected { code, message } => json!({
            "kind": "rejected",
            "error": {
                "name": "UserQuestionError",
                "code": code.as_str(),
                "message": message,
            },
        }),
        UserQuestionOutcome::Delegate => json!({ "kind": "next" }),
    };
    json!({
        "clientId": request.client_id,
        "eventId": request.event_id,
        "outcome": encoded_outcome,
    })
}

fn expect_accepted(value: &Value, message: &'static str) -> ClientResult<()> {
    if value.get("accepted").and_then(Value::as_bool) == Some(true) {
        Ok(())
    } else {
        Err(ClientError::Protocol(message))
    }
}

fn parse_session_id(value: &Value) -> ClientResult<String> {
    required_string_with_message(
        value,
        "sessionId",
        "session/create response omitted sessionId",
    )
}

// `SessionController#list` names its first parameter `_request` in TypeScript,
// and Typert Gateway validates wire `args` keys strictly against parameter names.
fn session_list_args() -> Value {
    json!({ "_request": {} })
}

fn session_search_args(query: &str) -> Value {
    json!({ "request": { "query": query } })
}

fn session_fork_args(request: &SessionForkRequest) -> ClientResult<Value> {
    let mut payload = serde_json::Map::new();
    payload.insert("sessionId".to_owned(), json!(request.session_id));
    if let Some(at_seq) = request.at_seq {
        if at_seq < 0 {
            return Err(ClientError::Protocol(
                "session/fork atSeq must be non-negative",
            ));
        }
        payload.insert("atSeq".to_owned(), json!(at_seq));
    }
    if let Some(allow_migration) = request.allow_migration {
        payload.insert("allowMigration".to_owned(), json!(allow_migration));
    }
    Ok(json!({ "request": Value::Object(payload) }))
}

fn workspace_archive_session_args(session_id: &str, stop_activity: bool) -> Value {
    let mut request = serde_json::Map::new();
    request.insert("sessionId".to_owned(), json!(session_id));
    if stop_activity {
        request.insert("stopActivity".to_owned(), json!(true));
    }
    json!({ "request": Value::Object(request) })
}

fn workspace_session_id_args(session_id: &str) -> Value {
    json!({ "request": { "sessionId": session_id } })
}

fn workspace_rename_args(workspace_id: &str, title: &str) -> Value {
    json!({ "request": { "workspaceId": workspace_id, "title": title } })
}

fn workspace_delete_args(workspace_id: &str) -> Value {
    json!({ "request": { "workspaceId": workspace_id } })
}

fn parse_session_list(value: &Value) -> ClientResult<Vec<SessionSummary>> {
    value
        .as_object()
        .and_then(|object| object.get("items"))
        .and_then(Value::as_array)
        .ok_or(ClientError::Protocol("session/list response omitted items"))?
        .iter()
        .map(parse_session_summary)
        .collect()
}

fn parse_session_summary(value: &Value) -> ClientResult<SessionSummary> {
    let object = value
        .as_object()
        .ok_or(ClientError::Protocol("session/list item must be an object"))?;
    let session_id =
        required_string_with_message(value, "sessionId", "session/list item omitted sessionId")?;
    let updated_at = object
        .get("updatedAt")
        .and_then(Value::as_u64)
        .ok_or(ClientError::Protocol("session/list item omitted updatedAt"))?;
    let agent_available = object
        .get("agentAvailable")
        .and_then(Value::as_bool)
        .ok_or(ClientError::Protocol(
            "session/list item omitted agentAvailable",
        ))?;
    let format_status = match object.get("formatStatus") {
        None | Some(Value::Null) => None,
        Some(Value::String(status)) => match status.as_str() {
            "current" => Some(SessionFormatStatus::Current),
            "migration-required" => Some(SessionFormatStatus::MigrationRequired),
            _ => {
                return Err(ClientError::Protocol(
                    "session/list item had unknown formatStatus",
                ));
            }
        },
        Some(_) => {
            return Err(ClientError::Protocol(
                "session/list item formatStatus must be a string",
            ));
        }
    };
    let running = object
        .get("running")
        .and_then(Value::as_bool)
        .ok_or(ClientError::Protocol("session/list item omitted running"))?;
    let blank = object
        .get("blank")
        .and_then(Value::as_bool)
        .ok_or(ClientError::Protocol("session/list item omitted blank"))?;
    let parent_session_id = parse_optional_non_empty_string(
        object.get("parentSessionId"),
        "session/list item parentSessionId must be a string",
    )?;
    let origin = match object.get("origin") {
        None | Some(Value::Null) => None,
        Some(Value::String(origin)) if origin == "subagent" => Some(SessionOrigin::Subagent),
        Some(Value::String(_)) => {
            return Err(ClientError::Protocol(
                "session/list item had unknown origin",
            ));
        }
        Some(_) => {
            return Err(ClientError::Protocol(
                "session/list item origin must be a string",
            ));
        }
    };
    let cwd = parse_optional_string(object.get("cwd"), "session/list item cwd must be a string")?;
    let projections = match object.get("projections") {
        None | Some(Value::Null) => None,
        Some(raw) => Some(parse_session_projection_hints(raw)?),
    };
    let title = projections
        .as_ref()
        .and_then(|hints| hints.values.get("title"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_owned);
    let pending_input = parse_optional_summary_pending_input(object.get("pendingInput"));
    Ok(SessionSummary {
        session_id,
        updated_at,
        agent_available,
        format_status,
        running,
        blank,
        parent_session_id,
        origin,
        cwd,
        title,
        projections,
        pending_input,
    })
}

fn parse_lenient_pending_input_str(raw: &str) -> Option<SessionPendingInput> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    match trimmed {
        "approval" => Some(SessionPendingInput::Approval),
        "question" => Some(SessionPendingInput::Question),
        _ => Some(SessionPendingInput::Other),
    }
}

/// Gracefully parse optional `pendingInput` on `session/list` rows without failing
/// when absent, null, or carrying future/unknown shapes.
fn parse_optional_summary_pending_input(value: Option<&Value>) -> Vec<SessionPendingInput> {
    let mut parsed = Vec::new();
    let mut push_unique = |kind: SessionPendingInput| {
        if !parsed.contains(&kind) {
            parsed.push(kind);
        }
    };
    match value {
        Some(Value::String(text)) => {
            if let Some(kind) = parse_lenient_pending_input_str(text) {
                push_unique(kind);
            }
        }
        Some(Value::Array(items)) => {
            for item in items {
                if let Some(kind) = item.as_str().and_then(parse_lenient_pending_input_str) {
                    push_unique(kind);
                }
            }
        }
        _ => {}
    }
    parsed
}

/// Interpret a `userQuestions` projection value from `session/control` or
/// `session/list` without failing on unknown or future shapes.
///
/// Returns `Some(attention)` when `value` carries a recognizable `userQuestions`
/// payload (`null`, `{ active: [...] }`, or an array of active entries), and
/// `None` when the shape is unrecognized so callers can ignore unknown values
/// without losing existing state.
#[must_use]
pub fn parse_user_questions_projection(value: &Value) -> Option<UserQuestionsAttention> {
    match value {
        Value::Null => Some(UserQuestionsAttention::default()),
        Value::Object(map) => match map.get("active") {
            Some(Value::Array(active)) => Some(user_questions_attention_from_active(active)),
            Some(Value::Null) => Some(UserQuestionsAttention::default()),
            _ => None,
        },
        Value::Array(active) => Some(user_questions_attention_from_active(active)),
        _ => None,
    }
}

fn user_questions_attention_from_active(active: &[Value]) -> UserQuestionsAttention {
    if active.is_empty() {
        return UserQuestionsAttention::default();
    }
    UserQuestionsAttention {
        has_pending: true,
        active_count: active.len(),
        title: extract_pending_question_title(&active[0]),
    }
}

fn extract_pending_question_title(entry: &Value) -> Option<String> {
    let object = entry.as_object()?;
    if let Some(first_question) = object
        .get("questions")
        .and_then(Value::as_array)
        .and_then(|questions| questions.first())
        .and_then(Value::as_object)
        && let Some(text) = first_non_empty_str(first_question, &["question", "header"])
    {
        return Some(text.to_owned());
    }
    first_non_empty_str(object, &["title", "question", "header"]).map(str::to_owned)
}

fn parse_session_projection_hints(value: &Value) -> ClientResult<SessionProjectionHints> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "session/list projections must be an object",
    ))?;
    let kind = match object.get("kind").and_then(Value::as_str) {
        Some("sequenced") => SessionProjectionHintsKind::Sequenced,
        Some("cached") => SessionProjectionHintsKind::Cached,
        _ => {
            return Err(ClientError::Protocol(
                "session/list projections had invalid kind",
            ));
        }
    };
    let as_of_seq = parse_session_seq_cursor(
        object.get("asOfSeq"),
        "session/list projections had invalid asOfSeq",
    )?;
    let values = parse_projection_values_map(
        object.get("values"),
        "session/list projections omitted values object",
    )?;
    Ok(SessionProjectionHints {
        kind,
        as_of_seq,
        values,
    })
}

fn parse_session_seq_cursor(value: Option<&Value>, error: &'static str) -> ClientResult<i64> {
    value
        .and_then(Value::as_i64)
        .filter(|seq| *seq >= -1)
        .ok_or(ClientError::Protocol(error))
}

fn parse_projection_values_map(
    value: Option<&Value>,
    error: &'static str,
) -> ClientResult<HashMap<String, Value>> {
    let object = value
        .and_then(Value::as_object)
        .ok_or(ClientError::Protocol(error))?;
    Ok(object
        .iter()
        .map(|(key, entry)| (key.clone(), entry.clone()))
        .collect())
}

fn parse_session_search(value: &Value) -> ClientResult<SessionSearchResult> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "session/search response must be an object",
    ))?;
    let items = object
        .get("items")
        .and_then(Value::as_array)
        .ok_or(ClientError::Protocol(
            "session/search response omitted items",
        ))?
        .iter()
        .map(|item| {
            if !item.is_object() {
                return Err(ClientError::Protocol(
                    "session/search item must be an object",
                ));
            }
            let session_id = required_string_with_message(
                item,
                "sessionId",
                "session/search item omitted sessionId",
            )?;
            let snippet = required_text(item, "snippet", "session/search item omitted snippet")?;
            Ok(SessionSearchHit {
                session_id,
                snippet,
            })
        })
        .collect::<ClientResult<Vec<_>>>()?;
    let has_more = object
        .get("hasMore")
        .and_then(Value::as_bool)
        .ok_or(ClientError::Protocol(
            "session/search response omitted hasMore",
        ))?;
    Ok(SessionSearchResult { items, has_more })
}

fn parse_session_fork(value: &Value) -> ClientResult<SessionForkResult> {
    let session_id = required_string_with_message(
        value,
        "sessionId",
        "session/fork response omitted sessionId",
    )?;
    Ok(SessionForkResult { session_id })
}

/// Parse a `{ asOfSeq, values }` projection baseline block inside `session/control`.
fn parse_session_projection_baseline(value: &Value) -> ClientResult<SessionProjectionBaseline> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "session projection baseline must be an object",
    ))?;
    let as_of_seq = parse_session_seq_cursor(
        object.get("asOfSeq"),
        "session projection baseline had invalid asOfSeq",
    )?;
    let values = parse_projection_values_map(
        object.get("values"),
        "session projection baseline omitted values",
    )?;
    Ok(SessionProjectionBaseline { as_of_seq, values })
}

fn parse_session_projections(value: &Value) -> ClientResult<Option<SessionProjections>> {
    if value.is_null() {
        return Ok(None);
    }
    let object = value.as_object().ok_or(ClientError::Protocol(
        "session/projections response must be an object or null",
    ))?;
    match object.get("kind").and_then(Value::as_str) {
        Some("sequenced") => {
            let as_of_seq = parse_session_seq_cursor(
                object.get("asOfSeq"),
                "session/projections had invalid asOfSeq",
            )?;
            let values = parse_projection_values_map(
                object.get("values"),
                "session/projections omitted values object",
            )?;
            Ok(Some(SessionProjections::Sequenced(
                SessionProjectionBaseline { as_of_seq, values },
            )))
        }
        Some("migration-required") => {
            let values = parse_projection_values_map(
                object.get("values"),
                "session/projections omitted values object",
            )?;
            Ok(Some(SessionProjections::MigrationRequired { values }))
        }
        _ => Err(ClientError::Protocol(
            "session/projections response had invalid kind",
        )),
    }
}

fn parse_observe_projections_ready(value: &Value) -> ClientResult<()> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "session/observeProjections opening frame must be an object",
    ))?;
    if object.get("type").and_then(Value::as_str) != Some("ready") {
        return Err(ClientError::Protocol(
            "session/observeProjections did not open with a ready frame",
        ));
    }
    Ok(())
}

fn parse_projection_changes(
    value: Option<&Value>,
    missing_changes: &'static str,
    invalid_item: &'static str,
    missing_key: &'static str,
    missing_val: &'static str,
) -> ClientResult<Vec<SessionProjectionChange>> {
    value
        .and_then(Value::as_array)
        .ok_or(ClientError::Protocol(missing_changes))?
        .iter()
        .map(|change| {
            let change_object = change
                .as_object()
                .ok_or(ClientError::Protocol(invalid_item))?;
            let key = required_string_with_message(change, "key", missing_key)?;
            let val = change_object
                .get("val")
                .cloned()
                .ok_or(ClientError::Protocol(missing_val))?;
            Ok(SessionProjectionChange { key, val })
        })
        .collect()
}

fn parse_session_projection_update(value: &Value) -> ClientResult<SessionProjectionUpdate> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "session/observeProjections frame must be an object",
    ))?;
    if object.get("type").and_then(Value::as_str) != Some("projection") {
        return Err(ClientError::Protocol(
            "session/observeProjections frame had unexpected type",
        ));
    }
    let seq = object
        .get("seq")
        .and_then(Value::as_i64)
        .filter(|seq| *seq >= 0)
        .ok_or(ClientError::Protocol(
            "session/observeProjections frame had invalid seq",
        ))?;
    let changes = parse_projection_changes(
        object.get("changes"),
        "session/observeProjections frame omitted changes array",
        "session/observeProjections change must be an object",
        "session/observeProjections change omitted key",
        "session/observeProjections change omitted val",
    )?;
    Ok(SessionProjectionUpdate { seq, changes })
}

fn parse_session_control_event(value: &Value) -> ClientResult<SessionControlEvent> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "session/control frame must be an object",
    ))?;
    match object.get("type").and_then(Value::as_str) {
        Some("baseline") => {
            let baseline_value =
                object
                    .get("value")
                    .and_then(Value::as_object)
                    .ok_or(ClientError::Protocol(
                        "session/control baseline omitted value object",
                    ))?;
            let raw_projections = baseline_value
                .get("projections")
                .and_then(Value::as_object)
                .ok_or(ClientError::Protocol(
                    "session/control baseline omitted projections map",
                ))?;
            let mut projections = HashMap::with_capacity(raw_projections.len());
            for (session_id, entry) in raw_projections {
                if session_id.is_empty() {
                    return Err(ClientError::Protocol(
                        "session/control baseline contained empty sessionId",
                    ));
                }
                projections.insert(
                    session_id.clone(),
                    parse_session_projection_baseline(entry)?,
                );
            }
            Ok(SessionControlEvent::Baseline { projections })
        }
        Some("projection") => {
            let session_id = required_string_with_message(
                value,
                "sessionId",
                "session/control projection omitted sessionId",
            )?;
            let seq = object
                .get("seq")
                .and_then(Value::as_i64)
                .filter(|seq| *seq >= 0)
                .ok_or(ClientError::Protocol(
                    "session/control projection had invalid seq",
                ))?;
            let changes = parse_projection_changes(
                object.get("changes"),
                "session/control projection omitted changes array",
                "session/control projection change must be an object",
                "session/control projection change omitted key",
                "session/control projection change omitted val",
            )?;
            Ok(SessionControlEvent::Projection {
                session_id,
                seq,
                changes,
            })
        }
        _ => Err(ClientError::Protocol(
            "session/control frame had unexpected type",
        )),
    }
}

fn parse_non_empty_string_array(
    value: Option<&Value>,
    missing_error: &'static str,
    item_error: &'static str,
) -> ClientResult<Vec<String>> {
    value
        .and_then(Value::as_array)
        .ok_or(ClientError::Protocol(missing_error))?
        .iter()
        .map(|entry| {
            entry
                .as_str()
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
                .ok_or(ClientError::Protocol(item_error))
        })
        .collect()
}

fn parse_workspace_record(value: &Value) -> ClientResult<WorkspaceRecord> {
    let object = value
        .as_object()
        .ok_or(ClientError::Protocol("workspace view must be an object"))?;
    let id =
        required_string_with_message(value, "workspaceId", "workspace view omitted workspaceId")?;
    let path = required_string_with_message(value, "path", "workspace view omitted path")?;
    let title = required_text(value, "title", "workspace view omitted title")?;
    let session_ids = parse_non_empty_string_array(
        object.get("sessionIds"),
        "workspace view omitted sessionIds",
        "workspace view contained an invalid sessionId",
    )?;
    let created_at =
        required_string_with_message(value, "createdAt", "workspace view omitted createdAt")?;
    let updated_at =
        required_string_with_message(value, "updatedAt", "workspace view omitted updatedAt")?;
    Ok(WorkspaceRecord {
        id,
        path,
        title,
        session_ids,
        created_at,
        updated_at,
    })
}

fn parse_workspace_snapshot(value: &Value) -> ClientResult<WorkspaceSnapshot> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "workspace snapshot must be an object",
    ))?;
    let items = object
        .get("items")
        .and_then(Value::as_array)
        .ok_or(ClientError::Protocol("workspace snapshot omitted items"))?
        .iter()
        .map(parse_workspace_record)
        .collect::<ClientResult<Vec<_>>>()?;
    let archived_session_ids = parse_non_empty_string_array(
        object.get("archivedSessionIds"),
        "workspace snapshot omitted archivedSessionIds",
        "workspace snapshot contained an invalid archivedSessionId",
    )?;
    let pinned_session_ids = parse_non_empty_string_array(
        object.get("pinnedSessionIds"),
        "workspace snapshot omitted pinnedSessionIds",
        "workspace snapshot contained an invalid pinnedSessionId",
    )?;
    Ok(WorkspaceSnapshot {
        items,
        archived_session_ids,
        pinned_session_ids,
    })
}

fn parse_workspace_follow_event(value: &Value) -> ClientResult<WorkspaceFollowEvent> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "workspace/follow frame must be an object",
    ))?;
    match object.get("type").and_then(Value::as_str) {
        Some("baseline") => Ok(WorkspaceFollowEvent::Baseline(parse_workspace_snapshot(
            object.get("value").ok_or(ClientError::Protocol(
                "workspace/follow baseline omitted value",
            ))?,
        )?)),
        Some("replace") => Ok(WorkspaceFollowEvent::Replace(parse_workspace_snapshot(
            object.get("value").ok_or(ClientError::Protocol(
                "workspace/follow replace omitted value",
            ))?,
        )?)),
        Some("upsert") => Ok(WorkspaceFollowEvent::Upsert(parse_workspace_record(
            object.get("workspace").ok_or(ClientError::Protocol(
                "workspace/follow upsert omitted workspace",
            ))?,
        )?)),
        Some("remove") => Ok(WorkspaceFollowEvent::Remove {
            workspace_id: required_string_with_message(
                value,
                "workspaceId",
                "workspace/follow remove omitted workspaceId",
            )?,
        }),
        Some("order") => Ok(WorkspaceFollowEvent::Order {
            workspace_ids: parse_non_empty_string_array(
                object.get("workspaceIds"),
                "workspace/follow order omitted workspaceIds",
                "workspace/follow order contained an invalid workspaceId",
            )?,
        }),
        Some("archived") => Ok(WorkspaceFollowEvent::Archived {
            archived_session_ids: parse_non_empty_string_array(
                object.get("archivedSessionIds"),
                "workspace/follow archived omitted archivedSessionIds",
                "workspace/follow archived contained an invalid sessionId",
            )?,
        }),
        Some("pinned") => Ok(WorkspaceFollowEvent::Pinned {
            pinned_session_ids: parse_non_empty_string_array(
                object.get("pinnedSessionIds"),
                "workspace/follow pinned omitted pinnedSessionIds",
                "workspace/follow pinned contained an invalid sessionId",
            )?,
        }),
        _ => Err(ClientError::Protocol(
            "workspace/follow frame had unexpected type",
        )),
    }
}

fn parse_project(value: &Value) -> ClientResult<Project> {
    let recent_session_ids = value
        .get("recentSessionIds")
        .and_then(Value::as_array)
        .ok_or(ClientError::Protocol(
            "project response omitted recentSessionIds",
        ))?
        .iter()
        .map(|id| {
            id.as_str()
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
                .ok_or(ClientError::Protocol(
                    "project response contained an invalid sessionId",
                ))
        })
        .collect::<ClientResult<Vec<_>>>()?;
    Ok(Project {
        project_id: required_string_with_message(
            value,
            "projectId",
            "project response omitted projectId",
        )?,
        path: required_string_with_message(value, "path", "project response omitted path")?,
        title: required_string_with_message(value, "title", "project response omitted title")?,
        recent_session_ids,
        has_more_sessions: value
            .get("hasMoreSessions")
            .and_then(Value::as_bool)
            .ok_or(ClientError::Protocol(
                "project response omitted hasMoreSessions",
            ))?,
    })
}

fn parse_ready_client_id(value: &Value) -> ClientResult<String> {
    if value.get("type").and_then(Value::as_str) != Some("ready") {
        return Err(ClientError::Protocol("$events did not open with ready"));
    }
    value
        .get("clientId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .ok_or(ClientError::Protocol("$events ready omitted clientId"))
}

fn parse_host_event(value: &Value, client_id: &str) -> ClientResult<HostEvent> {
    let kind = value
        .get("type")
        .and_then(Value::as_str)
        .ok_or(ClientError::Protocol("event frame omitted type"))?;
    match kind {
        "emit" => {
            let event = required_string(value, "event")?;
            match event.as_str() {
                "permission-presets/catalog-changed" => {
                    Ok(HostEvent::PermissionPresetsCatalogChanged)
                }
                "commands/change" => Ok(HostEvent::CommandsChanged),
                _ => Ok(HostEvent::Emit {
                    event,
                    args: value.get("args").cloned().unwrap_or(Value::Null),
                }),
            }
        }
        "waterfall" => {
            let event = required_string(value, "event")?;
            let event_id = required_string(value, "eventId")?;
            let agent_id = required_string(value, "agentId")?;
            let request = value
                .get("request")
                .filter(|request| request.is_object())
                .cloned()
                .ok_or(ClientError::Protocol("waterfall omitted request"))?;
            if event == "approval/request" {
                Ok(HostEvent::Approval(ApprovalRequest {
                    client_id: client_id.to_owned(),
                    event_id,
                    agent_id,
                    request,
                }))
            } else if event == "user-questions/request" {
                Ok(HostEvent::UserQuestion(parse_user_question_request(
                    client_id, event_id, agent_id, &request,
                )?))
            } else {
                Ok(HostEvent::Waterfall {
                    event,
                    event_id,
                    agent_id,
                    request,
                })
            }
        }
        "cancel" => Ok(HostEvent::Cancelled {
            event_id: required_string(value, "eventId")?,
        }),
        _ => Err(ClientError::Protocol("unknown event frame type")),
    }
}

fn parse_git_status_response(value: &Value) -> ClientResult<GitStatusResponse> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "git/status response must be an object",
    ))?;
    let status = required_text(value, "status", "git/status response omitted status")?;
    let repo_prefix = parse_optional_non_empty_string(
        object.get("repoPrefix"),
        "git/status response repoPrefix must be a string",
    )?
    .map(|prefix| prefix.trim_end_matches('/').to_owned())
    .filter(|prefix| !prefix.is_empty());
    Ok(GitStatusResponse {
        status,
        repo_prefix,
    })
}

fn parse_git_diff_file_response(value: &Value) -> ClientResult<GitDiffFileResponse> {
    let object = value
        .as_object()
        .ok_or(ClientError::Protocol("git/diff response must be an object"))?;
    let patch = required_text(value, "patch", "git/diff response omitted patch")?;
    let truncated = parse_optional_bool(
        object.get("truncated"),
        "git/diff response truncated must be a boolean",
    )?;
    let binary = parse_optional_bool(
        object.get("binary"),
        "git/diff response binary must be a boolean",
    )?;
    let untracked = parse_optional_bool(
        object.get("untracked"),
        "git/diff response untracked must be a boolean",
    )?;
    let total_bytes = parse_optional_u64(
        object.get("totalBytes"),
        "git/diff response totalBytes must be a non-negative integer",
    )?;
    let limit_bytes = parse_optional_u64(
        object.get("limitBytes"),
        "git/diff response limitBytes must be a non-negative integer",
    )?;
    Ok(GitDiffFileResponse {
        patch,
        truncated,
        binary,
        untracked,
        total_bytes,
        limit_bytes,
    })
}

fn parse_project_read_preview(
    value: &Value,
    requested_max_bytes: Option<usize>,
) -> ClientResult<ProjectReadPreview> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "project/read response must be an object",
    ))?;
    let content = required_text(value, "content", "project/read response omitted content")?;
    let truncated = parse_optional_bool(
        object.get("truncated"),
        "project/read response truncated must be a boolean",
    )?;
    let binary = parse_optional_bool(
        object.get("binary"),
        "project/read response binary must be a boolean",
    )?;
    let total_bytes = parse_optional_u64(
        object.get("totalBytes"),
        "project/read response totalBytes must be a non-negative integer",
    )?
    .unwrap_or_else(|| u64::try_from(content.len()).unwrap_or(u64::MAX));
    let limit_bytes = parse_optional_u64(
        object.get("limitBytes"),
        "project/read response limitBytes must be a non-negative integer",
    )?
    .unwrap_or_else(|| {
        requested_max_bytes
            .and_then(|limit| u64::try_from(limit).ok())
            .unwrap_or(total_bytes)
    });
    Ok(ProjectReadPreview {
        content,
        truncated,
        total_bytes,
        limit_bytes,
        binary,
    })
}

fn required_text(value: &Value, key: &str, message: &'static str) -> ClientResult<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or(ClientError::Protocol(message))
}

fn required_string(value: &Value, key: &str) -> ClientResult<String> {
    required_string_with_message(value, key, "event frame omitted a required string")
}

fn required_string_with_message(
    value: &Value,
    key: &str,
    message: &'static str,
) -> ClientResult<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or(ClientError::Protocol(message))
}

fn parse_user_question_request(
    client_id: &str,
    event_id: String,
    agent_id: String,
    request: &Value,
) -> ClientResult<UserQuestionRequest> {
    let raw_questions =
        request
            .get("questions")
            .and_then(Value::as_array)
            .ok_or(ClientError::Protocol(
                "user-questions/request omitted questions array",
            ))?;
    if raw_questions.is_empty() {
        return Err(ClientError::Protocol(
            "user-questions/request questions array must not be empty",
        ));
    }
    let mut seen_ids = HashSet::with_capacity(raw_questions.len());
    let mut questions = Vec::with_capacity(raw_questions.len());
    for raw_question in raw_questions {
        let item = parse_user_question_item(raw_question)?;
        if !seen_ids.insert(item.id.clone()) {
            return Err(ClientError::Protocol(
                "user-questions/request questions array contained duplicate id",
            ));
        }
        questions.push(item);
    }
    let wait = parse_optional_user_question_wait(request.get("wait"))?;
    Ok(UserQuestionRequest {
        client_id: client_id.to_owned(),
        event_id,
        agent_id,
        questions,
        wait,
    })
}

fn parse_user_question_item(value: &Value) -> ClientResult<UserQuestionItem> {
    if !value.is_object() {
        return Err(ClientError::Protocol(
            "user-questions/request item must be an object",
        ));
    }
    let id = required_string_with_message(value, "id", "user-questions/request item omitted id")?;
    let question = required_string_with_message(
        value,
        "question",
        "user-questions/request item omitted question",
    )?;
    let header = parse_optional_non_empty_string(
        value.get("header"),
        "user-questions/request item header must be a string",
    )?;
    let detail = match value.get("detail") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(_) => {
            return Err(ClientError::Protocol(
                "user-questions/request item detail must be a string",
            ));
        }
    };
    let options = match value.get("options") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .map(parse_user_question_option)
            .collect::<ClientResult<Vec<_>>>()?,
        Some(_) => {
            return Err(ClientError::Protocol(
                "user-questions/request item options must be an array",
            ));
        }
    };
    let multi_select = match value.get("multiSelect") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => {
            return Err(ClientError::Protocol(
                "user-questions/request item multiSelect must be a boolean",
            ));
        }
    };
    let intent = parse_optional_user_question_intent(value.get("intent"))?;
    Ok(UserQuestionItem {
        id,
        question,
        header,
        detail,
        options,
        multi_select,
        intent,
    })
}

fn parse_user_question_option(value: &Value) -> ClientResult<UserQuestionOption> {
    if !value.is_object() {
        return Err(ClientError::Protocol(
            "user-questions/request option must be an object",
        ));
    }
    let label = required_string_with_message(
        value,
        "label",
        "user-questions/request option omitted label",
    )?;
    let description = parse_optional_non_empty_string(
        value.get("description"),
        "user-questions/request option description must be a string",
    )?;
    Ok(UserQuestionOption { label, description })
}

fn parse_optional_user_question_intent(
    value: Option<&Value>,
) -> ClientResult<Option<UserQuestionIntent>> {
    let Some(value) = value.filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    if !value.is_object() {
        return Err(ClientError::Protocol(
            "user-questions/request intent must be an object",
        ));
    }
    let kind =
        required_string_with_message(value, "kind", "user-questions/request intent omitted kind")?;
    match kind.as_str() {
        "plan-review" => {
            let approve = required_string_with_message(
                value,
                "approve",
                "user-questions plan-review intent omitted approve",
            )?;
            let call_id = parse_optional_non_empty_string(
                value.get("callId"),
                "user-questions plan-review intent callId must be a string",
            )?;
            Ok(Some(UserQuestionIntent::PlanReview { approve, call_id }))
        }
        "approval" => {
            let approve = required_string_with_message(
                value,
                "approve",
                "user-questions approval intent omitted approve",
            )?;
            let reject = required_string_with_message(
                value,
                "reject",
                "user-questions approval intent omitted reject",
            )?;
            let always = parse_optional_non_empty_string(
                value.get("always"),
                "user-questions approval intent always must be a string",
            )?;
            // `subject.icon` is intentionally ignored so Metis never stores or fetches
            // remote icon URLs from untrusted protocol payloads.
            let subject_name = match value.get("subject") {
                None | Some(Value::Null) => None,
                Some(subject) if subject.is_object() => parse_optional_non_empty_string(
                    subject.get("name"),
                    "user-questions approval intent subject.name must be a string",
                )?,
                Some(_) => {
                    return Err(ClientError::Protocol(
                        "user-questions approval intent subject must be an object",
                    ));
                }
            };
            let (display_question, display_detail, display_approve) = match value.get("display") {
                None | Some(Value::Null) => (None, None, None),
                Some(display) if display.is_object() => (
                    parse_optional_localized_text(display.get("question"))?,
                    parse_optional_localized_text(display.get("detail"))?,
                    parse_optional_localized_text(display.get("approve"))?,
                ),
                Some(_) => {
                    return Err(ClientError::Protocol(
                        "user-questions approval intent display must be an object",
                    ));
                }
            };
            Ok(Some(UserQuestionIntent::Approval {
                approve,
                reject,
                always,
                subject_name,
                display_question,
                display_detail,
                display_approve,
            }))
        }
        _ => Ok(Some(UserQuestionIntent::Unknown(kind))),
    }
}

fn parse_optional_user_question_wait(
    value: Option<&Value>,
) -> ClientResult<Option<UserQuestionWait>> {
    let Some(value) = value.filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    if !value.is_object() {
        return Err(ClientError::Protocol(
            "user-questions/request wait must be an object",
        ));
    }
    let call_id = required_string_with_message(
        value,
        "callId",
        "user-questions/request wait omitted callId",
    )?;
    let timed = match value.get("timed") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(_) => {
            return Err(ClientError::Protocol(
                "user-questions/request wait.timed must be a boolean",
            ));
        }
    };
    Ok(Some(UserQuestionWait { call_id, timed }))
}

fn parse_optional_non_empty_string(
    value: Option<&Value>,
    error: &'static str,
) -> ClientResult<Option<String>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok((!text.is_empty()).then(|| text.clone())),
        Some(_) => Err(ClientError::Protocol(error)),
    }
}

fn parse_optional_localized_text(value: Option<&Value>) -> ClientResult<Option<String>> {
    let Some(value) = value.filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    if let Some(text) = value.as_str() {
        return Ok((!text.is_empty()).then(|| text.to_owned()));
    }
    let Some(map) = value.as_object() else {
        return Err(ClientError::Protocol(
            "user-questions approval display entry must be a string or locale map",
        ));
    };
    if let Some(en) = map
        .get("en")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        return Ok(Some(en.to_owned()));
    }
    Ok(map
        .values()
        .find_map(|entry| entry.as_str().filter(|text| !text.is_empty()))
        .map(str::to_owned))
}

fn job_list_args(session_id: &str) -> Value {
    json!({
        "request": {
            "sessionId": session_id,
        }
    })
}

fn job_follow_args(session_id: Option<&str>, job_id: &str, from: Option<u64>) -> Value {
    let mut request = serde_json::Map::new();
    request.insert("jobId".to_owned(), json!(job_id));
    if let Some(session_id) = session_id {
        request.insert("sessionId".to_owned(), json!(session_id));
    }
    if let Some(from) = from {
        request.insert("from".to_owned(), json!(from));
    }
    json!({ "request": Value::Object(request) })
}

fn job_kill_args(session_id: &str, job_id: &str) -> Value {
    json!({
        "request": {
            "sessionId": session_id,
            "jobId": job_id,
        }
    })
}

fn parse_optional_u64(value: Option<&Value>, error: &'static str) -> ClientResult<Option<u64>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value.as_u64().map(Some).ok_or(ClientError::Protocol(error)),
    }
}

fn parse_optional_string(
    value: Option<&Value>,
    error: &'static str,
) -> ClientResult<Option<String>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(ClientError::Protocol(error)),
    }
}

fn parse_optional_bool(value: Option<&Value>, error: &'static str) -> ClientResult<bool> {
    match value {
        None | Some(Value::Null) => Ok(false),
        Some(Value::Bool(flag)) => Ok(*flag),
        Some(_) => Err(ClientError::Protocol(error)),
    }
}

pub fn parse_job_status(status: &str) -> ClientResult<JobStatus> {
    match status {
        "running" => Ok(JobStatus::Running),
        "stopping" => Ok(JobStatus::Stopping),
        "completed" => Ok(JobStatus::Completed),
        "killed" => Ok(JobStatus::Killed),
        "failed" => Ok(JobStatus::Failed),
        _ => Err(ClientError::Protocol("unknown job status")),
    }
}

fn parse_job_output_meta(value: &Value) -> ClientResult<JobOutputMeta> {
    let object = value.as_object().ok_or(ClientError::Protocol(
        "job output metadata is not an object",
    ))?;
    let total = object
        .get("total")
        .and_then(Value::as_u64)
        .ok_or(ClientError::Protocol("job output metadata omitted total"))?;
    let earliest = object
        .get("earliest")
        .and_then(Value::as_u64)
        .ok_or(ClientError::Protocol(
            "job output metadata omitted earliest",
        ))?;
    let spill_paths = match object.get("spillPaths") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|entry| {
                entry
                    .as_str()
                    .map(str::to_owned)
                    .ok_or(ClientError::Protocol(
                        "job output spillPaths contained a non-string entry",
                    ))
            })
            .collect::<ClientResult<Vec<_>>>()?,
        Some(_) => {
            return Err(ClientError::Protocol(
                "job output spillPaths is not an array",
            ));
        }
    };
    Ok(JobOutputMeta {
        total,
        earliest,
        spill_paths,
    })
}

fn parse_job_view(value: &Value) -> ClientResult<JobView> {
    let object = value
        .as_object()
        .ok_or(ClientError::Protocol("job view is not an object"))?;
    let id = required_string_with_message(value, "id", "job view omitted id")?;
    let kind = required_string_with_message(value, "kind", "job view omitted kind")?;
    let label = required_string_with_message(value, "label", "job view omitted label")?;
    let owner = parse_optional_non_empty_string(object.get("owner"), "job view owner is not text")?;
    let output_limit_bytes = parse_optional_u64(
        object.get("outputLimitBytes"),
        "job view outputLimitBytes is not a non-negative integer",
    )?;
    let status = parse_job_status(
        object
            .get("status")
            .and_then(Value::as_str)
            .ok_or(ClientError::Protocol("job view omitted status"))?,
    )?;
    let progress = parse_optional_string(object.get("progress"), "job view progress is not text")?;
    let detail = parse_optional_string(object.get("detail"), "job view detail is not text")?;
    let started_at = object
        .get("startedAt")
        .and_then(Value::as_u64)
        .ok_or(ClientError::Protocol("job view omitted startedAt"))?;
    let finished_at = parse_optional_u64(
        object.get("finishedAt"),
        "job view finishedAt is not a non-negative integer",
    )?;
    let output = parse_job_output_meta(
        object
            .get("output")
            .ok_or(ClientError::Protocol("job view omitted output metadata"))?,
    )?;
    Ok(JobView {
        id,
        kind,
        label,
        owner,
        output_limit_bytes,
        status,
        progress,
        detail,
        started_at,
        finished_at,
        output,
    })
}

fn parse_job_list_frame(value: &Value) -> ClientResult<JobListFrame> {
    let object = value
        .as_object()
        .ok_or(ClientError::Protocol("job/list frame is not an object"))?;
    if object.get("type").and_then(Value::as_str) != Some("rows") {
        return Err(ClientError::Protocol("job/list frame had unexpected type"));
    }
    let jobs = object
        .get("jobs")
        .and_then(Value::as_array)
        .ok_or(ClientError::Protocol("job/list frame omitted jobs array"))?
        .iter()
        .map(parse_job_view)
        .collect::<ClientResult<Vec<_>>>()?;
    Ok(JobListFrame::Rows { jobs })
}

fn parse_job_chunk_channel(value: Option<&Value>) -> ClientResult<Option<JobChunkChannel>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(label)) => Ok(match label.as_str() {
            "stdout" => Some(JobChunkChannel::Stdout),
            "stderr" => Some(JobChunkChannel::Stderr),
            "log" => Some(JobChunkChannel::Log),
            // Per `@deepseek-ai/dsh-jobs/view`, consumers treat unrecognized
            // channel labels as absent rather than failing the output stream.
            _ => None,
        }),
        Some(_) => Err(ClientError::Protocol("job chunk channel is not text")),
    }
}

fn parse_job_chunk(value: &Value) -> ClientResult<JobChunk> {
    let object = value
        .as_object()
        .ok_or(ClientError::Protocol("job chunk is not an object"))?;
    let at = object
        .get("at")
        .and_then(Value::as_u64)
        .ok_or(ClientError::Protocol("job chunk omitted at offset"))?;
    let text = object
        .get("text")
        .and_then(Value::as_str)
        .ok_or(ClientError::Protocol("job chunk omitted text"))?
        .to_owned();
    let channel = parse_job_chunk_channel(object.get("channel"))?;
    let gap_before = parse_optional_bool(
        object.get("gapBefore"),
        "job chunk gapBefore is not a boolean",
    )?;
    Ok(JobChunk {
        at,
        text,
        channel,
        gap_before,
    })
}

fn parse_job_follow_frame(value: &Value) -> ClientResult<JobFollowFrame> {
    let object = value
        .as_object()
        .ok_or(ClientError::Protocol("job/follow frame is not an object"))?;
    match object.get("type").and_then(Value::as_str) {
        Some("opened") => {
            let job = parse_job_view(
                object
                    .get("job")
                    .ok_or(ClientError::Protocol("job/follow opened omitted job"))?,
            )?;
            let from = object
                .get("from")
                .and_then(Value::as_u64)
                .ok_or(ClientError::Protocol(
                    "job/follow opened omitted from offset",
                ))?;
            Ok(JobFollowFrame::Opened { job, from })
        }
        Some("output") => {
            let chunks = object
                .get("chunks")
                .and_then(Value::as_array)
                .ok_or(ClientError::Protocol("job/follow output omitted chunks"))?
                .iter()
                .map(parse_job_chunk)
                .collect::<ClientResult<Vec<_>>>()?;
            let next = object
                .get("next")
                .and_then(Value::as_u64)
                .ok_or(ClientError::Protocol(
                    "job/follow output omitted next offset",
                ))?;
            let lossy = parse_optional_bool(
                object.get("lossy"),
                "job/follow output lossy is not a boolean",
            )?;
            Ok(JobFollowFrame::Output {
                chunks,
                next,
                lossy,
            })
        }
        Some("status") => {
            let job = parse_job_view(
                object
                    .get("job")
                    .ok_or(ClientError::Protocol("job/follow status omitted job"))?,
            )?;
            Ok(JobFollowFrame::Status { job })
        }
        _ => Err(ClientError::Protocol(
            "job/follow frame had unexpected type",
        )),
    }
}

fn parse_job_kill_outcome(value: &Value) -> ClientResult<JobKillOutcome> {
    let outcome = value
        .as_object()
        .and_then(|object| object.get("outcome"))
        .and_then(Value::as_str)
        .ok_or(ClientError::Protocol("job/kill response omitted outcome"))?;
    match outcome {
        "requested" => Ok(JobKillOutcome::Requested),
        "already-finished" => Ok(JobKillOutcome::AlreadyFinished),
        _ => Err(ClientError::Protocol(
            "job/kill response carried unknown outcome",
        )),
    }
}

fn map_job_kill_result(result: ClientResult<Value>) -> ClientResult<JobKillOutcome> {
    match result {
        Ok(value) => parse_job_kill_outcome(&value),
        Err(ClientError::Remote { code, .. }) if code == "job/not-found" => {
            Ok(JobKillOutcome::NotFound)
        }
        Err(error) => Err(error),
    }
}

const STREAM_CAPACITY: usize = 64;

#[derive(Clone)]
enum StreamMessage {
    Item(Value),
    End,
    Failed(ClientError),
}

enum MuxCommand {
    Open {
        stream_id: String,
        endpoint: String,
        payload: Value,
    },
    Cancel(String),
    Close,
}

#[derive(Clone)]
struct StreamRoute {
    sender: mpsc::Sender<StreamMessage>,
    overflowed: Arc<AtomicBool>,
}

impl StreamRoute {
    fn new(sender: mpsc::Sender<StreamMessage>) -> Self {
        Self {
            sender,
            overflowed: Arc::new(AtomicBool::new(false)),
        }
    }
}

struct MuxShared {
    streams: Mutex<HashMap<String, StreamRoute>>,
    failure: Mutex<Option<ClientError>>,
    shutdown: watch::Sender<ClientError>,
}

impl MuxShared {
    fn new() -> Self {
        let (shutdown, _) = watch::channel(ClientError::ConnectionClosed);
        Self {
            streams: Mutex::new(HashMap::new()),
            failure: Mutex::new(None),
            shutdown,
        }
    }

    fn terminal_failure(&self) -> Option<ClientError> {
        self.failure
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    fn terminate(&self, error: ClientError) {
        {
            let mut failure = self
                .failure
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if failure.is_none() {
                *failure = Some(error);
            }
        }
        // Dropping senders preserves queued items; next() reports this failure after the drain.
        lock_streams(self).clear();
    }

    fn terminate_and_stop(&self, error: ClientError) {
        self.terminate(error.clone());
        self.shutdown.send_replace(error);
    }
}

fn cancel_or_stop(commands: &mpsc::Sender<MuxCommand>, shared: &MuxShared, stream_id: String) {
    match commands.try_send(MuxCommand::Cancel(stream_id)) {
        Ok(()) | Err(mpsc::error::TrySendError::Closed(_)) => {}
        Err(mpsc::error::TrySendError::Full(_)) => {
            shared.terminate_and_stop(ClientError::CommandQueueFull);
        }
    }
}

fn lock_streams(shared: &MuxShared) -> std::sync::MutexGuard<'_, HashMap<String, StreamRoute>> {
    shared
        .streams
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

struct OpenStreamGuard<'a> {
    commands: &'a mpsc::Sender<MuxCommand>,
    shared: &'a Arc<MuxShared>,
    stream_id: Option<String>,
    send_cancel: bool,
}

impl<'a> OpenStreamGuard<'a> {
    fn new(
        commands: &'a mpsc::Sender<MuxCommand>,
        shared: &'a Arc<MuxShared>,
        stream_id: String,
    ) -> Self {
        Self {
            commands,
            shared,
            stream_id: Some(stream_id),
            send_cancel: false,
        }
    }

    fn mark_open_sent(&mut self) {
        self.send_cancel = true;
    }

    fn disarm(&mut self) {
        self.stream_id = None;
    }
}

impl Drop for OpenStreamGuard<'_> {
    fn drop(&mut self) {
        if let Some(stream_id) = self.stream_id.take() {
            let removed = lock_streams(self.shared).remove(&stream_id).is_some();
            if self.send_cancel && removed {
                cancel_or_stop(self.commands, self.shared, stream_id);
            }
        }
    }
}

async fn open_mux_stream(
    commands: &mpsc::Sender<MuxCommand>,
    shared: &Arc<MuxShared>,
    next_id: &AtomicU64,
    config: DshClientConfig,
    endpoint: &str,
    args: Value,
) -> ClientResult<DshStream> {
    open_mux_stream_inner(commands, shared, next_id, config, endpoint, args, true).await
}

async fn open_mux_stream_without_opening_item(
    commands: &mpsc::Sender<MuxCommand>,
    shared: &Arc<MuxShared>,
    next_id: &AtomicU64,
    config: DshClientConfig,
    endpoint: &str,
    args: Value,
) -> ClientResult<DshStream> {
    open_mux_stream_inner(commands, shared, next_id, config, endpoint, args, false).await
}

async fn open_mux_stream_inner(
    commands: &mpsc::Sender<MuxCommand>,
    shared: &Arc<MuxShared>,
    next_id: &AtomicU64,
    config: DshClientConfig,
    endpoint: &str,
    args: Value,
    wait_for_opening: bool,
) -> ClientResult<DshStream> {
    let stream_id = next_wire_id(next_id, "stream");
    let (sender, mut receiver) = mpsc::channel(STREAM_CAPACITY);
    let route = StreamRoute::new(sender);
    let overflowed = Arc::clone(&route.overflowed);
    lock_streams(shared).insert(stream_id.clone(), route);
    let mut guard = OpenStreamGuard::new(commands, shared, stream_id.clone());
    // Cover a terminate racing between registration and this check.
    if let Some(error) = shared.terminal_failure() {
        return Err(error);
    }
    let command = MuxCommand::Open {
        stream_id: stream_id.clone(),
        endpoint: endpoint.to_owned(),
        payload: json!({ "args": args }),
    };
    let opened = timeout(config.stream_open_timeout, async {
        if commands.send(command).await.is_err() {
            return Err(shared
                .terminal_failure()
                .unwrap_or(ClientError::ConnectionClosed));
        }
        guard.mark_open_sent();
        if !wait_for_opening {
            return Ok(None);
        }
        match receiver.recv().await {
            Some(StreamMessage::Item(value)) => Ok(Some(value)),
            Some(StreamMessage::Failed(error)) => Err(error),
            Some(StreamMessage::End) => Err(ClientError::Protocol(
                "stream ended before its opening item",
            )),
            None if overflowed.load(Ordering::Acquire) => Err(ClientError::StreamOverflow),
            None => Err(shared
                .terminal_failure()
                .unwrap_or(ClientError::ConnectionClosed)),
        }
    })
    .await;
    let opening = match opened {
        Ok(Ok(value)) => value,
        Ok(Err(error)) => {
            return Err(error);
        }
        Err(_) => {
            return Err(ClientError::Timeout {
                operation: "stream opening",
                timeout: config.stream_open_timeout,
            });
        }
    };
    guard.disarm();
    Ok(DshStream {
        id: stream_id,
        opening,
        receiver,
        commands: commands.clone(),
        shared: Arc::clone(shared),
        overflowed,
        active: true,
    })
}

async fn run_mux(
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    mut commands: mpsc::Receiver<MuxCommand>,
    write_timeout: Duration,
    shared: Arc<MuxShared>,
    sensitive: Arc<Sensitive>,
) {
    let (mut writer, mut reader) = socket.split();
    let mut shutdown = shared.shutdown.subscribe();
    if let Some(error) = shared.terminal_failure() {
        commands.close();
        shared.terminate(error);
        return;
    }
    let failure = loop {
        tokio::select! {
            change = shutdown.changed() => {
                if change.is_ok() {
                    break Some(shutdown.borrow_and_update().clone());
                }
                break Some(ClientError::ConnectionClosed);
            }
            command = commands.recv() => {
                match command {
                    Some(MuxCommand::Open { stream_id, endpoint, payload }) => {
                        let text = json!({
                            "type": "open",
                            "streamId": stream_id,
                            "endpoint": endpoint,
                            "payload": payload,
                        }).to_string();
                        if let Err(error) = websocket_write(
                            writer.send(Message::Text(text.into())),
                            write_timeout,
                            "WebSocket write",
                        ).await {
                            break Some(error);
                        }
                    }
                    Some(MuxCommand::Cancel(stream_id)) => {
                        let text = json!({ "type": "cancel", "streamId": stream_id }).to_string();
                        if let Err(error) = websocket_write(
                            writer.send(Message::Text(text.into())),
                            write_timeout,
                            "WebSocket write",
                        ).await {
                            break Some(error);
                        }
                    }
                    Some(MuxCommand::Close) | None => {
                        let error = websocket_write(
                            writer.close(),
                            write_timeout,
                            "WebSocket close",
                        ).await.err();
                        break error;
                    }
                }
            }
            message = reader.next() => {
                match message {
                    Some(Ok(Message::Text(text))) => {
                        match route_server_frame(&text, &shared, &sensitive) {
                            Ok(Some(stream_id)) => {
                                let text = json!({ "type": "cancel", "streamId": stream_id }).to_string();
                                if let Err(error) = websocket_write(
                                    writer.send(Message::Text(text.into())),
                                    write_timeout,
                                    "WebSocket write",
                                ).await {
                                    break Some(error);
                                }
                            }
                            Ok(None) => {}
                            Err(error) => break Some(error),
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if let Err(error) = websocket_write(
                            writer.send(Message::Pong(payload)),
                            write_timeout,
                            "WebSocket write",
                        ).await {
                            break Some(error);
                        }
                    }

                    Some(Ok(Message::Close(_))) | None => break Some(ClientError::ConnectionClosed),
                    Some(Ok(Message::Binary(_))) => {
                        break Some(ClientError::Protocol("WebSocket received a binary frame"));
                    }
                    Some(Ok(_)) => {}
                    Some(Err(_)) => {
                        break Some(ClientError::Transport { operation: "WebSocket read" });
                    }
                }
            }
        }
    };
    commands.close();
    shared.terminate(failure.unwrap_or(ClientError::ConnectionClosed));
}

async fn websocket_write(
    write: impl std::future::Future<Output = Result<(), WebSocketError>>,
    write_timeout: Duration,
    operation: &'static str,
) -> ClientResult<()> {
    timeout(write_timeout, write)
        .await
        .map_err(|_| ClientError::Timeout {
            operation,
            timeout: write_timeout,
        })?
        .map_err(|_| ClientError::Transport { operation })
}

/// Route one frame. An overflow returns the affected stream id for a targeted cancel.
fn route_server_frame(
    text: &str,
    shared: &MuxShared,
    sensitive: &Sensitive,
) -> ClientResult<Option<String>> {
    let frame: Value = serde_json::from_str(text)
        .map_err(|_| ClientError::Protocol("WebSocket message is not valid JSON"))?;
    let stream_id = frame
        .get("streamId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or(ClientError::Protocol("stream frame omitted streamId"))?;
    match frame.get("type").and_then(Value::as_str) {
        Some("item") => {
            let route = lock_streams(shared).get(stream_id).cloned();
            if let Some(route) = route {
                let message =
                    StreamMessage::Item(frame.get("value").cloned().unwrap_or(Value::Null));
                if send_bounded(&route.sender, message).is_err() {
                    lock_streams(shared).remove(stream_id);
                    route.overflowed.store(true, Ordering::Release);
                    return Ok(Some(stream_id.to_owned()));
                }
            }
            Ok(None)
        }
        Some("end") => {
            let route = lock_streams(shared).remove(stream_id);
            if let Some(route) = route
                && send_bounded(&route.sender, StreamMessage::End).is_err()
            {
                route.overflowed.store(true, Ordering::Release);
            }
            Ok(None)
        }
        Some("error") => {
            let error = remote_failure(
                frame
                    .get("error")
                    .ok_or(ClientError::Protocol("stream error omitted error"))?,
                sensitive,
            )?;
            let route = lock_streams(shared).remove(stream_id);
            if let Some(route) = route
                && send_bounded(&route.sender, StreamMessage::Failed(error)).is_err()
            {
                route.overflowed.store(true, Ordering::Release);
            }
            Ok(None)
        }
        _ => Err(ClientError::Protocol("unknown stream frame type")),
    }
}

fn send_bounded(sender: &mpsc::Sender<StreamMessage>, message: StreamMessage) -> ClientResult<()> {
    match sender.try_send(message) {
        Err(mpsc::error::TrySendError::Full(_)) => Err(ClientError::StreamOverflow),
        // Cancellation/drop can race routing; closed streams need no further delivery.
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::connect_async;

    fn sensitive() -> Sensitive {
        Sensitive::new(&["secret-token", "dsh-auth=secret-cookie", "secret-cookie"])
    }

    async fn websocket_pair() -> (
        WebSocketStream<MaybeTlsStream<TcpStream>>,
        WebSocketStream<TcpStream>,
    ) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test WebSocket listener");
        let address = listener.local_addr().expect("read test listener address");
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.expect("accept test WebSocket");
            tokio_tungstenite::accept_async(socket)
                .await
                .expect("complete test WebSocket handshake")
        });
        let (client, _) = connect_async(format!("ws://{address}"))
            .await
            .expect("connect test WebSocket client");
        let server = server.await.expect("join test WebSocket server");
        (client, server)
    }

    #[test]
    fn request_envelope_and_prompt_retry_identity_are_stable() {
        let ids = AtomicU64::new(7);
        let first = next_wire_id(&ids, "rpc");
        let second = next_wire_id(&ids, "rpc");
        assert_eq!(
            (first.as_str(), second.as_str()),
            ("metis-rpc-7", "metis-rpc-8")
        );
        let args = prompt_args("session-1", "caller-request", "hello", PromptMode::Queue);
        assert_eq!(
            rpc_envelope(&first, "session/prompt", &args),
            json!({
                "type": "client-request",
                "rpcId": "metis-rpc-7",
                "method": "session/prompt",
                "payload": { "args": { "request": {
                    "requestId": "caller-request",
                    "sessionId": "session-1",
                    "mode": "queue",
                    "content": [{ "type": "text", "text": "hello" }],
                }}},
            })
        );
        assert_eq!(args["request"]["requestId"], "caller-request");
        assert_eq!(second, "metis-rpc-8");
    }

    #[test]
    fn response_envelope_checks_correlation_and_remote_failure() {
        let secrets = sensitive();
        let value = parse_rpc_response(
            br#"{"type":"server-response","rpcId":"rpc-1","result":{"ok":true,"value":{"accepted":true}}}"#,
            "rpc-1",
            &secrets,
        )
        .expect("valid response");
        assert_eq!(value, json!({ "accepted": true }));

        let mismatch = parse_rpc_response(
            br#"{"type":"server-response","rpcId":"other","result":{"ok":true,"value":null}}"#,
            "rpc-1",
            &secrets,
        );
        assert_eq!(
            mismatch,
            Err(ClientError::Protocol("RPC response correlation mismatch"))
        );

        let failure = parse_rpc_response(
            br#"{"type":"server-response","rpcId":"rpc-1","result":{"ok":false,"error":{"code":"test/failure","message":"token secret-token","details":{"cookie":"secret-cookie"}}}}"#,
            "rpc-1",
            &secrets,
        );
        let failure = failure.unwrap_err();
        let rendered = format!("{failure:?} {failure}");
        assert!(!rendered.contains("secret-token"));
        assert!(!rendered.contains("secret-cookie"));
        assert!(rendered.contains("test/failure"));
    }

    #[tokio::test]
    async fn rpc_response_body_enforces_streamed_byte_limit() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind test HTTP listener");
        let address = listener.local_addr().expect("read test HTTP address");
        let server = std::thread::spawn(move || {
            use std::io::{Read as _, Write as _};

            let (mut socket, _) = listener.accept().expect("accept test HTTP request");
            let mut request = [0_u8; 1024];
            let _ = socket.read(&mut request);
            let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n");
            let chunk = vec![b'x'; 8192];
            for _ in 0..=MAX_RPC_RESPONSE_BYTES / chunk.len() {
                if socket.write_all(&chunk).is_err() {
                    break;
                }
            }
        });
        let response = reqwest::get(format!("http://{address}/"))
            .await
            .expect("read oversized test response");
        let error = read_rpc_body(response).await.unwrap_err();
        assert_eq!(
            error,
            ClientError::ResponseTooLarge {
                operation: "RPC response",
                limit: MAX_RPC_RESPONSE_BYTES,
            }
        );
        server.join().expect("test HTTP server must finish");
    }

    #[test]
    fn project_response_parses_metadata_and_sessions() {
        let project = parse_project(&json!({
            "projectId": "project-1",
            "path": "/workspace/project",
            "title": "Project",
            "recentSessionIds": ["session-1", "session-2"],
            "hasMoreSessions": false,
        }))
        .expect("valid project response");
        assert_eq!(
            project,
            Project {
                project_id: "project-1".into(),
                path: "/workspace/project".into(),
                title: "Project".into(),
                recent_session_ids: vec!["session-1".into(), "session-2".into()],
                has_more_sessions: false,
            }
        );
    }

    #[test]
    fn project_response_rejects_empty_strings_and_invalid_session_ids() {
        let empty_id = json!({
            "projectId": "",
            "path": "/workspace/project",
            "title": "Project",
            "recentSessionIds": [],
            "hasMoreSessions": false,
        });
        assert_eq!(
            parse_project(&empty_id),
            Err(ClientError::Protocol("project response omitted projectId"))
        );

        let invalid_session = json!({
            "projectId": "project-1",
            "path": "/workspace/project",
            "title": "Project",
            "recentSessionIds": ["session-1", 7],
            "hasMoreSessions": false,
        });
        assert_eq!(
            parse_project(&invalid_session),
            Err(ClientError::Protocol(
                "project response contained an invalid sessionId"
            ))
        );
    }

    #[test]
    fn approval_result_uses_host_correlation_and_supported_outcomes() {
        let approval = ApprovalRequest {
            client_id: "client-1".into(),
            event_id: "event-1".into(),
            agent_id: "agent-1".into(),
            request: json!({ "toolName": "shell" }),
        };
        assert_eq!(
            approval_args(&approval, ApprovalOutcome::AllowedOnce),
            json!({
                "clientId": "client-1",
                "eventId": "event-1",
                "outcome": { "kind": "result", "value": "allowed-once" },
            })
        );
        assert_eq!(
            approval_args(&approval, ApprovalOutcome::Rejected)["outcome"]["value"],
            "rejected"
        );
    }

    #[test]
    fn event_ready_approval_and_cancel_are_parsed() {
        assert_eq!(
            parse_ready_client_id(&json!({ "type": "ready", "clientId": "client-1" })).unwrap(),
            "client-1"
        );
        let event = parse_host_event(
            &json!({
                "type": "waterfall",
                "event": "approval/request",
                "eventId": "event-1",
                "agentId": "agent-1",
                "request": { "toolName": "shell", "reason": "test" },
            }),
            "client-1",
        )
        .unwrap();
        assert_eq!(
            event,
            HostEvent::Approval(ApprovalRequest {
                client_id: "client-1".into(),
                event_id: "event-1".into(),
                agent_id: "agent-1".into(),
                request: json!({ "toolName": "shell", "reason": "test" }),
            })
        );
        let waterfall = parse_host_event(
            &json!({
                "type": "waterfall",
                "event": "custom/waterfall",
                "eventId": "event-2",
                "agentId": "agent-2",
                "request": { "question": "continue?" },
            }),
            "client-1",
        )
        .unwrap();
        assert!(matches!(
            waterfall,
            HostEvent::Waterfall { agent_id, .. } if agent_id == "agent-2"
        ));
        let empty_agent = parse_host_event(
            &json!({
                "type": "waterfall",
                "event": "approval/request",
                "eventId": "event-3",
                "agentId": "",
                "request": {},
            }),
            "client-1",
        );
        assert_eq!(
            empty_agent,
            Err(ClientError::Protocol(
                "event frame omitted a required string"
            ))
        );
        assert_eq!(
            parse_host_event(
                &json!({ "type": "cancel", "eventId": "event-1" }),
                "client-1"
            )
            .unwrap(),
            HostEvent::Cancelled {
                event_id: "event-1".into()
            }
        );
    }

    #[test]
    fn mux_frames_route_items_terminal_errors_and_late_frames() {
        let shared = MuxShared::new();
        let (sender, mut receiver) = mpsc::channel(STREAM_CAPACITY);
        lock_streams(&shared).insert("stream-1".into(), StreamRoute::new(sender));
        route_server_frame(
            r#"{"type":"item","streamId":"stream-1","value":{"type":"snapshot"}}"#,
            &shared,
            &sensitive(),
        )
        .unwrap();
        assert!(matches!(
            receiver.try_recv(),
            Ok(StreamMessage::Item(value)) if value["type"] == "snapshot"
        ));
        route_server_frame(
            r#"{"type":"error","streamId":"stream-1","error":{"code":"test/error","message":"failed","details":{}}}"#,
            &shared,
            &sensitive(),
        )
        .unwrap();
        assert!(matches!(
            receiver.try_recv(),
            Ok(StreamMessage::Failed(ClientError::Remote { code, .. })) if code == "test/error"
        ));
        assert!(!lock_streams(&shared).contains_key("stream-1"));
        route_server_frame(
            r#"{"type":"end","streamId":"stream-1"}"#,
            &shared,
            &sensitive(),
        )
        .expect("late frames are harmless");
    }

    #[test]
    fn stream_cancel_unregisters_sends_cancel_and_ignores_late_frames() {
        let shared = Arc::new(MuxShared::new());
        let (sender, receiver) = mpsc::channel(STREAM_CAPACITY);
        let route = StreamRoute::new(sender);
        let overflowed = Arc::clone(&route.overflowed);
        lock_streams(&shared).insert("stream-1".into(), route);
        let (commands, mut command_receiver) = mpsc::channel(MUX_COMMAND_CAPACITY);
        let mut stream = DshStream {
            id: "stream-1".into(),
            opening: None,
            receiver,
            commands,
            shared: Arc::clone(&shared),
            overflowed,
            active: true,
        };

        stream.cancel();
        assert!(!lock_streams(&shared).contains_key("stream-1"));
        assert!(matches!(
            command_receiver.try_recv(),
            Ok(MuxCommand::Cancel(stream_id)) if stream_id == "stream-1"
        ));
        route_server_frame(
            r#"{"type":"item","streamId":"stream-1","value":"late"}"#,
            &shared,
            &sensitive(),
        )
        .unwrap();
        route_server_frame(
            r#"{"type":"end","streamId":"stream-1"}"#,
            &shared,
            &sensitive(),
        )
        .unwrap();
        assert!(matches!(
            stream.receiver.try_recv(),
            Err(mpsc::error::TryRecvError::Disconnected)
        ));
    }

    #[tokio::test]
    async fn stream_overflow_isolated_and_survives_queued_items() {
        let shared = Arc::new(MuxShared::new());
        let (sender, receiver) = mpsc::channel(STREAM_CAPACITY);
        let route = StreamRoute::new(sender);
        let overflowed = Arc::clone(&route.overflowed);
        lock_streams(&shared).insert("stream-1".into(), route);
        let (other_sender, mut other_receiver) = mpsc::channel(STREAM_CAPACITY);
        lock_streams(&shared).insert("stream-2".into(), StreamRoute::new(other_sender));
        let (commands, _command_receiver) = mpsc::channel(MUX_COMMAND_CAPACITY);
        let mut stream = DshStream {
            id: "stream-1".into(),
            opening: None,
            receiver,
            commands,
            shared: Arc::clone(&shared),
            overflowed,
            active: true,
        };
        for _ in 0..STREAM_CAPACITY {
            route_server_frame(
                r#"{"type":"item","streamId":"stream-1","value":0}"#,
                &shared,
                &sensitive(),
            )
            .unwrap();
        }
        let cancel = route_server_frame(
            r#"{"type":"item","streamId":"stream-1","value":1}"#,
            &shared,
            &sensitive(),
        )
        .unwrap();
        assert_eq!(cancel, Some("stream-1".to_owned()));
        assert_eq!(shared.terminal_failure(), None);
        assert!(!lock_streams(&shared).contains_key("stream-1"));

        route_server_frame(
            r#"{"type":"item","streamId":"stream-2","value":2}"#,
            &shared,
            &sensitive(),
        )
        .unwrap();
        assert!(matches!(
            other_receiver.try_recv(),
            Ok(StreamMessage::Item(value)) if value == 2
        ));

        let terminal = timeout(Duration::from_secs(1), async {
            for _ in 0..STREAM_CAPACITY {
                assert!(matches!(stream.next().await, Ok(Some(_))));
            }
            stream.next().await
        })
        .await
        .expect("overflow delivery must not wait for queue capacity");
        assert!(matches!(terminal, Err(ClientError::StreamOverflow)));
    }

    #[tokio::test]
    async fn mux_eof_terminates_registered_streams() {
        let (socket, server) = websocket_pair().await;
        let shared = Arc::new(MuxShared::new());
        let (commands, command_receiver) = mpsc::channel(MUX_COMMAND_CAPACITY);
        let task = tokio::spawn(run_mux(
            socket,
            command_receiver,
            Duration::from_secs(1),
            Arc::clone(&shared),
            Arc::new(sensitive()),
        ));
        let (sender, mut receiver) = mpsc::channel(STREAM_CAPACITY);
        lock_streams(&shared).insert("stream-1".into(), StreamRoute::new(sender));

        drop(server);
        let closed = timeout(Duration::from_secs(1), receiver.recv())
            .await
            .expect("EOF must close downstream receivers");
        assert!(closed.is_none());
        assert!(shared.terminal_failure().is_some());
        drop(commands);
        task.await.expect("mux task must finish after EOF");
    }

    #[tokio::test]
    async fn stream_open_timeout_sends_targeted_cancel() {
        let (socket, mut server) = websocket_pair().await;
        let shared = Arc::new(MuxShared::new());
        let (commands, command_receiver) = mpsc::channel(MUX_COMMAND_CAPACITY);
        let task = tokio::spawn(run_mux(
            socket,
            command_receiver,
            Duration::from_secs(1),
            Arc::clone(&shared),
            Arc::new(sensitive()),
        ));
        let config = DshClientConfig {
            request_timeout: Duration::from_secs(1),
            stream_open_timeout: Duration::from_millis(20),
        };
        let opened = open_mux_stream(
            &commands,
            &shared,
            &AtomicU64::new(0),
            config,
            "session/follow",
            json!({}),
        )
        .await;
        assert!(matches!(
            opened,
            Err(ClientError::Timeout {
                operation: "stream opening",
                ..
            })
        ));

        let open = timeout(Duration::from_secs(1), server.next())
            .await
            .expect("read open frame")
            .expect("open frame precedes stream end")
            .expect("valid open frame");
        let Message::Text(open) = open else {
            panic!("open must be a text frame");
        };
        let open: Value = serde_json::from_str(&open).expect("open frame is JSON");
        let cancel = timeout(Duration::from_secs(1), server.next())
            .await
            .expect("opening timeout must send cancel")
            .expect("cancel frame precedes stream end")
            .expect("valid cancel frame");
        let Message::Text(cancel) = cancel else {
            panic!("cancel must be a text frame");
        };
        let cancel: Value = serde_json::from_str(&cancel).expect("cancel frame is JSON");
        assert_eq!(open["type"], "open");
        assert_eq!(cancel["type"], "cancel");
        assert_eq!(cancel["streamId"], open["streamId"]);

        drop(commands);
        timeout(Duration::from_secs(1), task)
            .await
            .expect("mux shutdown")
            .expect("mux task must finish");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn saturated_command_queue_stops_mux_instead_of_dropping_cancel() {
        let (socket, server) = websocket_pair().await;
        let (commands, command_receiver) = mpsc::channel(MUX_COMMAND_CAPACITY);
        for _ in 0..MUX_COMMAND_CAPACITY {
            commands
                .try_send(MuxCommand::Cancel("occupied".into()))
                .expect("fill test command queue");
        }
        let shared = Arc::new(MuxShared::new());
        let (sender, receiver) = mpsc::channel(STREAM_CAPACITY);
        let route = StreamRoute::new(sender);
        let overflowed = Arc::clone(&route.overflowed);
        lock_streams(&shared).insert("stream-1".into(), route);
        let mut stream = DshStream {
            id: "stream-1".into(),
            opening: None,
            receiver,
            commands,
            shared: Arc::clone(&shared),
            overflowed,
            active: true,
        };
        let task = tokio::spawn(run_mux(
            socket,
            command_receiver,
            Duration::from_secs(1),
            Arc::clone(&shared),
            Arc::new(sensitive()),
        ));

        stream.cancel();
        assert_eq!(
            shared.terminal_failure(),
            Some(ClientError::CommandQueueFull)
        );
        timeout(Duration::from_secs(1), task)
            .await
            .expect("saturated mux must stop")
            .expect("mux task must finish");
        drop(server);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn saturated_running_mux_stops_on_cancel() {
        let (socket, mut server) = websocket_pair().await;
        let (commands, command_receiver) = mpsc::channel(MUX_COMMAND_CAPACITY);
        let shared = Arc::new(MuxShared::new());
        let (sender, receiver) = mpsc::channel(STREAM_CAPACITY);
        let route = StreamRoute::new(sender);
        let overflowed = Arc::clone(&route.overflowed);
        lock_streams(&shared).insert("stream-1".into(), route);
        let mut stream = DshStream {
            id: "stream-1".into(),
            opening: None,
            receiver,
            commands: commands.clone(),
            shared: Arc::clone(&shared),
            overflowed,
            active: true,
        };
        let task = tokio::spawn(run_mux(
            socket,
            command_receiver,
            Duration::from_secs(1),
            Arc::clone(&shared),
            Arc::new(sensitive()),
        ));
        commands
            .send(MuxCommand::Cancel("warmup".into()))
            .await
            .expect("send warmup cancel");
        timeout(Duration::from_secs(1), server.next())
            .await
            .expect("mux must enter its event loop")
            .expect("warmup cancel frame")
            .expect("valid warmup frame");
        for _ in 0..MUX_COMMAND_CAPACITY {
            commands
                .try_send(MuxCommand::Cancel("occupied".into()))
                .expect("fill running mux command queue");
        }

        stream.cancel();
        assert_eq!(
            shared.terminal_failure(),
            Some(ClientError::CommandQueueFull)
        );
        timeout(Duration::from_secs(1), task)
            .await
            .expect("watch must stop a running saturated mux")
            .expect("mux task must finish");
        drop(server);
    }

    #[tokio::test]
    async fn websocket_write_uses_bounded_timeout() {
        let error = websocket_write(
            std::future::pending::<Result<(), WebSocketError>>(),
            Duration::from_millis(1),
            "WebSocket write",
        )
        .await
        .unwrap_err();
        assert!(matches!(
            error,
            ClientError::Timeout {
                operation: "WebSocket write",
                ..
            }
        ));
    }

    #[tokio::test]
    async fn authentication_rejects_non_loopback_urls_before_network() {
        for url in [
            "http://example.com/connect?token=secret",
            "http://0.0.0.0/connect?token=secret",
        ] {
            let error = authenticate(url, DshClientConfig::default())
                .await
                .err()
                .expect("non-loopback URL must be rejected");
            assert_eq!(error, ClientError::InvalidAuthUrl);
        }
    }

    #[test]
    fn cookie_debug_is_redacted() {
        let rendered = format!("{:?}", Cookie("name=secret".into()));
        assert!(!rendered.contains("secret"));
    }

    #[test]
    fn host_security_remote_failure_redacts_echoed_tokens_headers_and_api_keys() {
        let secrets = sensitive();
        let echoed_key = "sk-metisRemoteEchoSecret987654321";
        let echoed_bearer = "remoteBearerSecret987654321";
        let echoed_cookie = "remoteCookieSecret987654321";
        let echoed_launch = "remoteLaunchToken987654321";
        let echoed_env = "remoteEnvApiKey987654321";
        let response = json!({
            "type": "server-response",
            "rpcId": "rpc-sec",
            "result": {
                "ok": false,
                "error": {
                    "code": format!("provider/error/{echoed_key}"),
                    "message": format!(
                        "failed with Authorization: Bearer {echoed_bearer}, Cookie: dsh={echoed_cookie}, http://127.0.0.1:9999/connect?token={echoed_launch}"
                    ),
                    "details": {
                        "hint": format!("OPENAI_API_KEY={echoed_env}"),
                        "key": echoed_key
                    }
                }
            }
        });
        let failure = parse_rpc_response(
            &serde_json::to_vec(&response).expect("serialize remote error"),
            "rpc-sec",
            &secrets,
        )
        .unwrap_err();
        let rendered = format!("{failure:?} {failure}");
        for secret in [
            echoed_key,
            echoed_bearer,
            echoed_cookie,
            echoed_launch,
            echoed_env,
        ] {
            assert!(
                !rendered.contains(secret),
                "remote error leaked `{secret}`: {rendered}"
            );
        }
        assert!(rendered.contains("[redacted]"), "{rendered}");
    }

    #[test]
    fn host_security_remote_failure_redacts_structured_json_sensitive_keys() {
        let secrets = sensitive();
        let opaque_token = "raw-opaque-value";
        let opaque_api_key = "opaque-key-123";
        let opaque_cookie = "dsh_session=abc";
        let opaque_nested_secret = "nested-opaque-secret-456";
        let opaque_header_key = "header-opaque-key-789";
        let response = json!({
            "type": "server-response",
            "rpcId": "rpc-sec-keys",
            "result": {
                "ok": false,
                "error": {
                    "code": "provider/error",
                    "message": "request failed",
                    "details": {
                        "token": opaque_token,
                        "api_key": opaque_api_key,
                        "cookie": opaque_cookie,
                        "headers": {
                            "X-API-Key": opaque_header_key,
                            "Authorization": "opaque-auth-header"
                        },
                        "client_secret": {
                            "raw": opaque_nested_secret,
                            "attempt": 42
                        },
                        "safeField": "keep-visible"
                    }
                }
            }
        });
        let failure = parse_rpc_response(
            &serde_json::to_vec(&response).expect("serialize remote error"),
            "rpc-sec-keys",
            &secrets,
        )
        .unwrap_err();
        let ClientError::Remote { details, .. } = &failure else {
            panic!("expected remote error: {failure:?}");
        };
        assert_eq!(details["token"], json!("[redacted]"));
        assert_eq!(details["api_key"], json!("[redacted]"));
        assert_eq!(details["cookie"], json!("[redacted]"));
        assert_eq!(details["headers"]["X-API-Key"], json!("[redacted]"));
        assert_eq!(details["headers"]["Authorization"], json!("[redacted]"));
        assert_eq!(details["client_secret"]["raw"], json!("[redacted]"));
        assert_eq!(details["client_secret"]["attempt"], json!("[redacted]"));
        assert_eq!(details["safeField"], json!("keep-visible"));

        let rendered = format!("{failure:?} {failure}");
        for secret in [
            opaque_token,
            opaque_api_key,
            opaque_cookie,
            opaque_nested_secret,
            opaque_header_key,
            "opaque-auth-header",
        ] {
            assert!(
                !rendered.contains(secret),
                "structured remote error leaked `{secret}`: {rendered}"
            );
        }
    }

    #[test]
    fn provider_config_model_discovery_request_debug_redacts_api_key() {
        let secret = "opaque-discovery-key-987654321";
        let request = ModelDiscoveryRequest {
            provider: Some("acme-gateway".to_owned()),
            base_url: Some("https://gateway.acme.example/v1".to_owned()),
            api: Some("0p3n41-completions".to_owned()),
            api_key: Some(secret.to_owned()),
        };
        let rendered = format!("{request:?}");
        assert!(
            !rendered.contains(secret),
            "Debug leaked api_key: {rendered}"
        );
        assert!(rendered.contains("[redacted]"), "{rendered}");
    }

    #[test]
    fn provider_config_parse_settings_description_and_namespace() {
        let payload = json!({
            "writable": true,
            "hasDocument": true,
            "namespaces": [
                {
                    "ns": "llm-pi-ai",
                    "autoGenerate": false,
                    "schema": { "type": "object" },
                    "value": { "providers": {} },
                    "base": { "providers": {} },
                    "user": { "providers": { "acme": {} } },
                    "revision": 3
                },
                {
                    "ns": "agent-default-model",
                    "autoGenerate": true,
                    "schema": { "type": "object" },
                    "value": null,
                    "revision": 1
                }
            ]
        });

        let parsed = parse_settings_description(&payload).expect("valid settings description");
        assert!(parsed.writable);
        assert!(parsed.has_document);
        assert_eq!(parsed.namespaces.len(), 2);
        assert_eq!(parsed.namespaces[0].ns, "llm-pi-ai");
        assert!(!parsed.namespaces[0].auto_generate);
        assert_eq!(parsed.namespaces[0].schema, json!({ "type": "object" }));
        assert_eq!(parsed.namespaces[0].value, json!({ "providers": {} }));
        assert_eq!(parsed.namespaces[0].base, Some(json!({ "providers": {} })));
        assert_eq!(
            parsed.namespaces[0].user,
            Some(json!({ "providers": { "acme": {} } }))
        );
        assert_eq!(parsed.namespaces[0].revision, 3);

        assert_eq!(parsed.namespaces[1].ns, "agent-default-model");
        assert!(parsed.namespaces[1].auto_generate);
        assert_eq!(parsed.namespaces[1].value, Value::Null);
        assert_eq!(parsed.namespaces[1].base, None);
        assert_eq!(parsed.namespaces[1].user, None);
        assert_eq!(parsed.namespaces[1].revision, 1);

        for missing_desc_case in [
            json!("not-an-object"),
            json!({ "hasDocument": true, "namespaces": [] }),
            json!({ "writable": true, "namespaces": [] }),
            json!({ "writable": true, "hasDocument": true }),
        ] {
            let err = parse_settings_description(&missing_desc_case).unwrap_err();
            assert!(
                matches!(err, ClientError::Protocol(_)),
                "expected protocol error for {missing_desc_case}, got {err:?}"
            );
        }

        for missing_ns_case in [
            json!("not-an-object"),
            json!({ "autoGenerate": false, "schema": {}, "value": null, "revision": 1 }),
            json!({ "ns": "llm-pi-ai", "schema": {}, "value": null, "revision": 1 }),
            json!({ "ns": "llm-pi-ai", "autoGenerate": false, "value": null, "revision": 1 }),
            json!({ "ns": "llm-pi-ai", "autoGenerate": false, "schema": {}, "revision": 1 }),
            json!({ "ns": "llm-pi-ai", "autoGenerate": false, "schema": {}, "value": null }),
        ] {
            let err = parse_settings_namespace(&missing_ns_case).unwrap_err();
            assert!(
                matches!(err, ClientError::Protocol(_)),
                "expected protocol error for {missing_ns_case}, got {err:?}"
            );
        }
    }

    #[test]
    fn provider_config_parse_discovered_models() {
        let payload = json!([
            {
                "id": "stub-discovered-model",
                "name": "Stub Discovered Model",
                "contextWindow": 131_072,
                "maxTokens": 16_384
            },
            {
                "id": "minimal-model"
            }
        ]);
        let parsed = parse_discovered_models(&payload).expect("valid discovered models");
        assert_eq!(
            parsed,
            vec![
                DiscoveredModel {
                    id: "stub-discovered-model".to_owned(),
                    name: Some("Stub Discovered Model".to_owned()),
                    context_window: Some(131_072),
                    max_tokens: Some(16_384),
                },
                DiscoveredModel {
                    id: "minimal-model".to_owned(),
                    name: None,
                    context_window: None,
                    max_tokens: None,
                },
            ]
        );

        for malformed in [
            json!({ "data": [] }),
            json!(["not-an-object"]),
            json!([{}]),
            json!([{ "id": "ok", "name": 42 }]),
            json!([{ "id": "ok", "contextWindow": "128k" }]),
            json!([{ "id": "ok", "maxTokens": -1 }]),
        ] {
            let err = parse_discovered_models(&malformed).unwrap_err();
            assert!(
                matches!(err, ClientError::Protocol(_)),
                "expected protocol error for {malformed}, got {err:?}"
            );
        }
    }

    #[test]
    fn provider_config_extra_secrets_redact_non_sk_keys_in_remote_errors() {
        let gemini_key = "AIzaSyMetisUnitTestSecret0123456789";
        let opaque_key = "custom-provider-secret-value-xyz";
        let secrets = sensitive().with_extra(&[gemini_key, opaque_key, ""]);
        let response = json!({
            "type": "server-response",
            "rpcId": "rpc-extra-sec",
            "result": {
                "ok": false,
                "error": {
                    "code": format!("llm/discovery-failed/{opaque_key}"),
                    "message": format!("upstream rejected {gemini_key} and {opaque_key}"),
                    "details": {
                        "endpoint": format!("https://generativelanguage.googleapis.com/v1beta/models?x={gemini_key}"),
                        "diagnostic": format!("echoed {opaque_key}"),
                        "keep": "visible-context"
                    }
                }
            }
        });

        let failure = parse_rpc_response(
            &serde_json::to_vec(&response).expect("serialize remote error"),
            "rpc-extra-sec",
            &secrets,
        )
        .unwrap_err();
        let ClientError::Remote {
            code,
            message,
            details,
        } = &failure
        else {
            panic!("expected remote error: {failure:?}");
        };
        assert_eq!(code, "llm/discovery-failed/[redacted]");
        assert_eq!(message, "upstream rejected [redacted] and [redacted]");
        assert_eq!(details["diagnostic"], json!("echoed [redacted]"));
        assert_eq!(details["keep"], json!("visible-context"));

        let rendered = format!("{failure:?} {failure}");
        for secret in [gemini_key, opaque_key] {
            assert!(
                !rendered.contains(secret),
                "remote error leaked `{secret}`: {rendered}"
            );
        }
    }

    #[test]
    fn provider_config_settings_path_op_unset_serialization() {
        let args = encode_settings_mutate_args(
            "llm-pi-ai",
            &[
                SettingsPathOp::Set {
                    path: vec!["providers".to_owned(), "acme".to_owned()],
                    value: json!({ "displayName": "Acme" }),
                },
                SettingsPathOp::Unset {
                    path: vec!["providers".to_owned(), "temp-probe".to_owned()],
                },
            ],
            Some(7),
        );
        assert_eq!(
            args,
            json!({
                "ns": "llm-pi-ai",
                "ops": [
                    {
                        "op": "set",
                        "path": ["providers", "acme"],
                        "value": { "displayName": "Acme" }
                    },
                    {
                        "op": "unset",
                        "path": ["providers", "temp-probe"]
                    }
                ],
                "expectedRevision": 7
            })
        );

        let without_revision = encode_settings_mutate_args(
            "agent-default-model",
            &[SettingsPathOp::Unset {
                path: vec!["model".to_owned()],
            }],
            None,
        );
        assert_eq!(
            without_revision,
            json!({
                "ns": "agent-default-model",
                "ops": [
                    {
                        "op": "unset",
                        "path": ["model"]
                    }
                ]
            })
        );
    }

    #[test]
    fn provider_config_parse_configurable_providers_native_auth_and_base_url_env() {
        let payload = json!([
            {
                "provider": "amazon-bedrock",
                "displayName": "Amazon Bedrock",
                "settingsNs": "llm-pi-ai",
                "settingsPath": ["providers", "amazon-bedrock"],
                "declared": false,
                "nativeAuth": {
                    "env": ["AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID"],
                    "oauth": false
                },
                "baseURLEnv": ["AWS_REGION", "AWS_DEFAULT_REGION"]
            },
            {
                "provider": "openai-codex",
                "displayName": "OpenAI Codex",
                "settingsNs": "llm-pi-ai",
                "settingsPath": ["providers", "openai-codex"],
                "declared": false,
                "nativeAuth": {
                    "env": [],
                    "oauth": true
                },
                "baseURLEnv": null
            },
            {
                "provider": "custom-gw",
                "displayName": "Custom Gateway",
                "settingsNs": "llm-pi-ai",
                "settingsPath": ["providers", "custom-gw"],
                "declared": true,
                "nativeAuth": null
            }
        ]);

        let parsed = parse_configurable_providers(&payload).expect("valid configurable providers");
        assert_eq!(parsed.len(), 3);
        assert_eq!(
            parsed[0].native_auth,
            Some(NativeAuth {
                env: vec![
                    "AWS_BEARER_TOKEN_BEDROCK".to_owned(),
                    "AWS_ACCESS_KEY_ID".to_owned(),
                ],
                oauth: false,
            })
        );
        assert_eq!(
            parsed[0].base_url_env,
            vec!["AWS_REGION".to_owned(), "AWS_DEFAULT_REGION".to_owned()]
        );
        assert_eq!(
            parsed[1].native_auth,
            Some(NativeAuth {
                env: Vec::new(),
                oauth: true,
            })
        );
        assert_eq!(parsed[1].base_url_env, Vec::<String>::new());
        assert_eq!(parsed[2].native_auth, None);
        assert_eq!(parsed[2].base_url_env, Vec::<String>::new());

        let base_entry = || {
            json!({
                "provider": "p",
                "displayName": "P",
                "settingsNs": "llm-pi-ai",
                "settingsPath": ["providers", "p"]
            })
        };
        for mutate in [
            |entry: &mut Value| entry["nativeAuth"] = json!("not-an-object"),
            |entry: &mut Value| entry["nativeAuth"] = json!({ "oauth": false }),
            |entry: &mut Value| entry["nativeAuth"] = json!({ "env": [42], "oauth": false }),
            |entry: &mut Value| entry["nativeAuth"] = json!({ "env": [] }),
            |entry: &mut Value| entry["nativeAuth"] = json!({ "env": [], "oauth": "true" }),
            |entry: &mut Value| entry["baseURLEnv"] = json!("AWS_REGION"),
            |entry: &mut Value| entry["baseURLEnv"] = json!(["AWS_REGION", 7]),
        ] {
            let mut entry = base_entry();
            mutate(&mut entry);
            let err = parse_configurable_providers(&Value::Array(vec![entry])).unwrap_err();
            assert!(
                matches!(err, ClientError::Protocol(_)),
                "expected protocol error for malformed provider entry, got {err:?}"
            );
        }
    }

    async fn spawn_describe_credentials_stub() -> (
        std::net::SocketAddr,
        Arc<Mutex<Vec<Vec<String>>>>,
        JoinHandle<()>,
    ) {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind describe_credentials stub");
        let addr = listener.local_addr().expect("stub addr");
        let recorded_batches: Arc<Mutex<Vec<Vec<String>>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded_bg = Arc::clone(&recorded_batches);

        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let recorded = Arc::clone(&recorded_bg);
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0_u8; 4096];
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
                    let head = String::from_utf8_lossy(&buf[..header_end]);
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
                    let envelope: Value =
                        serde_json::from_slice(&buf[header_end..header_end + content_length])
                            .expect("decode rpc envelope");
                    let rpc_id = envelope["rpcId"].as_str().unwrap_or_default();
                    let refs: Vec<String> = envelope["payload"]["args"]["refs"]
                        .as_array()
                        .expect("refs array")
                        .iter()
                        .map(|v| v.as_str().expect("ref str").to_owned())
                        .collect();
                    recorded.lock().expect("lock batches").push(refs.clone());

                    let result = if refs.len() > MAX_DESCRIBE_CREDENTIAL_REFS {
                        json!({
                            "ok": false,
                            "error": {
                                "code": "gateway/bad-request",
                                "message": "too many credential refs",
                                "details": {}
                            }
                        })
                    } else {
                        let mut map = serde_json::Map::new();
                        for reference in refs {
                            map.insert(
                                reference,
                                json!({
                                    "configured": false,
                                    "writable": true
                                }),
                            );
                        }
                        json!({ "ok": true, "value": Value::Object(map) })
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
                });
            }
        });
        (addr, recorded_batches, server)
    }

    #[tokio::test]
    async fn provider_config_describe_credentials_chunks_and_skips_empty() {
        let (addr, recorded_batches, server) = spawn_describe_credentials_stub().await;

        let (commands, _rx) = mpsc::channel(1);
        let client = DshClient {
            http: reqwest::Client::builder()
                .redirect(Policy::none())
                .build()
                .expect("build http client"),
            base_url: Url::parse(&format!("http://{addr}/")).expect("base url"),
            cookie: Cookie("dsh_session=test".to_owned()),
            sensitive: Arc::new(sensitive()),
            config: DshClientConfig::default(),
            next_id: AtomicU64::new(1),
            commands,
            shared: Arc::new(MuxShared::new()),
            events: None,
            client_id: "test-client".to_owned(),
            task: None,
        };

        // 1. Empty slice must return immediately with zero RPC calls.
        let empty = client
            .describe_credentials(&[])
            .await
            .expect("empty describe_credentials");
        assert!(empty.is_empty());
        assert!(recorded_batches.lock().expect("lock batches").is_empty());

        // 2. 130 unique refs plus duplicates must deduplicate in order and split into 64 + 64 + 2.
        let unique_owned: Vec<String> = (0..130)
            .map(|idx| format!("REF_{idx:03}_API_KEY"))
            .collect();
        let mut with_dups: Vec<&str> = unique_owned.iter().map(String::as_str).collect();
        with_dups.insert(5, unique_owned[0].as_str());
        with_dups.insert(100, unique_owned[64].as_str());

        let described = client
            .describe_credentials(&with_dups)
            .await
            .expect("chunked describe_credentials");
        assert_eq!(described.len(), 130);
        for key in &unique_owned {
            assert!(described.contains_key(key), "missing {key}");
        }

        let batches = recorded_batches.lock().expect("lock batches").clone();
        let lengths: Vec<usize> = batches.iter().map(Vec::len).collect();
        assert_eq!(lengths, vec![64, 64, 2]);
        let flattened: Vec<String> = batches.into_iter().flatten().collect();
        assert_eq!(flattened, unique_owned);

        server.abort();
    }

    #[test]
    fn model_catalog_parses_provider_groups_and_structured_failures() {
        let catalog = parse_model_catalog(&json!({
            "default": {
                "provider": "deepseek-official",
                "model": "deepseek-chat"
            },
            "groups": [
                {
                    "id": "provider-a",
                    "name": "Provider Alpha",
                    "models": [
                        {
                            "id": "shared-id",
                            "name": "Shared Model",
                            "reasoning": {
                                "efforts": [
                                    { "id": "low", "name": "Low" },
                                    { "id": "high", "name": "High" }
                                ],
                                "defaultEffort": "low"
                            }
                        }
                    ]
                },
                {
                    "id": "provider-b",
                    "name": "Provider Beta",
                    "models": [
                        {
                            "id": "shared-id",
                            "name": "Shared Model"
                        }
                    ]
                }
            ],
            "failures": [
                {
                    "id": "deepseek-official",
                    "name": "DeepSeek",
                    "message": "missing API key"
                },
                {
                    "provider": "custom-gw",
                    "providerName": "Custom Gateway",
                    "reason": "connection refused"
                },
                {
                    "id": "minimal-provider"
                }
            ]
        }))
        .expect("valid model catalog");

        assert_eq!(catalog.models.len(), 2);
        assert_eq!(catalog.models[0].route.provider, "provider-a");
        assert_eq!(catalog.models[0].provider_display_name(), "Provider Alpha");
        assert_eq!(
            catalog.models[0].default_selection(),
            ModelSelection {
                route: ModelRoute {
                    provider: "provider-a".to_owned(),
                    model: "shared-id".to_owned(),
                },
                effort: Some("low".to_owned()),
            }
        );
        assert_eq!(catalog.models[1].route.provider, "provider-b");
        assert_eq!(catalog.models[1].provider_display_name(), "Provider Beta");
        assert_eq!(catalog.models[1].default_selection().effort, None);

        assert_eq!(catalog.failed_providers(), 3);
        assert_eq!(
            catalog.failures,
            vec![
                CatalogProviderFailure {
                    provider: "deepseek-official".to_owned(),
                    provider_name: Some("DeepSeek".to_owned()),
                    reason: "missing API key".to_owned(),
                },
                CatalogProviderFailure {
                    provider: "custom-gw".to_owned(),
                    provider_name: Some("Custom Gateway".to_owned()),
                    reason: "connection refused".to_owned(),
                },
                CatalogProviderFailure {
                    provider: "minimal-provider".to_owned(),
                    provider_name: None,
                    reason: DEFAULT_CATALOG_FAILURE_REASON.to_owned(),
                },
            ]
        );
        assert_eq!(catalog.failures[0].display_name(), "DeepSeek");
        assert_eq!(catalog.failures[2].display_name(), "minimal-provider");
    }

    #[test]
    fn model_catalog_redacts_and_bounds_provider_failure_reasons() {
        let secrets = sensitive();
        let echoed_key = "sk-catalogFailureSecret987654321";
        let gemini_key = "AIzaSyD0123456789abcdefghij0123456789AB";
        let query_secret = "geminiQuerySecret12345";
        let long_tail = "界".repeat(MAX_CATALOG_FAILURE_REASON_BYTES);
        let catalog = parse_model_catalog_with_sensitive(
            &json!({
                "default": { "provider": "deepseek-official", "model": "deepseek-chat" },
                "groups": [],
                "failures": [
                    {
                        "id": "gateway-a",
                        "name": "Gateway\n  Alpha",
                        "message": format!("auth failed\r\n\tfor token secret-token with {echoed_key}\x07")
                    },
                    {
                        "id": "gateway-b",
                        "name": "Gateway Beta",
                        "message": long_tail
                    },
                    {
                        "id": "   ",
                        "provider": format!("gemini\r\n{gemini_key}\x00?key={query_secret}&alt=json"),
                        "message": "   ",
                        "reason": format!(
                            "HTTP 401\n\tfrom https://generativelanguage.googleapis.com/v1beta/models?key={query_secret}&alt=json and https://example.test/models?v=1&key={query_secret} ({gemini_key})"
                        )
                    },
                    {
                        "id": "fallback-provider",
                        "message": "  ",
                        "reason": "HTTP 401\r\n  upstream\tdenied"
                    }
                ]
            }),
            &secrets,
        )
        .expect("valid catalog with failures");

        assert_eq!(catalog.failures.len(), 4);
        let first = &catalog.failures[0];
        assert_eq!(first.provider_name.as_deref(), Some("Gateway Alpha"));
        assert!(!first.reason.contains("secret-token"), "{}", first.reason);
        assert!(!first.reason.contains(echoed_key), "{}", first.reason);
        assert!(!first.reason.contains('\n'), "{}", first.reason);
        assert!(!first.reason.contains('\r'), "{}", first.reason);
        assert!(!first.reason.contains('\x07'), "{}", first.reason);
        assert!(first.reason.contains("[redacted]"), "{}", first.reason);

        let second = &catalog.failures[1];
        assert!(second.reason.len() <= MAX_CATALOG_FAILURE_REASON_BYTES + '…'.len_utf8());
        assert!(second.reason.ends_with('…'));

        let third = &catalog.failures[2];
        assert_eq!(third.provider, "gemini [REDACTED] ?key=[REDACTED]&alt=json");
        assert_eq!(third.display_name(), third.provider.as_str());
        assert!(!third.provider.contains(gemini_key), "{}", third.provider);
        assert!(!third.provider.contains(query_secret), "{}", third.provider);
        assert!(!third.provider.contains('\n'), "{}", third.provider);
        assert!(!third.provider.contains('\r'), "{}", third.provider);
        assert!(!third.provider.contains('\x00'), "{}", third.provider);
        assert_eq!(
            third.reason,
            "HTTP 401 from https://generativelanguage.googleapis.com/v1beta/models?key=[REDACTED]&alt=json and https://example.test/models?v=1&key=[REDACTED] ([REDACTED])"
        );
        assert!(!third.reason.contains(gemini_key), "{}", third.reason);
        assert!(!third.reason.contains(query_secret), "{}", third.reason);
        assert!(!third.reason.contains('\n'), "{}", third.reason);

        let fourth = &catalog.failures[3];
        assert_eq!(fourth.provider, "fallback-provider");
        assert_eq!(fourth.reason, "HTTP 401 upstream denied");
    }

    #[test]
    fn user_question_parses_single_multi_and_free_text_items() {
        let event = parse_host_event(
            &json!({
                "type": "waterfall",
                "event": "user-questions/request",
                "eventId": "uq-1",
                "agentId": "session-1",
                "request": {
                    "questions": [
                        {
                            "id": "q-single",
                            "header": "Target",
                            "question": "Which environment?",
                            "options": [
                                { "label": "Staging", "description": "Safe first step" },
                                { "label": "Production" }
                            ],
                            "multiSelect": false
                        },
                        {
                            "id": "q-multi",
                            "question": "Select checks",
                            "options": [{ "label": "Lint" }, { "label": "Tests" }],
                            "multiSelect": true
                        },
                        {
                            "id": "q-free",
                            "question": "Any additional notes?"
                        }
                    ]
                }
            }),
            "client-1",
        )
        .expect("parse user-questions/request");

        assert_eq!(
            event,
            HostEvent::UserQuestion(UserQuestionRequest {
                client_id: "client-1".into(),
                event_id: "uq-1".into(),
                agent_id: "session-1".into(),
                questions: vec![
                    UserQuestionItem {
                        id: "q-single".into(),
                        question: "Which environment?".into(),
                        header: Some("Target".into()),
                        detail: None,
                        options: vec![
                            UserQuestionOption {
                                label: "Staging".into(),
                                description: Some("Safe first step".into()),
                            },
                            UserQuestionOption {
                                label: "Production".into(),
                                description: None,
                            },
                        ],
                        multi_select: false,
                        intent: None,
                    },
                    UserQuestionItem {
                        id: "q-multi".into(),
                        question: "Select checks".into(),
                        header: None,
                        detail: None,
                        options: vec![
                            UserQuestionOption {
                                label: "Lint".into(),
                                description: None,
                            },
                            UserQuestionOption {
                                label: "Tests".into(),
                                description: None,
                            },
                        ],
                        multi_select: true,
                        intent: None,
                    },
                    UserQuestionItem {
                        id: "q-free".into(),
                        question: "Any additional notes?".into(),
                        header: None,
                        detail: None,
                        options: Vec::new(),
                        multi_select: false,
                        intent: None,
                    },
                ],
                wait: None,
            })
        );
    }

    #[test]
    fn user_question_parses_plan_review_and_wait() {
        let plan_review = parse_host_event(
            &json!({
                "type": "waterfall",
                "event": "user-questions/request",
                "eventId": "uq-plan",
                "agentId": "session-1",
                "request": {
                    "questions": [{
                        "id": "review",
                        "header": "Plan Review",
                        "question": "Approve this plan?",
                        "detail": "## Steps\n1. Build",
                        "options": [
                            { "label": "Approve", "description": "Start coding" },
                            { "label": "Keep planning" }
                        ],
                        "intent": {
                            "kind": "plan-review",
                            "approve": "Approve",
                            "callId": "call-42"
                        }
                    }],
                    "wait": { "callId": "call-42", "timed": true }
                }
            }),
            "client-a",
        )
        .expect("parse plan-review");
        let HostEvent::UserQuestion(plan_req) = plan_review else {
            panic!("expected UserQuestion");
        };
        assert_eq!(
            plan_req.questions[0].intent,
            Some(UserQuestionIntent::PlanReview {
                approve: "Approve".into(),
                call_id: Some("call-42".into()),
            })
        );
        assert_eq!(
            plan_req.wait,
            Some(UserQuestionWait {
                call_id: "call-42".into(),
                timed: true,
            })
        );
    }

    #[test]
    fn user_question_parses_approval_and_unknown_intents() {
        let approval = parse_host_event(
            &json!({
                "type": "waterfall",
                "event": "user-questions/request",
                "eventId": "uq-approval",
                "agentId": "session-1",
                "request": {
                    "questions": [{
                        "id": "perm",
                        "question": "Allow access?",
                        "detail": "Read files in /tmp",
                        "options": [
                            { "label": "allow" },
                            { "label": "deny" },
                            { "label": "always" }
                        ],
                        "intent": {
                            "kind": "approval",
                            "approve": "allow",
                            "reject": "deny",
                            "always": "always",
                            "subject": {
                                "name": "mcp-github",
                                "icon": "https://evil.example/tracker.png"
                            },
                            "display": {
                                "question": { "en": "Allow mcp-github to read repos?", "zh": "允许？" },
                                "detail": { "en": "Repository read scope" },
                                "approve": { "en": "Allow once" }
                            }
                        }
                    }]
                }
            }),
            "client-a",
        )
        .expect("parse approval intent");
        let HostEvent::UserQuestion(approval_req) = approval else {
            panic!("expected UserQuestion");
        };
        assert_eq!(
            approval_req.questions[0].intent,
            Some(UserQuestionIntent::Approval {
                approve: "allow".into(),
                reject: "deny".into(),
                always: Some("always".into()),
                subject_name: Some("mcp-github".into()),
                display_question: Some("Allow mcp-github to read repos?".into()),
                display_detail: Some("Repository read scope".into()),
                display_approve: Some("Allow once".into()),
            })
        );

        let unknown = parse_host_event(
            &json!({
                "type": "waterfall",
                "event": "user-questions/request",
                "eventId": "uq-future",
                "agentId": "session-1",
                "request": {
                    "questions": [{
                        "id": "q1",
                        "question": "Future prompt",
                        "intent": { "kind": "future-widget", "extra": 123 }
                    }]
                }
            }),
            "client-a",
        )
        .expect("parse unknown intent");
        let HostEvent::UserQuestion(unknown_req) = unknown else {
            panic!("expected UserQuestion");
        };
        assert_eq!(
            unknown_req.questions[0].intent,
            Some(UserQuestionIntent::Unknown("future-widget".into()))
        );
    }

    #[test]
    fn user_question_rejects_malformed_payloads() {
        let malformed_cases = [
            json!({}),
            json!({ "questions": [] }),
            json!({ "questions": "not-an-array" }),
            json!({ "questions": [{ "question": "missing id" }] }),
            json!({ "questions": [{ "id": "q1" }] }),
            json!({ "questions": [{ "id": "q1", "question": "bad opts", "options": "nope" }] }),
            json!({ "questions": [{ "id": "q1", "question": "bad opt", "options": [{ "label": "" }] }] }),
            json!({ "questions": [{ "id": "q1", "question": "bad multi", "multiSelect": "yes" }] }),
            json!({ "questions": [{ "id": "q1", "question": "bad intent", "intent": { "kind": "plan-review" } }] }),
            json!({ "questions": [{ "id": "q1", "question": "bad approval", "intent": { "kind": "approval", "approve": "ok" } }] }),
            json!({ "questions": [{ "id": "q1", "question": "bad wait" }], "wait": { "timed": true } }),
            json!({
                "questions": [
                    { "id": "q1", "question": "first" },
                    { "id": "q1", "question": "duplicate" }
                ]
            }),
        ];
        for request in malformed_cases {
            let result = parse_host_event(
                &json!({
                    "type": "waterfall",
                    "event": "user-questions/request",
                    "eventId": "uq-bad",
                    "agentId": "session-1",
                    "request": request,
                }),
                "client-1",
            );
            assert!(
                matches!(result, Err(ClientError::Protocol(_))),
                "expected protocol error for malformed request, got {result:?}"
            );
        }
    }

    #[test]
    fn user_question_result_serializes_answered_rejected_and_delegate() {
        let request = UserQuestionRequest {
            client_id: "client-9".into(),
            event_id: "event-9".into(),
            agent_id: "session-9".into(),
            questions: vec![UserQuestionItem {
                id: "q1".into(),
                question: "Pick".into(),
                header: None,
                detail: None,
                options: Vec::new(),
                multi_select: false,
                intent: None,
            }],
            wait: None,
        };

        let answered = user_question_result_args(
            &request,
            &UserQuestionOutcome::Answered {
                answers: vec![
                    UserQuestionAnswer {
                        id: "q1".into(),
                        selected: vec!["Staging".into()],
                        custom: None,
                    },
                    UserQuestionAnswer {
                        id: "q2".into(),
                        selected: Vec::new(),
                        custom: Some(String::new()),
                    },
                    UserQuestionAnswer {
                        id: "q3".into(),
                        selected: vec!["Lint".into()],
                        custom: Some("extra context".into()),
                    },
                ],
            },
        );
        assert_eq!(
            answered,
            json!({
                "clientId": "client-9",
                "eventId": "event-9",
                "outcome": {
                    "kind": "result",
                    "value": {
                        "answers": [
                            { "id": "q1", "selected": ["Staging"] },
                            { "id": "q2", "selected": [] },
                            { "id": "q3", "selected": ["Lint"], "custom": "extra context" }
                        ]
                    }
                }
            })
        );

        let rejected = user_question_result_args(
            &request,
            &UserQuestionOutcome::Rejected {
                code: UserQuestionErrorCode::AskCancelled,
                message: "the user cancelled ask_user_question".into(),
            },
        );
        assert_eq!(
            rejected,
            json!({
                "clientId": "client-9",
                "eventId": "event-9",
                "outcome": {
                    "kind": "rejected",
                    "error": {
                        "name": "UserQuestionError",
                        "code": "ASK_CANCELLED",
                        "message": "the user cancelled ask_user_question"
                    }
                }
            })
        );
        assert_eq!(UserQuestionErrorCode::AskAborted.as_str(), "ASK_ABORTED");
        assert_eq!(UserQuestionErrorCode::AskTimedOut.as_str(), "ASK_TIMED_OUT");

        let delegate = user_question_result_args(&request, &UserQuestionOutcome::Delegate);
        assert_eq!(
            delegate,
            json!({
                "clientId": "client-9",
                "eventId": "event-9",
                "outcome": { "kind": "next" }
            })
        );
    }

    #[test]
    fn job_view_and_list_frame_parsing_covers_all_statuses_and_optional_fields() {
        let frame = parse_job_list_frame(&json!({
            "type": "rows",
            "jobs": [
                {
                    "id": "bash-1",
                    "kind": "bash",
                    "label": "cargo test",
                    "owner": "sess-1",
                    "outputLimitBytes": 8192,
                    "status": "running",
                    "progress": "3/10",
                    "startedAt": 1_700_000_000_000u64,
                    "output": {
                        "total": 4096,
                        "earliest": 512,
                        "spillPaths": ["/tmp/spill-1.log"]
                    }
                },
                {
                    "id": "bash-2",
                    "kind": "bash",
                    "label": "background sync",
                    "status": "stopping",
                    "startedAt": 1_700_000_000_100u64,
                    "output": { "total": 0, "earliest": 0 }
                },
                {
                    "id": "bash-3",
                    "kind": "bash",
                    "label": "build",
                    "owner": "sess-1",
                    "status": "completed",
                    "detail": "exit code: 0",
                    "startedAt": 1_700_000_000_200u64,
                    "finishedAt": 1_700_000_000_500u64,
                    "output": { "total": 100, "earliest": 0 }
                },
                {
                    "id": "bash-4",
                    "kind": "bash",
                    "label": "long sleep",
                    "owner": "sess-1",
                    "status": "killed",
                    "detail": "SIGTERM; cancelled by the user",
                    "startedAt": 1_700_000_000_300u64,
                    "finishedAt": 1_700_000_000_600u64,
                    "output": { "total": 12, "earliest": 0 }
                },
                {
                    "id": "bash-5",
                    "kind": "bash",
                    "label": "broken script",
                    "owner": "sess-1",
                    "status": "failed",
                    "detail": "exit code: 2",
                    "startedAt": 1_700_000_000_400u64,
                    "finishedAt": 1_700_000_000_700u64,
                    "output": { "total": 8, "earliest": 0 }
                }
            ]
        }))
        .expect("parse job/list rows frame");

        let JobListFrame::Rows { jobs } = frame;
        assert_eq!(jobs.len(), 5);
        assert_eq!(jobs[0].id, "bash-1");
        assert_eq!(jobs[0].owner.as_deref(), Some("sess-1"));
        assert_eq!(jobs[0].output_limit_bytes, Some(8192));
        assert_eq!(jobs[0].status, JobStatus::Running);
        assert!(!jobs[0].status.is_terminal());
        assert_eq!(jobs[0].progress.as_deref(), Some("3/10"));
        assert_eq!(jobs[0].output.total, 4096);
        assert_eq!(jobs[0].output.earliest, 512);
        assert_eq!(jobs[0].output.spill_paths, vec!["/tmp/spill-1.log"]);

        assert_eq!(jobs[1].owner, None);
        assert_eq!(jobs[1].status, JobStatus::Stopping);
        assert!(!jobs[1].status.is_terminal());
        assert_eq!(jobs[1].output.spill_paths, Vec::<String>::new());

        assert_eq!(jobs[2].status, JobStatus::Completed);
        assert!(jobs[2].status.is_terminal());
        assert_eq!(jobs[2].finished_at, Some(1_700_000_000_500));

        assert_eq!(jobs[3].status, JobStatus::Killed);
        assert!(jobs[3].status.is_terminal());
        assert_eq!(jobs[4].status, JobStatus::Failed);
        assert!(jobs[4].status.is_terminal());
    }

    #[test]
    fn job_follow_frames_parse_opened_output_and_status_with_channels_and_loss_flags() {
        let opened = parse_job_follow_frame(&json!({
            "type": "opened",
            "from": 128,
            "job": {
                "id": "bash-9",
                "kind": "bash",
                "label": "tail logs",
                "owner": "sess-9",
                "status": "running",
                "startedAt": 1000,
                "output": { "total": 256, "earliest": 128, "spillPaths": ["/tmp/a"] }
            }
        }))
        .expect("parse opened frame");
        assert!(matches!(
            opened,
            JobFollowFrame::Opened { from: 128, ref job } if job.id == "bash-9"
        ));

        let output = parse_job_follow_frame(&json!({
            "type": "output",
            "chunks": [
                { "at": 128, "text": "out\n", "channel": "stdout", "gapBefore": true },
                { "at": 132, "text": "err\n", "channel": "stderr" },
                { "at": 136, "text": "note\n", "channel": "log" },
                { "at": 141, "text": "future\n", "channel": "custom-future" }
            ],
            "next": 148,
            "lossy": true
        }))
        .expect("parse output frame");
        assert_eq!(
            output,
            JobFollowFrame::Output {
                chunks: vec![
                    JobChunk {
                        at: 128,
                        text: "out\n".into(),
                        channel: Some(JobChunkChannel::Stdout),
                        gap_before: true,
                    },
                    JobChunk {
                        at: 132,
                        text: "err\n".into(),
                        channel: Some(JobChunkChannel::Stderr),
                        gap_before: false,
                    },
                    JobChunk {
                        at: 136,
                        text: "note\n".into(),
                        channel: Some(JobChunkChannel::Log),
                        gap_before: false,
                    },
                    JobChunk {
                        at: 141,
                        text: "future\n".into(),
                        channel: None,
                        gap_before: false,
                    },
                ],
                next: 148,
                lossy: true,
            }
        );

        let status = parse_job_follow_frame(&json!({
            "type": "status",
            "job": {
                "id": "bash-9",
                "kind": "bash",
                "label": "tail logs",
                "owner": "sess-9",
                "status": "killed",
                "detail": "cancelled by the user",
                "startedAt": 1000,
                "finishedAt": 2000,
                "output": { "total": 148, "earliest": 0 }
            }
        }))
        .expect("parse status frame");
        assert!(matches!(
            status,
            JobFollowFrame::Status { ref job }
                if job.status == JobStatus::Killed && job.finished_at == Some(2000)
        ));
    }

    #[test]
    fn job_kill_outcome_maps_requested_already_finished_and_not_found() {
        assert_eq!(
            map_job_kill_result(Ok(json!({ "outcome": "requested" }))).unwrap(),
            JobKillOutcome::Requested
        );
        assert_eq!(
            map_job_kill_result(Ok(json!({ "outcome": "already-finished" }))).unwrap(),
            JobKillOutcome::AlreadyFinished
        );
        assert_eq!(
            map_job_kill_result(Err(ClientError::Remote {
                code: "job/not-found".into(),
                message: "unknown job bash-missing".into(),
                details: json!({ "sessionId": "sess-1", "jobId": "bash-missing" }),
            }))
            .unwrap(),
            JobKillOutcome::NotFound
        );
        assert!(matches!(
            map_job_kill_result(Err(ClientError::Remote {
                code: "job/internal".into(),
                message: "boom".into(),
                details: json!({}),
            })),
            Err(ClientError::Remote { code, .. }) if code == "job/internal"
        ));
        assert!(matches!(
            map_job_kill_result(Ok(json!({ "outcome": "unknown" }))),
            Err(ClientError::Protocol(_))
        ));
    }

    #[test]
    fn job_wire_parsers_reject_malformed_frames_and_payloads() {
        for bad_list in [
            json!("not-an-object"),
            json!({ "type": "other", "jobs": [] }),
            json!({ "type": "rows" }),
            json!({ "type": "rows", "jobs": [{ "id": "", "kind": "bash", "label": "x", "status": "running", "startedAt": 1, "output": { "total": 0, "earliest": 0 } }] }),
            json!({ "type": "rows", "jobs": [{ "id": "b-1", "kind": "bash", "label": "x", "status": "bogus", "startedAt": 1, "output": { "total": 0, "earliest": 0 } }] }),
            json!({ "type": "rows", "jobs": [{ "id": "b-1", "kind": "bash", "label": "x", "status": "running", "startedAt": -1, "output": { "total": 0, "earliest": 0 } }] }),
            json!({ "type": "rows", "jobs": [{ "id": "b-1", "kind": "bash", "label": "x", "status": "running", "startedAt": 1, "output": { "total": 0, "earliest": 0, "spillPaths": [42] } }] }),
        ] {
            assert!(
                matches!(
                    parse_job_list_frame(&bad_list),
                    Err(ClientError::Protocol(_))
                ),
                "expected protocol error for bad job/list frame: {bad_list}"
            );
        }

        for bad_follow in [
            json!({ "type": "unknown" }),
            json!({ "type": "opened", "from": 0 }),
            json!({ "type": "output", "chunks": [{ "at": 0, "text": "a", "channel": 123 }], "next": 1 }),
            json!({ "type": "output", "chunks": [{ "at": 0, "text": "a", "gapBefore": "yes" }], "next": 1 }),
            json!({ "type": "output", "chunks": [], "next": 0, "lossy": "true" }),
            json!({ "type": "status" }),
        ] {
            assert!(
                matches!(
                    parse_job_follow_frame(&bad_follow),
                    Err(ClientError::Protocol(_))
                ),
                "expected protocol error for bad job/follow frame: {bad_follow}"
            );
        }
    }

    #[test]
    fn job_request_args_serialize_expected_typert_envelopes() {
        assert_eq!(
            job_list_args("sess-1"),
            json!({ "request": { "sessionId": "sess-1" } })
        );
        assert_eq!(
            job_follow_args(Some("sess-1"), "bash-1", Some(42)),
            json!({ "request": { "sessionId": "sess-1", "jobId": "bash-1", "from": 42 } })
        );
        assert_eq!(
            job_follow_args(None, "bash-unowned", None),
            json!({ "request": { "jobId": "bash-unowned" } })
        );
        assert_eq!(
            job_kill_args("sess-1", "bash-1"),
            json!({ "request": { "sessionId": "sess-1", "jobId": "bash-1" } })
        );
    }

    #[tokio::test]
    async fn job_open_mux_stream_drop_cancels_and_cleans_up_stream() {
        let (socket, mut server) = websocket_pair().await;
        let shared = Arc::new(MuxShared::new());
        let (commands, command_receiver) = mpsc::channel(MUX_COMMAND_CAPACITY);
        let task = tokio::spawn(run_mux(
            socket,
            command_receiver,
            Duration::from_secs(1),
            Arc::clone(&shared),
            Arc::new(sensitive()),
        ));
        let config = DshClientConfig {
            request_timeout: Duration::from_secs(1),
            stream_open_timeout: Duration::from_secs(5),
        };
        let next_id = AtomicU64::new(0);

        let open_frame = {
            let open_future = open_mux_stream(
                &commands,
                &shared,
                &next_id,
                config,
                "job/follow",
                job_follow_args(Some("sess-1"), "bash-1", None),
            );
            tokio::pin!(open_future);
            let frame = tokio::select! {
                result = &mut open_future => {
                    panic!(
                        "open_mux_stream must stay pending before server sends opening item: {:?}",
                        result.map(|stream| stream.id.clone())
                    );
                }
                frame = timeout(Duration::from_secs(1), server.next()) => {
                    frame
                        .expect("read open frame")
                        .expect("open frame precedes stream end")
                        .expect("valid open frame")
                }
            };
            let Message::Text(text) = frame else {
                panic!("open must be a text frame");
            };
            let open: Value = serde_json::from_str(&text).expect("open frame is JSON");
            let stream_id = open["streamId"]
                .as_str()
                .expect("open frame carries streamId");
            assert!(
                lock_streams(&shared).contains_key(stream_id),
                "stream route must be registered while open is in flight"
            );
            open
        };
        // `open_future` was dropped mid-flight upon leaving the block above.
        let stream_id = open_frame["streamId"]
            .as_str()
            .expect("open frame carries streamId");
        assert!(
            !lock_streams(&shared).contains_key(stream_id),
            "dropping in-flight open_mux_stream must remove route from shared.streams"
        );

        let cancel = timeout(Duration::from_secs(1), server.next())
            .await
            .expect("dropping in-flight open must send cancel")
            .expect("cancel frame precedes stream end")
            .expect("valid cancel frame");
        let Message::Text(cancel) = cancel else {
            panic!("cancel must be a text frame");
        };
        let cancel: Value = serde_json::from_str(&cancel).expect("cancel frame is JSON");
        assert_eq!(open_frame["type"], "open");
        assert_eq!(cancel["type"], "cancel");
        assert_eq!(cancel["streamId"], open_frame["streamId"]);

        drop(commands);
        timeout(Duration::from_secs(1), task)
            .await
            .expect("mux shutdown")
            .expect("mux task must finish");
    }

    fn assert_transient_and_rediscovery_classifications() {
        for error in [
            ClientError::ConnectionClosed,
            ClientError::StreamOverflow,
            ClientError::CommandQueueFull,
            ClientError::Timeout {
                operation: "RPC request",
                timeout: Duration::from_secs(5),
            },
            ClientError::Transport {
                operation: "RPC request",
            },
            ClientError::HttpStatus {
                status: StatusCode::SERVICE_UNAVAILABLE,
            },
            ClientError::HttpStatus {
                status: StatusCode::TOO_MANY_REQUESTS,
            },
            ClientError::Remote {
                code: "gateway/internal".to_owned(),
                message: "transient".to_owned(),
                details: json!({}),
            },
        ] {
            assert_eq!(error.classify(), TransportErrorDisposition::RetryTransient);
        }

        for error in [
            ClientError::Authentication {
                status: StatusCode::UNAUTHORIZED,
            },
            ClientError::Authentication {
                status: StatusCode::FORBIDDEN,
            },
            ClientError::MissingCookie,
            ClientError::InvalidAuthUrl,
            ClientError::Transport {
                operation: "authentication",
            },
            ClientError::Transport {
                operation: "WebSocket opening",
            },
            ClientError::HttpStatus {
                status: StatusCode::UNAUTHORIZED,
            },
            ClientError::HttpStatus {
                status: StatusCode::FORBIDDEN,
            },
            ClientError::Remote {
                code: "gateway/unauthorized".to_owned(),
                message: "expired".to_owned(),
                details: json!({}),
            },
        ] {
            assert_eq!(error.classify(), TransportErrorDisposition::RediscoverHost);
        }
    }

    #[test]
    fn client_error_classification_separates_transient_rediscovery_and_terminal() {
        assert_transient_and_rediscovery_classifications();

        assert_eq!(
            ClientError::Protocol("unexpected frame").classify(),
            TransportErrorDisposition::Terminal(TerminalErrorKind::ProtocolError)
        );
        assert_eq!(
            ClientError::ResponseTooLarge {
                operation: "RPC response",
                limit: 1024,
            }
            .classify(),
            TransportErrorDisposition::Terminal(TerminalErrorKind::ProtocolError)
        );
        assert_eq!(
            ClientError::HttpStatus {
                status: StatusCode::BAD_REQUEST,
            }
            .classify(),
            TransportErrorDisposition::Terminal(TerminalErrorKind::ProtocolError)
        );
        assert_eq!(
            ClientError::Remote {
                code: "session/not-found".to_owned(),
                message: "missing".to_owned(),
                details: json!({}),
            }
            .classify(),
            TransportErrorDisposition::Terminal(TerminalErrorKind::SessionNotFound)
        );
        assert_eq!(
            ClientError::Remote {
                code: "session/migration-required".to_owned(),
                message: "migrate".to_owned(),
                details: json!({}),
            }
            .classify(),
            TransportErrorDisposition::Terminal(TerminalErrorKind::MigrationRequired)
        );
        assert_eq!(
            ClientError::Remote {
                code: "project/unavailable".to_owned(),
                message: "missing dir".to_owned(),
                details: json!({}),
            }
            .classify(),
            TransportErrorDisposition::Terminal(TerminalErrorKind::ProjectUnavailable)
        );
        assert_eq!(
            ClientError::Remote {
                code: "gateway/bad-request".to_owned(),
                message: "invalid prompt".to_owned(),
                details: json!({}),
            }
            .classify(),
            TransportErrorDisposition::Terminal(TerminalErrorKind::Rejected)
        );

        let protocol_msg = ClientError::Protocol("internal frame xyz").user_message();
        assert!(!protocol_msg.contains("internal frame xyz"));
        assert!(protocol_msg.contains("automatic reconnect was stopped"));

        let missing_msg = ClientError::Remote {
            code: "session/not-found".to_owned(),
            message: "raw id 123".to_owned(),
            details: json!({}),
        }
        .user_message();
        assert!(!missing_msg.contains("raw id 123"));
        assert!(missing_msg.contains("no longer available"));

        assert_eq!(
            ClientError::Remote {
                code: "workspace/not-found".to_owned(),
                message: "Workspace ws-1 not found".to_owned(),
                details: json!({ "workspaceId": "ws-1" }),
            }
            .classify(),
            TransportErrorDisposition::Terminal(TerminalErrorKind::ProjectUnavailable)
        );
    }

    #[test]
    fn session_list_parses_summaries_projections_and_extracted_title() {
        assert_eq!(session_list_args(), json!({ "_request": {} }));

        let summaries = parse_session_list(&json!({
            "items": [
                {
                    "sessionId": "sess-live",
                    "updatedAt": 1_700_000_001_000u64,
                    "agentAvailable": true,
                    "formatStatus": "current",
                    "running": true,
                    "blank": false,
                    "cwd": "/workspace/metis",
                    "projections": {
                        "kind": "sequenced",
                        "asOfSeq": 12,
                        "values": {
                            "title": "Refactor sidebar",
                            "sessionListMetadata": { "blank": false, "lastPromptAt": 1_700_000_001_000u64 }
                        }
                    }
                },
                {
                    "sessionId": "sess-cold-sub",
                    "updatedAt": 1_700_000_000_500u64,
                    "agentAvailable": false,
                    "formatStatus": "migration-required",
                    "running": false,
                    "blank": true,
                    "parentSessionId": "sess-live",
                    "origin": "subagent",
                    "cwd": "/workspace/metis",
                    "projections": {
                        "kind": "cached",
                        "asOfSeq": -1,
                        "values": {
                            "title": ""
                        }
                    }
                },
                {
                    "sessionId": "sess-minimal",
                    "updatedAt": 0,
                    "agentAvailable": false,
                    "running": false,
                    "blank": true
                }
            ]
        }))
        .expect("parse session/list");

        assert_eq!(summaries.len(), 3);
        assert_eq!(summaries[0].session_id, "sess-live");
        assert_eq!(summaries[0].updated_at, 1_700_000_001_000);
        assert!(summaries[0].agent_available);
        assert_eq!(
            summaries[0].format_status,
            Some(SessionFormatStatus::Current)
        );
        assert!(summaries[0].running);
        assert!(!summaries[0].blank);
        assert_eq!(summaries[0].parent_session_id, None);
        assert_eq!(summaries[0].origin, None);
        assert_eq!(summaries[0].cwd.as_deref(), Some("/workspace/metis"));
        assert_eq!(summaries[0].title.as_deref(), Some("Refactor sidebar"));
        let hints = summaries[0].projections.as_ref().expect("live projections");
        assert_eq!(hints.kind, SessionProjectionHintsKind::Sequenced);
        assert_eq!(hints.as_of_seq, 12);
        assert_eq!(hints.values.get("title"), Some(&json!("Refactor sidebar")));

        assert_eq!(summaries[1].session_id, "sess-cold-sub");
        assert_eq!(
            summaries[1].format_status,
            Some(SessionFormatStatus::MigrationRequired)
        );
        assert_eq!(summaries[1].parent_session_id.as_deref(), Some("sess-live"));
        assert_eq!(summaries[1].origin, Some(SessionOrigin::Subagent));
        assert_eq!(summaries[1].title, None);
        let cold_hints = summaries[1].projections.as_ref().expect("cold projections");
        assert_eq!(cold_hints.kind, SessionProjectionHintsKind::Cached);
        assert_eq!(cold_hints.as_of_seq, -1);

        assert_eq!(summaries[2].session_id, "sess-minimal");
        assert_eq!(summaries[2].format_status, None);
        assert_eq!(summaries[2].cwd, None);
        assert_eq!(summaries[2].title, None);
        assert_eq!(summaries[2].projections, None);

        for malformed in [
            json!({}),
            json!({ "items": ["not-an-object"] }),
            json!({ "items": [{ "sessionId": "", "updatedAt": 1, "agentAvailable": false, "running": false, "blank": true }] }),
            json!({ "items": [{ "sessionId": "s1", "updatedAt": 1, "agentAvailable": false, "running": false, "blank": true, "formatStatus": "legacy" }] }),
            json!({ "items": [{ "sessionId": "s1", "updatedAt": 1, "agentAvailable": false, "running": false, "blank": true, "origin": "cron" }] }),
            json!({ "items": [{ "sessionId": "s1", "updatedAt": 1, "agentAvailable": false, "running": false, "blank": true, "projections": { "kind": "unknown", "asOfSeq": 0, "values": {} } }] }),
            json!({ "items": [{ "sessionId": "s1", "updatedAt": 1, "agentAvailable": false, "running": false, "blank": true, "projections": { "kind": "cached", "asOfSeq": -2, "values": {} } }] }),
        ] {
            assert!(
                matches!(
                    parse_session_list(&malformed),
                    Err(ClientError::Protocol(_))
                ),
                "expected protocol error for malformed session/list: {malformed}"
            );
        }
    }

    #[test]
    fn session_search_serializes_request_and_parses_results() {
        assert_eq!(
            session_search_args("needle"),
            json!({ "request": { "query": "needle" } })
        );

        let parsed = parse_session_search(&json!({
            "items": [
                { "sessionId": "sess-1", "snippet": "found the needle here" },
                { "sessionId": "sess-2", "snippet": "" }
            ],
            "hasMore": true
        }))
        .expect("parse session/search");
        assert_eq!(
            parsed,
            SessionSearchResult {
                items: vec![
                    SessionSearchHit {
                        session_id: "sess-1".into(),
                        snippet: "found the needle here".into(),
                    },
                    SessionSearchHit {
                        session_id: "sess-2".into(),
                        snippet: String::new(),
                    },
                ],
                has_more: true,
            }
        );

        for malformed in [
            json!("not-an-object"),
            json!({ "items": [] }),
            json!({ "hasMore": false }),
            json!({ "items": [{ "sessionId": "", "snippet": "x" }], "hasMore": false }),
            json!({ "items": [{ "sessionId": "s1" }], "hasMore": false }),
        ] {
            assert!(
                matches!(
                    parse_session_search(&malformed),
                    Err(ClientError::Protocol(_))
                ),
                "expected protocol error for malformed session/search: {malformed}"
            );
        }
    }

    #[test]
    fn session_fork_serializes_request_options_and_parses_result() {
        let minimal = SessionForkRequest {
            session_id: "sess-src".into(),
            at_seq: None,
            allow_migration: None,
        };
        assert_eq!(
            session_fork_args(&minimal).unwrap(),
            json!({ "request": { "sessionId": "sess-src" } })
        );

        let full = SessionForkRequest {
            session_id: "sess-src".into(),
            at_seq: Some(42),
            allow_migration: Some(false),
        };
        assert_eq!(
            session_fork_args(&full).unwrap(),
            json!({
                "request": {
                    "sessionId": "sess-src",
                    "atSeq": 42,
                    "allowMigration": false
                }
            })
        );

        let negative = SessionForkRequest {
            session_id: "sess-src".into(),
            at_seq: Some(-1),
            allow_migration: None,
        };
        assert!(matches!(
            session_fork_args(&negative),
            Err(ClientError::Protocol(_))
        ));

        assert_eq!(
            parse_session_fork(&json!({ "sessionId": "sess-child" })).unwrap(),
            SessionForkResult {
                session_id: "sess-child".into(),
            }
        );
        assert!(matches!(
            parse_session_fork(&json!({ "sessionId": "" })),
            Err(ClientError::Protocol(_))
        ));
    }

    #[test]
    fn session_control_frames_parse_baseline_and_projection_updates() {
        let baseline = parse_session_control_event(&json!({
            "type": "baseline",
            "value": {
                "projections": {
                    "sess-1": {
                        "asOfSeq": 7,
                        "values": {
                            "title": "Build plan",
                            "conversationContinuation": null
                        }
                    },
                    "sess-empty": {
                        "asOfSeq": -1,
                        "values": {}
                    }
                }
            }
        }))
        .expect("parse session/control baseline");

        let SessionControlEvent::Baseline { projections } = baseline else {
            panic!("expected Baseline");
        };
        assert_eq!(projections.len(), 2);
        assert_eq!(projections["sess-1"].as_of_seq, 7);
        assert_eq!(
            projections["sess-1"].values.get("title"),
            Some(&json!("Build plan"))
        );
        assert_eq!(
            projections["sess-1"].values.get("conversationContinuation"),
            Some(&Value::Null)
        );
        assert_eq!(projections["sess-empty"].as_of_seq, -1);
        assert!(projections["sess-empty"].values.is_empty());

        let projection = parse_session_control_event(&json!({
            "type": "projection",
            "sessionId": "sess-1",
            "seq": 8,
            "changes": [
                { "key": "title", "val": "Updated plan" },
                { "key": "conversationContinuation", "val": 8 }
            ]
        }))
        .expect("parse session/control projection");

        assert_eq!(
            projection,
            SessionControlEvent::Projection {
                session_id: "sess-1".into(),
                seq: 8,
                changes: vec![
                    SessionProjectionChange {
                        key: "title".into(),
                        val: json!("Updated plan"),
                    },
                    SessionProjectionChange {
                        key: "conversationContinuation".into(),
                        val: json!(8),
                    },
                ],
            }
        );

        for malformed in [
            json!("not-an-object"),
            json!({ "type": "unknown" }),
            json!({ "type": "baseline" }),
            json!({ "type": "baseline", "value": { "projections": { "": { "asOfSeq": 0, "values": {} } } } }),
            json!({ "type": "baseline", "value": { "projections": { "s1": { "asOfSeq": -2, "values": {} } } } }),
            json!({ "type": "projection", "sessionId": "s1", "seq": -1, "changes": [] }),
            json!({ "type": "projection", "sessionId": "s1", "seq": 1, "changes": [{ "key": "" , "val": 1 }] }),
            json!({ "type": "projection", "sessionId": "s1", "seq": 1, "changes": [{ "key": "title" }] }),
        ] {
            assert!(
                matches!(
                    parse_session_control_event(&malformed),
                    Err(ClientError::Protocol(_))
                ),
                "expected protocol error for malformed session/control frame: {malformed}"
            );
        }
    }

    fn assert_workspace_wire_args_and_rejections() {
        assert_eq!(
            workspace_archive_session_args("sess-1", false),
            json!({ "request": { "sessionId": "sess-1" } })
        );
        assert_eq!(
            workspace_archive_session_args("sess-1", true),
            json!({ "request": { "sessionId": "sess-1", "stopActivity": true } })
        );
        assert_eq!(
            workspace_session_id_args("sess-1"),
            json!({ "request": { "sessionId": "sess-1" } })
        );
        assert_eq!(
            workspace_rename_args("ws-1", "Renamed"),
            json!({ "request": { "workspaceId": "ws-1", "title": "Renamed" } })
        );
        assert_eq!(
            workspace_delete_args("ws-1"),
            json!({ "request": { "workspaceId": "ws-1" } })
        );

        for malformed in [
            json!("not-an-object"),
            json!({ "type": "unknown" }),
            json!({ "type": "baseline", "value": { "items": [] } }),
            json!({ "type": "replace", "value": "bad" }),
            json!({ "type": "upsert", "workspace": { "workspaceId": "", "path": "/a", "title": "a", "sessionIds": [], "createdAt": "t", "updatedAt": "t" } }),
            json!({ "type": "remove", "workspaceId": "" }),
            json!({ "type": "order", "workspaceIds": ["ws-1", ""] }),
            json!({ "type": "archived", "archivedSessionIds": [123] }),
            json!({ "type": "pinned" }),
        ] {
            assert!(
                matches!(
                    parse_workspace_follow_event(&malformed),
                    Err(ClientError::Protocol(_))
                ),
                "expected protocol error for malformed workspace/follow frame: {malformed}"
            );
        }
    }

    #[test]
    fn workspace_follow_frames_parse_all_variants_and_reject_malformed() {
        let ws_json = json!({
            "workspaceId": "ws-1",
            "path": "/home/user/metis",
            "title": "metis",
            "sessionIds": ["sess-1", "sess-2"],
            "createdAt": "2026-12-01T00:00:00.000Z",
            "updatedAt": "2026-12-06T12:00:00.000Z"
        });
        let expected_ws = WorkspaceRecord {
            id: "ws-1".into(),
            path: "/home/user/metis".into(),
            title: "metis".into(),
            session_ids: vec!["sess-1".into(), "sess-2".into()],
            created_at: "2026-12-01T00:00:00.000Z".into(),
            updated_at: "2026-12-06T12:00:00.000Z".into(),
        };
        let expected_snapshot = WorkspaceSnapshot {
            items: vec![expected_ws.clone()],
            archived_session_ids: vec!["sess-old".into()],
            pinned_session_ids: vec!["sess-2".into()],
        };

        assert_eq!(
            parse_workspace_follow_event(&json!({
                "type": "baseline",
                "value": {
                    "items": [ws_json.clone()],
                    "archivedSessionIds": ["sess-old"],
                    "pinnedSessionIds": ["sess-2"]
                }
            }))
            .unwrap(),
            WorkspaceFollowEvent::Baseline(expected_snapshot.clone())
        );

        assert_eq!(
            parse_workspace_follow_event(&json!({
                "type": "replace",
                "value": {
                    "items": [ws_json.clone()],
                    "archivedSessionIds": ["sess-old"],
                    "pinnedSessionIds": ["sess-2"]
                }
            }))
            .unwrap(),
            WorkspaceFollowEvent::Replace(expected_snapshot)
        );

        assert_eq!(
            parse_workspace_follow_event(&json!({
                "type": "upsert",
                "workspace": ws_json
            }))
            .unwrap(),
            WorkspaceFollowEvent::Upsert(expected_ws)
        );

        assert_eq!(
            parse_workspace_follow_event(&json!({
                "type": "remove",
                "workspaceId": "ws-1"
            }))
            .unwrap(),
            WorkspaceFollowEvent::Remove {
                workspace_id: "ws-1".into(),
            }
        );

        assert_eq!(
            parse_workspace_follow_event(&json!({
                "type": "order",
                "workspaceIds": ["ws-2", "ws-1"]
            }))
            .unwrap(),
            WorkspaceFollowEvent::Order {
                workspace_ids: vec!["ws-2".into(), "ws-1".into()],
            }
        );

        assert_eq!(
            parse_workspace_follow_event(&json!({
                "type": "archived",
                "archivedSessionIds": ["sess-a", "sess-b"]
            }))
            .unwrap(),
            WorkspaceFollowEvent::Archived {
                archived_session_ids: vec!["sess-a".into(), "sess-b".into()],
            }
        );

        assert_eq!(
            parse_workspace_follow_event(&json!({
                "type": "pinned",
                "pinnedSessionIds": ["sess-2"]
            }))
            .unwrap(),
            WorkspaceFollowEvent::Pinned {
                pinned_session_ids: vec!["sess-2".into()],
            }
        );

        assert_workspace_wire_args_and_rejections();
    }

    #[test]
    fn select_model_prompt_mode_and_update_queue_serialize_wire_args() {
        let with_effort = ModelSelection {
            route: ModelRoute {
                provider: "deepseek-official".to_owned(),
                model: "deepseek-reasoner".to_owned(),
            },
            effort: Some("high".to_owned()),
        };
        assert_eq!(
            select_model_args("sess-1", &with_effort),
            json!({
                "request": {
                    "sessionId": "sess-1",
                    "provider": "deepseek-official",
                    "model": "deepseek-reasoner",
                    "reasoningEffort": "high",
                }
            })
        );
        let without_effort = ModelSelection {
            route: with_effort.route,
            effort: None,
        };
        assert_eq!(
            select_model_args("sess-1", &without_effort),
            json!({
                "request": {
                    "sessionId": "sess-1",
                    "provider": "deepseek-official",
                    "model": "deepseek-reasoner",
                }
            })
        );

        assert_eq!(
            prompt_args("sess-1", "metis:dev:1", "steer now", PromptMode::Steer),
            json!({
                "request": {
                    "requestId": "metis:dev:1",
                    "sessionId": "sess-1",
                    "mode": "steer",
                    "content": [{ "type": "text", "text": "steer now" }],
                }
            })
        );

        assert_eq!(
            update_queue_args(
                "sess-1",
                "msg-1",
                &QueueUpdateAction::Edit {
                    text: "revised".to_owned(),
                },
            ),
            json!({
                "request": {
                    "sessionId": "sess-1",
                    "itemId": "msg-1",
                    "action": {
                        "kind": "edit",
                        "content": [{ "type": "text", "text": "revised" }],
                    }
                }
            })
        );
        assert_eq!(
            update_queue_args("sess-1", "msg-2", &QueueUpdateAction::Remove),
            json!({
                "request": {
                    "sessionId": "sess-1",
                    "itemId": "msg-2",
                    "action": { "kind": "remove" }
                }
            })
        );
        assert_eq!(
            update_queue_args("sess-1", "msg-3", &QueueUpdateAction::Steer),
            json!({
                "request": {
                    "sessionId": "sess-1",
                    "itemId": "msg-3",
                    "action": { "kind": "steer" }
                }
            })
        );
    }

    #[test]
    fn observe_state_parses_live_and_cold_snapshots_and_rejects_malformed() {
        let live = parse_session_state_snapshot(&json!({
            "cursor": 12,
            "active": true,
            "running": false,
            "queue": [
                {
                    "id": "msg-1",
                    "placement": "queued",
                    "rpcId": "metis:dev-1:req-1",
                    "content": [
                        { "type": "text", "text": "first line" },
                        { "type": "image", "data": "ignored" },
                        { "type": "text", "text": "second line" }
                    ]
                },
                {
                    "id": "msg-2",
                    "placement": "steering",
                    "content": [{ "type": "text", "text": "pivot" }]
                },
                {
                    "id": "msg-3",
                    "placement": "context",
                    "content": [{ "type": "text", "text": "injected" }]
                }
            ],
            "pendingInput": ["approval", "question", "other"]
        }))
        .expect("parse live session state snapshot");
        assert_eq!(live.cursor, 12);
        assert!(live.active);
        assert!(!live.running);
        assert_eq!(
            live.pending_input,
            vec![
                SessionPendingInput::Approval,
                SessionPendingInput::Question,
                SessionPendingInput::Other,
            ]
        );
        let queue = live.queue.as_ref().expect("live queue");
        assert_eq!(queue.len(), 3);
        assert_eq!(queue[0].id, "msg-1");
        assert_eq!(queue[0].placement, QueuePlacement::Queued);
        assert_eq!(queue[0].rpc_id.as_deref(), Some("metis:dev-1:req-1"));
        assert_eq!(queue[0].text(), "first line\nsecond line");
        assert_eq!(queue[1].placement, QueuePlacement::Steering);
        assert_eq!(queue[1].rpc_id, None);
        assert_eq!(queue[1].text(), "pivot");
        assert_eq!(queue[2].placement, QueuePlacement::Context);

        let cold = parse_session_state_snapshot(&json!({
            "cursor": -1,
            "active": false,
            "running": false,
            "queue": null,
            "pendingInput": []
        }))
        .expect("parse cold session state snapshot");
        assert_eq!(cold.cursor, -1);
        assert!(!cold.active);
        assert!(cold.queue.is_none());
        assert_eq!(cold.pending_input, Vec::new());

        for malformed in [
            json!("bad"),
            json!({ "cursor": -2, "active": true, "running": false, "queue": [] }),
            json!({ "cursor": 0, "active": "yes", "running": false, "queue": [] }),
            json!({ "cursor": 0, "active": true, "running": false }),
            json!({ "cursor": 0, "active": true, "running": false, "queue": [{ "id": "", "placement": "queued", "content": [] }] }),
            json!({ "cursor": 0, "active": true, "running": false, "queue": [{ "id": "m1", "placement": "invalid", "content": [] }] }),
            json!({ "cursor": 0, "active": true, "running": false, "queue": [], "pendingInput": ["unknown"] }),
        ] {
            assert!(
                matches!(
                    parse_session_state_snapshot(&malformed),
                    Err(ClientError::Protocol(_))
                ),
                "expected protocol error for malformed session state snapshot: {malformed}"
            );
        }
    }

    #[test]
    fn session_projections_parses_sequenced_migration_required_null_and_rejects_malformed() {
        assert_eq!(
            parse_session_projections(&Value::Null).expect("parse null session/projections"),
            None
        );

        let sequenced = parse_session_projections(&json!({
            "kind": "sequenced",
            "asOfSeq": 14,
            "values": {
                "tokenUsage": { "uncachedInputTokens": 120, "outputTokens": 45, "cacheReadTokens": 0, "cacheWriteTokens": 0 },
                "permissions": { "currentValue": "auto" },
                "title": null
            }
        }))
        .expect("parse sequenced session/projections")
        .expect("sequenced snapshot present");
        assert_eq!(sequenced.as_of_seq(), Some(14));
        assert_eq!(
            sequenced.values().get("permissions"),
            Some(&json!({ "currentValue": "auto" }))
        );
        assert_eq!(sequenced.values().get("title"), Some(&Value::Null));
        assert!(matches!(sequenced, SessionProjections::Sequenced(_)));

        let blank = parse_session_projections(&json!({
            "kind": "sequenced",
            "asOfSeq": -1,
            "values": {}
        }))
        .expect("parse blank sequenced session/projections")
        .expect("blank snapshot present");
        assert_eq!(blank.as_of_seq(), Some(-1));
        assert!(blank.values().is_empty());

        let migration = parse_session_projections(&json!({
            "kind": "migration-required",
            "values": {
                "title": "Legacy session"
            }
        }))
        .expect("parse migration-required session/projections")
        .expect("migration snapshot present");
        assert_eq!(migration.as_of_seq(), None);
        assert_eq!(
            migration.values().get("title"),
            Some(&json!("Legacy session"))
        );
        assert!(matches!(
            migration,
            SessionProjections::MigrationRequired { .. }
        ));

        for malformed in [
            json!("not-an-object"),
            json!(42),
            json!({}),
            json!({ "kind": "cached", "asOfSeq": 0, "values": {} }),
            json!({ "kind": "sequenced", "asOfSeq": -2, "values": {} }),
            json!({ "kind": "sequenced", "asOfSeq": 0 }),
            json!({ "kind": "sequenced", "asOfSeq": 0, "values": [] }),
            json!({ "kind": "migration-required" }),
            json!({ "kind": "migration-required", "values": null }),
        ] {
            assert!(
                matches!(
                    parse_session_projections(&malformed),
                    Err(ClientError::Protocol(_))
                ),
                "expected protocol error for malformed session/projections: {malformed}"
            );
        }
    }

    #[test]
    fn observe_projections_parses_ready_and_updates_and_rejects_malformed() {
        parse_observe_projections_ready(&json!({ "type": "ready" }))
            .expect("parse observeProjections ready frame");

        for malformed_ready in [
            json!("ready"),
            json!({}),
            json!({ "type": "projection", "seq": 0, "changes": [] }),
        ] {
            assert!(
                matches!(
                    parse_observe_projections_ready(&malformed_ready),
                    Err(ClientError::Protocol(_))
                ),
                "expected protocol error for malformed observeProjections ready: {malformed_ready}"
            );
        }

        let update = parse_session_projection_update(&json!({
            "type": "projection",
            "seq": 9,
            "changes": [
                { "key": "tokenUsage", "val": { "uncachedInputTokens": 12, "outputTokens": 8, "cacheReadTokens": 0, "cacheWriteTokens": 0 } },
                { "key": "permissions", "val": { "currentValue": "auto" } },
                { "key": "title", "val": null }
            ]
        }))
        .expect("parse observeProjections update");
        assert_eq!(
            update,
            SessionProjectionUpdate {
                seq: 9,
                changes: vec![
                    SessionProjectionChange {
                        key: "tokenUsage".into(),
                        val: json!({
                            "uncachedInputTokens": 12,
                            "outputTokens": 8,
                            "cacheReadTokens": 0,
                            "cacheWriteTokens": 0
                        }),
                    },
                    SessionProjectionChange {
                        key: "permissions".into(),
                        val: json!({ "currentValue": "auto" }),
                    },
                    SessionProjectionChange {
                        key: "title".into(),
                        val: Value::Null,
                    },
                ],
            }
        );

        for malformed_update in [
            json!("bad"),
            json!({ "type": "ready" }),
            json!({ "type": "projection", "seq": -1, "changes": [] }),
            json!({ "type": "projection", "seq": 0 }),
            json!({ "type": "projection", "seq": 0, "changes": ["not-object"] }),
            json!({ "type": "projection", "seq": 0, "changes": [{ "key": "", "val": 1 }] }),
            json!({ "type": "projection", "seq": 0, "changes": [{ "key": "tokenUsage" }] }),
        ] {
            assert!(
                matches!(
                    parse_session_projection_update(&malformed_update),
                    Err(ClientError::Protocol(_))
                ),
                "expected protocol error for malformed observeProjections update: {malformed_update}"
            );
        }
    }

    #[test]
    fn client_error_is_endpoint_unsupported_matches_heterogeneous_host_codes() {
        for unsupported in [
            ClientError::HttpStatus {
                status: StatusCode::NOT_FOUND,
            },
            ClientError::HttpStatus {
                status: StatusCode::NOT_IMPLEMENTED,
            },
            ClientError::Remote {
                code: "gateway/not-found".into(),
                message: "unknown endpoint".into(),
                details: json!({}),
            },
            ClientError::Remote {
                code: "gateway/invocation-unavailable".into(),
                message: "invocation unavailable".into(),
                details: json!({}),
            },
            ClientError::Remote {
                code: "gateway/service-unavailable".into(),
                message: "service unavailable".into(),
                details: json!({}),
            },
            ClientError::Remote {
                code: "gateway/method-unavailable".into(),
                message: "method unavailable".into(),
                details: json!({}),
            },
            ClientError::Remote {
                code: "gateway/definition-unavailable".into(),
                message: "definition unavailable".into(),
                details: json!({}),
            },
            ClientError::Remote {
                code: "session/projections-unavailable".into(),
                message: "projections unavailable".into(),
                details: json!({}),
            },
            ClientError::Remote {
                code: "permission/command-unavailable".into(),
                message: "the Host offers no /permission command".into(),
                details: json!({}),
            },
        ] {
            assert!(
                unsupported.is_endpoint_unsupported(),
                "expected unsupported classification for {unsupported:?}"
            );
        }

        for supported_or_other in [
            ClientError::ConnectionClosed,
            ClientError::Protocol("malformed"),
            ClientError::HttpStatus {
                status: StatusCode::INTERNAL_SERVER_ERROR,
            },
            ClientError::Remote {
                code: "session/not-found".into(),
                message: "missing".into(),
                details: json!({}),
            },
            ClientError::Remote {
                code: "gateway/lookup-not-found".into(),
                message: "lookup not found".into(),
                details: json!({}),
            },
            ClientError::Remote {
                code: "gateway/internal".into(),
                message: "internal".into(),
                details: json!({}),
            },
            ClientError::Remote {
                code: "gateway/unauthorized".into(),
                message: "auth".into(),
                details: json!({}),
            },
        ] {
            assert!(
                !supported_or_other.is_endpoint_unsupported(),
                "did not expect unsupported classification for {supported_or_other:?}"
            );
        }
    }

    #[test]
    fn permission_catalog_parses_known_unknown_and_rejects_malformed() {
        let catalog = parse_permission_catalog(&json!({
            "options": [
                { "value": "read-only", "name": "Read only", "description": "Read files only." },
                { "value": "workspace-write", "name": "workspace-write" },
                { "value": "danger-full-access", "name": "Full access", "description": "No prompts." },
                { "value": "auto", "name": "Auto", "description": "Automated reviewer." },
                { "value": "team-future-preset", "name": "Team preset", "extraField": true }
            ],
            "defaultOptions": [
                { "value": "read-only", "name": "Read only", "description": "Read files only." },
                { "value": "workspace-write", "name": "workspace-write" },
                { "value": "danger-full-access", "name": "Full access", "description": "No prompts." }
            ],
            "defaultPreset": "workspace-write"
        }))
        .expect("parse permissionPresets/catalog");

        assert_eq!(catalog.default_preset, "workspace-write");
        assert_eq!(catalog.options.len(), 5);
        assert_eq!(catalog.default_options.len(), 3);
        assert_eq!(
            catalog.option("read-only"),
            Some(&PermissionPresetOption {
                value: "read-only".into(),
                name: "Read only".into(),
                description: Some("Read files only.".into()),
            })
        );
        assert_eq!(
            catalog
                .option("workspace-write")
                .and_then(|o| o.description.as_deref()),
            None
        );
        assert!(catalog.is_selectable("auto"));
        assert!(catalog.is_selectable("team-future-preset"));
        assert!(!catalog.is_selectable(PERMISSION_PRESET_CUSTOM));
        assert!(!catalog.is_selectable("missing"));

        for malformed in [
            json!(null),
            json!([]),
            json!({ "options": [], "defaultOptions": [] }),
            json!({ "options": [], "defaultOptions": [], "defaultPreset": "" }),
            json!({ "options": "bad", "defaultOptions": [], "defaultPreset": "workspace-write" }),
            json!({
                "options": [{ "value": "", "name": "Empty" }],
                "defaultOptions": [],
                "defaultPreset": "workspace-write"
            }),
            json!({
                "options": [{ "value": "read-only", "name": "" }],
                "defaultOptions": [],
                "defaultPreset": "workspace-write"
            }),
            json!({
                "options": [{ "value": "read-only", "name": "Read only", "description": 42 }],
                "defaultOptions": [],
                "defaultPreset": "workspace-write"
            }),
            json!({
                "options": [
                    { "value": "read-only", "name": "Read only" },
                    { "value": "read-only", "name": "Duplicate" }
                ],
                "defaultOptions": [],
                "defaultPreset": "workspace-write"
            }),
        ] {
            assert!(
                matches!(
                    parse_permission_catalog(&malformed),
                    Err(ClientError::Protocol(_))
                ),
                "expected protocol error for malformed permissionPresets/catalog: {malformed}"
            );
        }
    }

    #[test]
    fn permission_selection_parses_known_auto_custom_and_rejects_malformed() {
        let workspace = parse_permission_selection(&json!({ "currentValue": "workspace-write" }))
            .expect("parse workspace-write");
        assert_eq!(workspace.current_value, "workspace-write");
        assert!(!workspace.is_custom());

        let auto =
            parse_permission_selection(&json!({ "currentValue": "auto" })).expect("parse auto");
        assert_eq!(auto.current_value, "auto");
        assert!(!auto.is_custom());

        let custom =
            parse_permission_selection(&json!({ "currentValue": "custom" })).expect("parse custom");
        assert_eq!(custom.current_value, "custom");
        assert!(custom.is_custom());

        let snapshot = parse_session_projections(&json!({
            "kind": "sequenced",
            "asOfSeq": 4,
            "values": {
                "permissions": { "currentValue": "read-only" }
            }
        }))
        .expect("parse projections")
        .expect("non-null projections");
        assert_eq!(
            snapshot.permission_selection().expect("read permissions"),
            Some(PermissionSelection {
                current_value: "read-only".into(),
            })
        );

        let absent = parse_session_projections(&json!({
            "kind": "sequenced",
            "asOfSeq": 0,
            "values": {}
        }))
        .expect("parse empty projections")
        .expect("non-null projections");
        assert_eq!(
            absent.permission_selection().expect("absent permissions"),
            None
        );

        for malformed in [
            json!(null),
            json!("workspace-write"),
            json!({}),
            json!({ "currentValue": "" }),
            json!({ "currentValue": 123 }),
        ] {
            assert!(
                matches!(
                    parse_permission_selection(&malformed),
                    Err(ClientError::Protocol(_))
                ),
                "expected protocol error for malformed permissions projection: {malformed}"
            );
        }
    }

    #[test]
    fn execute_command_args_and_response_parse_matched_error_and_not_matched() {
        assert_eq!(
            execute_command_args("session-1", "/permission read-only", &[]),
            json!({
                "agentId": "session-1",
                "line": "/permission read-only",
                "submittedAttachments": [],
            })
        );

        let sensitive = Sensitive::new(&["secret-token"]);
        assert_eq!(
            parse_command_execute_response(&Value::Null, &sensitive)
                .expect("parse null command execution"),
            CommandExecuteResponse::NotMatched
        );

        let success = parse_command_execute_response(
            &json!({
                "commandId": "cmd-abc-1",
                "result": {
                    "kind": "success",
                    "text": "preset read-only",
                    "sourceEventSeq": 7
                }
            }),
            &sensitive,
        )
        .expect("parse success command execution");
        assert_eq!(
            success,
            CommandExecuteResponse::Matched {
                command_id: "cmd-abc-1".into(),
                result: CommandExecuteOutcome::Success {
                    text: Some("preset read-only".into()),
                    source_event_seq: Some(7),
                },
            }
        );

        let success_minimal = parse_command_execute_response(
            &json!({
                "commandId": "cmd-abc-2",
                "result": { "kind": "success" }
            }),
            &sensitive,
        )
        .expect("parse minimal success");
        assert_eq!(
            success_minimal,
            CommandExecuteResponse::Matched {
                command_id: "cmd-abc-2".into(),
                result: CommandExecuteOutcome::Success {
                    text: None,
                    source_event_seq: None,
                },
            }
        );

        let err_outcome = parse_command_execute_response(
            &json!({
                "commandId": "cmd-abc-3",
                "result": {
                    "kind": "error",
                    "text": "unknown preset secret-token"
                }
            }),
            &sensitive,
        )
        .expect("parse error command execution");
        assert_eq!(
            err_outcome,
            CommandExecuteResponse::Matched {
                command_id: "cmd-abc-3".into(),
                result: CommandExecuteOutcome::Error {
                    text: "unknown preset [redacted]".into(),
                },
            }
        );

        for malformed in [
            json!("bad"),
            json!({}),
            json!({ "commandId": "", "result": { "kind": "success" } }),
            json!({ "commandId": "cmd-1" }),
            json!({ "commandId": "cmd-1", "result": { "kind": "other" } }),
            json!({ "commandId": "cmd-1", "result": { "kind": "error", "text": "" } }),
            json!({ "commandId": "cmd-1", "result": { "kind": "success", "sourceEventSeq": -1 } }),
            json!({ "commandId": "cmd-1", "result": { "kind": "success", "text": 42 } }),
        ] {
            assert!(
                matches!(
                    parse_command_execute_response(&malformed, &sensitive),
                    Err(ClientError::Protocol(_))
                ),
                "expected protocol error for malformed commands/execute response: {malformed}"
            );
        }
    }

    #[test]
    fn permission_preset_validation_rejects_whitespace_control_custom_and_injection() {
        for valid in [
            "read-only",
            "workspace-write",
            "danger-full-access",
            "auto",
            "team_strict.v2",
            "org:custom-1",
        ] {
            assert_eq!(
                permission_preset_command_line(valid).expect("valid preset"),
                format!("/permission {valid}")
            );
        }

        let oversized = "a".repeat(MAX_PERMISSION_PRESET_BYTES + 1);
        for invalid in [
            "",
            " ",
            "read-only ",
            " read-only",
            "read-only /compact",
            "read-only\n/compact",
            "read-only\r\n/compact",
            "read-only\tworkspace-write",
            "read-only\0",
            "read-only\x1b[31m",
            "/compact",
            "/permission read-only",
            "read-only/compact",
            "read-only\\compact",
            "-read-only",
            ".read-only",
            "read-only\"extra\"",
            "read-only'extra'",
            "read-only;compact",
            "\u{FEFF}read-only",
            "read\u{202E}only",
            PERMISSION_PRESET_CUSTOM,
            oversized.as_str(),
        ] {
            assert!(
                matches!(
                    permission_preset_command_line(invalid),
                    Err(ClientError::Protocol(_))
                ),
                "expected rejection for invalid preset {invalid:?}"
            );
        }
    }

    #[test]
    fn host_event_parses_permission_presets_catalog_changed() {
        assert_eq!(
            parse_host_event(
                &json!({
                    "type": "emit",
                    "event": "permission-presets/catalog-changed",
                    "args": []
                }),
                "client-1"
            )
            .expect("parse permission-presets/catalog-changed"),
            HostEvent::PermissionPresetsCatalogChanged
        );
        assert_eq!(
            parse_host_event(
                &json!({
                    "type": "emit",
                    "event": "permission-presets/catalog-changed"
                }),
                "client-1"
            )
            .expect("parse payload-free permission-presets/catalog-changed"),
            HostEvent::PermissionPresetsCatalogChanged
        );
        // Other emit events remain generic HostEvent::Emit.
        assert_eq!(
            parse_host_event(
                &json!({
                    "type": "emit",
                    "event": "custom/notify",
                    "args": []
                }),
                "client-1"
            )
            .expect("parse other emit"),
            HostEvent::Emit {
                event: "custom/notify".into(),
                args: json!([]),
            }
        );
    }

    #[test]
    fn slash_command_list_parsing_validates_descriptors() {
        let parsed = parse_command_list(&json!([
            {
                "definitionId": "@deepseek-ai/dsh-command-compact",
                "name": "compact",
                "description": "Compact older conversation history"
            },
            {
                "definitionId": "@deepseek-ai/dsh-command-goal",
                "name": "goal",
                "description": "Set or view the goal",
                "input": {
                    "hint": "[<objective>|clear]",
                    "attachments": true
                }
            },
            {
                "name": "custom",
                "description": "Custom plugin command",
                "input": {
                    "hint": "<arg>"
                }
            }
        ]))
        .expect("parse commands/list");
        assert_eq!(
            parsed,
            vec![
                CommandDescriptor {
                    definition_id: Some("@deepseek-ai/dsh-command-compact".into()),
                    name: "compact".into(),
                    description: "Compact older conversation history".into(),
                    input: None,
                },
                CommandDescriptor {
                    definition_id: Some("@deepseek-ai/dsh-command-goal".into()),
                    name: "goal".into(),
                    description: "Set or view the goal".into(),
                    input: Some(CommandInputDescriptor {
                        hint: "[<objective>|clear]".into(),
                        attachments: true,
                    }),
                },
                CommandDescriptor {
                    definition_id: None,
                    name: "custom".into(),
                    description: "Custom plugin command".into(),
                    input: Some(CommandInputDescriptor {
                        hint: "<arg>".into(),
                        attachments: false,
                    }),
                },
            ]
        );
        assert!(!parsed[0].accepts_attachments());
        assert!(parsed[1].accepts_attachments());
        assert!(!parsed[2].accepts_attachments());

        for malformed in [
            json!({}),
            json!(["not-an-object"]),
            json!([{ "name": "", "description": "x" }]),
            json!([{ "name": "ok" }]),
            json!([{ "definitionId": "", "name": "ok", "description": "x" }]),
            json!([{ "definitionId": 42, "name": "ok", "description": "x" }]),
            json!([{ "name": "ok", "description": "x", "input": "bad" }]),
            json!([{ "name": "ok", "description": "x", "input": {} }]),
            json!([{ "name": "ok", "description": "x", "input": { "hint": "<x>", "attachments": "yes" } }]),
        ] {
            assert!(
                matches!(
                    parse_command_list(&malformed),
                    Err(ClientError::Protocol(_))
                ),
                "expected protocol error for malformed commands/list: {malformed}"
            );
        }
    }

    #[test]
    fn slash_command_host_event_attachments_and_endpoint_unsupported() {
        // `commands/change` parses to strongly-typed `HostEvent::CommandsChanged`.
        assert_eq!(
            parse_host_event(
                &json!({
                    "type": "emit",
                    "event": "commands/change",
                    "args": []
                }),
                "client-1"
            )
            .expect("parse commands/change with empty args"),
            HostEvent::CommandsChanged
        );
        assert_eq!(
            parse_host_event(
                &json!({
                    "type": "emit",
                    "event": "commands/change"
                }),
                "client-1"
            )
            .expect("parse payload-free commands/change"),
            HostEvent::CommandsChanged
        );

        // `submittedAttachments` wire serialization preserves exact dsh-commands schema.
        let attachments = vec![
            CommandSubmitAttachment::File {
                receipt_id: "rcpt-1".into(),
            },
            CommandSubmitAttachment::Image {
                media_type: "image/png".into(),
                data: "iVBORw0KGgo=".into(),
                name: None,
            },
            CommandSubmitAttachment::Image {
                media_type: "image/webp".into(),
                data: "UklGRg==".into(),
                name: Some("diagram.webp".into()),
            },
        ];
        assert_eq!(
            execute_command_args("session-9", "/goal ship it", &attachments),
            json!({
                "agentId": "session-9",
                "line": "/goal ship it",
                "submittedAttachments": [
                    { "type": "file", "receiptId": "rcpt-1" },
                    { "type": "image", "mediaType": "image/png", "data": "iVBORw0KGgo=" },
                    { "type": "image", "mediaType": "image/webp", "data": "UklGRg==", "name": "diagram.webp" },
                ]
            })
        );

        // Endpoint unsupported detection covers missing commands endpoints and cancellation helper.
        for code in [
            "gateway/not-found",
            "gateway/invocation-unavailable",
            "gateway/service-unavailable",
            "gateway/method-unavailable",
            "gateway/definition-unavailable",
        ] {
            assert!(
                ClientError::Remote {
                    code: code.into(),
                    message: "missing".into(),
                    details: json!({}),
                }
                .is_endpoint_unsupported(),
                "expected {code} to classify as endpoint unsupported"
            );
        }
        assert!(
            ClientError::HttpStatus {
                status: StatusCode::NOT_FOUND,
            }
            .is_endpoint_unsupported()
        );
        let cancelled = ClientError::Remote {
            code: "gateway/cancelled".into(),
            message: "aborted".into(),
            details: json!({}),
        };
        assert!(cancelled.is_cancelled());
        assert!(!cancelled.is_endpoint_unsupported());
    }

    #[tokio::test]
    #[allow(clippy::too_many_lines)]
    async fn slash_command_http_rpc_supports_list_attachments_custom_timeout_and_drop_cancel() {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind slash command stub");
        let addr = listener.local_addr().expect("stub addr");
        let recorded = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let recorded_server = Arc::clone(&recorded);
        let dropped_notify = Arc::new(tokio::sync::Notify::new());
        let dropped_server = Arc::clone(&dropped_notify);
        let hold_started = Arc::new(tokio::sync::Notify::new());
        let hold_started_server = Arc::clone(&hold_started);

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let recorded = Arc::clone(&recorded_server);
                let dropped_notify = Arc::clone(&dropped_server);
                let hold_started = Arc::clone(&hold_started_server);
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    let header_end = loop {
                        let n = stream.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break pos + 4;
                        }
                    };
                    let headers = String::from_utf8_lossy(&buf[..header_end]);
                    let content_length = headers
                        .lines()
                        .find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse::<usize>().ok())?
                        })
                        .unwrap_or(0);
                    while buf.len() < header_end + content_length {
                        let n = stream.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                    }
                    let req: Value =
                        serde_json::from_slice(&buf[header_end..header_end + content_length])
                            .expect("parse rpc request");
                    let rpc_id = req["rpcId"].as_str().expect("rpcId").to_owned();
                    let method = req["method"].as_str().expect("method").to_owned();
                    let args = req["payload"]["args"].clone();
                    recorded
                        .lock()
                        .expect("lock recorded")
                        .push((method.clone(), args.clone()));

                    let result = match method.as_str() {
                        "commands/list" => json!({
                            "ok": true,
                            "value": [{
                                "definitionId": "@deepseek-ai/dsh-command-compact",
                                "name": "compact",
                                "description": "Compact older conversation history"
                            }]
                        }),
                        "commands/execute" => {
                            let line = args["line"].as_str().unwrap_or("");
                            if line == "/slow-default" {
                                // Exceeds tiny `request_timeout` (30ms) but succeeds under `command_timeout`.
                                tokio::time::sleep(Duration::from_millis(80)).await;
                                json!({
                                    "ok": true,
                                    "value": {
                                        "commandId": "cmd-slow-1",
                                        "result": {
                                            "kind": "success",
                                            "text": "compacted",
                                            "sourceEventSeq": 12
                                        }
                                    }
                                })
                            } else if line == "/hang" {
                                hold_started.notify_one();
                                // Wait until the client drops the HTTP request (EOF on socket).
                                let mut probe = [0u8; 16];
                                let _ = stream.read(&mut probe).await;
                                dropped_notify.notify_one();
                                return;
                            } else if line == "/missing" {
                                json!({ "ok": true, "value": Value::Null })
                            } else {
                                json!({
                                    "ok": true,
                                    "value": {
                                        "commandId": "cmd-err-1",
                                        "result": { "kind": "error", "text": "invalid argument" }
                                    }
                                })
                            }
                        }
                        _ => json!({
                            "ok": false,
                            "error": {
                                "code": "gateway/not-found",
                                "message": "unknown",
                                "details": {}
                            }
                        }),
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
                });
            }
        });

        let (commands, _rx) = mpsc::channel(1);
        let client = DshClient {
            http: reqwest::Client::builder()
                .redirect(Policy::none())
                .build()
                .expect("build http client"),
            base_url: Url::parse(&format!("http://{addr}/")).expect("base url"),
            cookie: Cookie("dsh_session=test".to_owned()),
            sensitive: Arc::new(sensitive()),
            config: DshClientConfig {
                request_timeout: Duration::from_millis(30),
                stream_open_timeout: Duration::from_secs(1),
            },
            next_id: AtomicU64::new(1),
            commands,
            shared: Arc::new(MuxShared::new()),
            events: None,
            client_id: "test-client".to_owned(),
            task: None,
        };

        // 1. `list_commands` sends `{ agentId }` and decodes descriptors.
        let list = client
            .list_commands("session-42")
            .await
            .expect("list commands");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "compact");
        assert_eq!(
            list[0].definition_id.as_deref(),
            Some("@deepseek-ai/dsh-command-compact")
        );

        // 2. `execute_command_with_attachments` uses long-running command timeout (> 30ms request_timeout).
        let slow = client
            .execute_command_with_attachments(
                "session-42",
                "/slow-default",
                &[CommandSubmitAttachment::File {
                    receipt_id: "rcpt-9".into(),
                }],
            )
            .await
            .expect("long-running command must exceed short request_timeout");
        assert_eq!(
            slow,
            CommandExecuteResponse::Matched {
                command_id: "cmd-slow-1".into(),
                result: CommandExecuteOutcome::Success {
                    text: Some("compacted".into()),
                    source_event_seq: Some(12),
                },
            }
        );

        // 3. `execute_command_with_timeout` honors an explicit shorter deadline.
        let timed_out = client
            .execute_command_with_timeout(
                "session-42",
                "/slow-default",
                &[],
                Duration::from_millis(15),
            )
            .await;
        assert!(matches!(timed_out, Err(ClientError::Timeout { .. })));

        // 4. NotMatched and handler Error responses round-trip cleanly.
        assert_eq!(
            client
                .execute_command("session-42", "/missing")
                .await
                .expect("not matched"),
            CommandExecuteResponse::NotMatched
        );
        assert_eq!(
            client
                .execute_command("session-42", "/bad")
                .await
                .expect("handler error"),
            CommandExecuteResponse::Matched {
                command_id: "cmd-err-1".into(),
                result: CommandExecuteOutcome::Error {
                    text: "invalid argument".into(),
                },
            }
        );

        // 5. Dropping an in-flight command future closes the HTTP request so the Host sees abort.
        {
            let fut = client.execute_command("session-42", "/hang");
            tokio::pin!(fut);
            tokio::select! {
                _ = &mut fut => panic!("hanging command should not settle before drop"),
                () = hold_started.notified() => {}
            }
        }
        timeout(Duration::from_secs(2), dropped_notify.notified())
            .await
            .expect("dropping execute_command future must close HTTP connection on Host");

        // Verify recorded wire payloads.
        let calls = recorded.lock().expect("lock recorded").clone();
        assert_eq!(calls[0].0, "commands/list");
        assert_eq!(calls[0].1, json!({ "agentId": "session-42" }));
        assert_eq!(calls[1].0, "commands/execute");
        assert_eq!(
            calls[1].1,
            json!({
                "agentId": "session-42",
                "line": "/slow-default",
                "submittedAttachments": [{ "type": "file", "receiptId": "rcpt-9" }]
            })
        );

        server.abort();
    }

    fn attachment_test_client(base_url: Url) -> DshClient {
        let (commands, _rx) = mpsc::channel(1);
        DshClient {
            http: reqwest::Client::builder()
                .redirect(Policy::none())
                .build()
                .expect("build http client"),
            base_url,
            cookie: Cookie("dsh_session=secret-cookie".to_owned()),
            sensitive: Arc::new(sensitive()),
            config: DshClientConfig {
                request_timeout: Duration::from_secs(5),
                stream_open_timeout: Duration::from_secs(1),
            },
            next_id: AtomicU64::new(1),
            commands,
            shared: Arc::new(MuxShared::new()),
            events: None,
            client_id: "test-client".to_owned(),
            task: None,
        }
    }

    async fn read_http_request(
        stream: &mut tokio::net::TcpStream,
    ) -> (String, Vec<(String, String)>, Vec<u8>) {
        use tokio::io::AsyncReadExt as _;

        let mut buf = Vec::new();
        let mut chunk = [0_u8; 4096];
        let header_end = loop {
            let n = stream.read(&mut chunk).await.expect("read request headers");
            assert!(n > 0, "unexpected EOF reading HTTP headers");
            buf.extend_from_slice(&chunk[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos;
            }
        };
        let header_text = String::from_utf8_lossy(&buf[..header_end]).into_owned();
        let mut lines = header_text.split("\r\n");
        let request_line = lines.next().expect("request line").to_owned();
        let mut headers = Vec::new();
        let mut content_length: Option<usize> = None;
        let mut chunked = false;
        for line in lines {
            if let Some((name, value)) = line.split_once(':') {
                let lower = name.trim().to_ascii_lowercase();
                let val = value.trim().to_owned();
                if lower == "content-length" {
                    content_length = val.parse().ok();
                } else if lower == "transfer-encoding"
                    && val.to_ascii_lowercase().contains("chunked")
                {
                    chunked = true;
                }
                headers.push((lower, val));
            }
        }
        let mut body = buf[header_end + 4..].to_vec();
        if let Some(expected) = content_length {
            while body.len() < expected {
                let n = stream.read(&mut chunk).await.expect("read request body");
                assert!(n > 0, "unexpected EOF reading fixed-length body");
                body.extend_from_slice(&chunk[..n]);
            }
            body.truncate(expected);
        } else if chunked {
            let mut decoded = Vec::new();
            let mut cursor = 0;
            loop {
                while !body[cursor..].windows(2).any(|w| w == b"\r\n") {
                    let n = stream.read(&mut chunk).await.expect("read chunk size");
                    assert!(n > 0, "unexpected EOF reading chunk size");
                    body.extend_from_slice(&chunk[..n]);
                }
                let line_rel = body[cursor..]
                    .windows(2)
                    .position(|w| w == b"\r\n")
                    .expect("chunk size crlf");
                let size_str = std::str::from_utf8(&body[cursor..cursor + line_rel])
                    .expect("utf8 chunk size")
                    .split(';')
                    .next()
                    .unwrap_or("")
                    .trim();
                let size = usize::from_str_radix(size_str, 16).expect("hex chunk size");
                cursor += line_rel + 2;
                if size == 0 {
                    break;
                }
                while body.len() < cursor + size + 2 {
                    let n = stream.read(&mut chunk).await.expect("read chunk payload");
                    assert!(n > 0, "unexpected EOF reading chunk payload");
                    body.extend_from_slice(&chunk[..n]);
                }
                decoded.extend_from_slice(&body[cursor..cursor + size]);
                cursor += size + 2;
            }
            body = decoded;
        }
        (request_line, headers, body)
    }

    #[test]
    fn attachment_base64_decode_validates_padded_unpadded_and_malformed_inputs() {
        assert_eq!(decode_base64("").expect("empty"), b"");
        assert_eq!(decode_base64("Zg==").expect("1 byte padded"), b"f");
        assert_eq!(decode_base64("Zm8=").expect("2 bytes padded"), b"fo");
        assert_eq!(decode_base64("Zm9v").expect("3 bytes"), b"foo");
        assert_eq!(decode_base64("Zm9vYmFy").expect("6 bytes"), b"foobar");
        // Unpadded RFC 4648 forms.
        assert_eq!(decode_base64("Zg").expect("1 byte unpadded"), b"f");
        assert_eq!(decode_base64("Zm8").expect("2 bytes unpadded"), b"fo");

        // Full byte spectrum round-trip across every remainder length (0, 1, 2).
        let all_bytes: Vec<u8> = (0_u8..=255_u8).collect();
        for len in [0, 1, 2, 3, 4, 254, 255, 256] {
            let slice = &all_bytes[..len];
            let encoded = encode_base64(slice);
            assert_eq!(decode_base64(&encoded).expect("round-trip"), slice);
            let unpadded = encoded.trim_end_matches('=');
            assert_eq!(decode_base64(unpadded).expect("unpadded round-trip"), slice);
        }

        for invalid in [
            "A",      // rem == 1
            "AAAAA",  // rem == 1
            "==",     // padding without multiple-of-4 length
            "QQ=",    // padding without multiple-of-4 length
            "====",   // padding in first quad position
            "A===",   // 3 padding chars
            "AA=A",   // interior padding
            "Zg===",  // excess padding
            "Zh==",   // non-zero trailing bits (rem == 2)
            "Zm9=",   // non-zero trailing bits (rem == 3)
            "Zh",     // non-zero trailing bits unpadded
            "Zm9",    // non-zero trailing bits unpadded
            "Zm 9v",  // whitespace
            "Zm\n9v", // newline
            "Zm_v",   // base64url char rejected by standard alphabet
            "Zm-v",   // base64url char rejected by standard alphabet
            "Zm\u{00e9}v",
        ] {
            assert!(
                matches!(decode_base64(invalid), Err(ClientError::Protocol(_))),
                "expected invalid base64 to be rejected: {invalid:?}"
            );
        }
    }

    #[test]
    fn attachment_upload_url_encodes_query_params_and_rejects_empty_session() {
        let base = Url::parse("http://127.0.0.1:8080/").expect("base url");
        let encoded_url = build_upload_file_binary_url(
            &base,
            "sess/1&2",
            Some("my report #1.png"),
            Some("image/png"),
        )
        .expect("build url");
        assert_eq!(encoded_url.path(), "/api/session/uploadFileBinary");
        let query_pairs: HashMap<String, String> = encoded_url
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        assert_eq!(
            query_pairs.get("sessionId").map(String::as_str),
            Some("sess/1&2")
        );
        assert_eq!(
            query_pairs.get("name").map(String::as_str),
            Some("my report #1.png")
        );
        assert_eq!(
            query_pairs.get("mediaType").map(String::as_str),
            Some("image/png")
        );
        assert!(matches!(
            build_upload_file_binary_url(&base, "", Some("a.txt"), None),
            Err(ClientError::Protocol(_))
        ));
        let normalized_url = build_upload_file_binary_url(&base, "sess-1", Some(""), Some(""))
            .expect("empty optional params normalize to omitted");
        let normalized_pairs: HashMap<String, String> = normalized_url
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        assert_eq!(normalized_pairs.len(), 1);
        assert_eq!(
            normalized_pairs.get("sessionId").map(String::as_str),
            Some("sess-1")
        );
    }

    async fn spawn_upload_mock_server() -> (
        std::net::SocketAddr,
        Arc<Mutex<Vec<(String, String, Vec<u8>)>>>,
        JoinHandle<()>,
    ) {
        use tokio::io::AsyncWriteExt as _;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind upload mock server");
        let addr = listener.local_addr().expect("local addr");
        let recorded = Arc::new(Mutex::new(Vec::<(String, String, Vec<u8>)>::new()));
        let recorded_srv = Arc::clone(&recorded);

        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let recorded_req = Arc::clone(&recorded_srv);
                tokio::spawn(async move {
                    let (request_line, headers, body) = read_http_request(&mut stream).await;
                    let cookie = headers
                        .iter()
                        .find(|(k, _)| k == "cookie")
                        .map_or_default(|(_, v)| v.clone());
                    let content_type = headers
                        .iter()
                        .find(|(k, _)| k == "content-type")
                        .map_or_default(|(_, v)| v.clone());
                    assert_eq!(cookie, "dsh_session=secret-cookie");
                    assert_eq!(content_type, "application/octet-stream");

                    let target = request_line.split_whitespace().nth(1).unwrap_or("");
                    recorded_req.lock().expect("lock recorded").push((
                        target.to_owned(),
                        content_type,
                        body.clone(),
                    ));
                    let full_url = Url::parse(&format!("http://localhost{target}")).expect("url");
                    let params: HashMap<String, String> = full_url
                        .query_pairs()
                        .map(|(k, v)| (k.into_owned(), v.into_owned()))
                        .collect();
                    let name = params.get("name").cloned().unwrap_or_default();

                    let (status, json_body) = match params.get("mediaType").map(String::as_str) {
                        None => (
                            "200 OK",
                            json!({
                                "ok": true,
                                "value": {
                                    "receiptId": "rcpt-file-1",
                                    "file": { "attachmentId": "sha256:filehash", "name": name, "bytes": body.len() }
                                }
                            }),
                        ),
                        Some("image/png") => (
                            "200 OK",
                            json!({
                                "ok": true,
                                "value": {
                                    "receiptId": "rcpt-img-1",
                                    "image": {
                                        "attachmentId": "sha256:imghash",
                                        "mediaType": "image/png",
                                        "bytes": body.len(),
                                        "width": 640,
                                        "height": 480,
                                        "name": name,
                                        "originalDimensions": { "width": 1280, "height": 960 }
                                    }
                                }
                            }),
                        ),
                        Some("image/svg+xml") => (
                            "200 OK",
                            json!({
                                "ok": false,
                                "error": {
                                    "code": "session/attachment-invalid",
                                    "message": "bad type secret-token",
                                    "details": { "reason": "UNSUPPORTED_IMAGE_TYPE" }
                                }
                            }),
                        ),
                        Some("image/wrong-shape") => (
                            "200 OK",
                            json!({
                                "ok": true,
                                "value": {
                                    "receiptId": "rcpt-mismatch",
                                    "file": { "attachmentId": "sha256:x", "name": "a", "bytes": 1 }
                                }
                            }),
                        ),
                        _ => ("415 Unsupported Media Type", json!({})),
                    };
                    let body_str = json_body.to_string();
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_str}",
                        body_str.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });
        (addr, recorded, server)
    }

    #[tokio::test]
    async fn attachment_upload_file_binary_parses_file_image_and_errors() {
        let (addr, recorded, server) = spawn_upload_mock_server().await;
        let client = attachment_test_client(Url::parse(&format!("http://{addr}/")).expect("url"));

        let uploaded_file = client
            .upload_file_bytes(
                "sess-1",
                Some("notes & more.txt"),
                None,
                b"hello file".to_vec(),
            )
            .await
            .expect("raw file upload");
        assert_eq!(uploaded_file.receipt_id(), "rcpt-file-1");
        assert_eq!(
            uploaded_file,
            UploadedAttachment::File(UploadedFileReceipt {
                receipt_id: "rcpt-file-1".to_owned(),
                file: FileAttachmentRef {
                    attachment_id: "sha256:filehash".to_owned(),
                    name: "notes & more.txt".to_owned(),
                    bytes: 10,
                },
            })
        );

        let uploaded_image = client
            .upload_file_bytes(
                "sess-1",
                Some("shot.png"),
                Some("image/png"),
                vec![0x89, 0x50, 0x4e, 0x47],
            )
            .await
            .expect("image upload");
        assert_eq!(uploaded_image.receipt_id(), "rcpt-img-1");
        assert_eq!(
            uploaded_image,
            UploadedAttachment::Image(UploadedImageReceipt {
                receipt_id: "rcpt-img-1".to_owned(),
                image: ImageAttachmentRef {
                    attachment_id: "sha256:imghash".to_owned(),
                    media_type: "image/png".to_owned(),
                    bytes: 4,
                    width: 640,
                    height: 480,
                    name: Some("shot.png".to_owned()),
                    original_dimensions: Some((1280, 960)),
                },
            })
        );

        let rejected = client
            .upload_file_bytes("sess-1", None, Some("image/svg+xml"), b"<svg/>".to_vec())
            .await
            .expect_err("unsupported image type must error");
        assert_eq!(
            rejected.attachment_error_reason(),
            Some(AttachmentErrorReason::UnsupportedImageType)
        );
        assert!(!rejected.to_string().contains("secret-token"));

        let wrong_shape = client
            .upload_file_bytes("sess-1", None, Some("image/wrong-shape"), vec![1])
            .await
            .expect_err("mismatched receipt shape must error");
        assert!(matches!(wrong_shape, ClientError::Protocol(_)));

        let status_err = client
            .upload_file_bytes("sess-1", None, Some("application/x-bad"), vec![1])
            .await
            .expect_err("non-200 status must error");
        assert_eq!(
            status_err,
            ClientError::HttpStatus {
                status: StatusCode::UNSUPPORTED_MEDIA_TYPE
            }
        );

        let seen = recorded.lock().expect("lock recorded").clone();
        assert_eq!(seen[0].2, b"hello file");
        assert_eq!(seen[1].2, vec![0x89, 0x50, 0x4e, 0x47]);

        server.abort();
    }

    #[tokio::test]
    async fn attachment_upload_file_binary_normalizes_empty_name_and_media_type() {
        let (addr, _recorded, server) = spawn_upload_mock_server().await;
        let client = attachment_test_client(Url::parse(&format!("http://{addr}/")).expect("url"));

        let empty_media_type_file = client
            .upload_file_bytes(
                "sess-1",
                Some("plain.txt"),
                Some(""),
                b"plain bytes".to_vec(),
            )
            .await
            .expect("empty mediaType must normalize to file upload");
        assert!(matches!(
            empty_media_type_file,
            UploadedAttachment::File(UploadedFileReceipt { ref receipt_id, .. })
                if receipt_id == "rcpt-file-1"
        ));

        let empty_name_image = client
            .upload_file_bytes(
                "sess-1",
                Some(""),
                Some("image/png"),
                vec![0x89, 0x50, 0x4e, 0x47],
            )
            .await
            .expect("empty image name normalizes to None");
        assert!(matches!(
            empty_name_image,
            UploadedAttachment::Image(UploadedImageReceipt {
                image: ImageAttachmentRef { name: None, .. },
                ..
            })
        ));

        server.abort();
    }

    #[tokio::test]
    async fn attachment_upload_file_path_streams_file_bytes() {
        use tokio::io::AsyncWriteExt as _;

        let temp_dir =
            std::env::temp_dir().join(format!("metis-upload-stream-test-{}", std::process::id()));
        std::fs::create_dir_all(&temp_dir).expect("create temp dir");
        let file_path = temp_dir.join("stream sample.bin");
        let payload: Vec<u8> = (0..(FILE_UPLOAD_CHUNK_BYTES * 2 + 137))
            .map(|i| u8::try_from(i % 251).expect("mod 251 fits u8"))
            .collect();
        std::fs::write(&file_path, &payload).expect("write temp file");

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind stream upload server");
        let addr = listener.local_addr().expect("local addr");
        let received = Arc::new(Mutex::new((String::new(), Vec::<u8>::new())));
        let received_srv = Arc::clone(&received);

        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("accept upload");
            let (request_line, _, body) = read_http_request(&mut stream).await;
            let target = request_line
                .split_whitespace()
                .nth(1)
                .unwrap_or("")
                .to_owned();
            *received_srv.lock().expect("lock received") = (target, body.clone());
            let body_str = json!({
                "ok": true,
                "value": {
                    "receiptId": "rcpt-stream-1",
                    "file": {
                        "attachmentId": "sha256:streamed",
                        "name": "stream sample.bin",
                        "bytes": body.len(),
                    }
                }
            })
            .to_string();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_str}",
                body_str.len()
            );
            let _ = stream.write_all(response.as_bytes()).await;
        });

        let client = attachment_test_client(Url::parse(&format!("http://{addr}/")).expect("url"));
        let receipt = client
            .upload_file_path("sess-stream", &file_path, None, None)
            .await
            .expect("stream file upload");
        assert_eq!(receipt.receipt_id(), "rcpt-stream-1");

        let (target, got_bytes) = received.lock().expect("lock received").clone();
        let parsed = Url::parse(&format!("http://localhost{target}")).expect("url");
        let name_param = parsed
            .query_pairs()
            .find(|(k, _)| k == "name")
            .map(|(_, v)| v.into_owned());
        assert_eq!(name_param.as_deref(), Some("stream sample.bin"));
        assert_eq!(got_bytes, payload);

        let missing = client
            .upload_file_path(
                "sess-stream",
                &temp_dir.join("does-not-exist.bin"),
                None,
                None,
            )
            .await
            .expect_err("missing file must fail");
        assert!(matches!(
            missing,
            ClientError::LocalIo {
                operation: "file upload open",
                kind: std::io::ErrorKind::NotFound,
                ..
            }
        ));
        assert_eq!(
            missing.classify(),
            TransportErrorDisposition::Terminal(TerminalErrorKind::Rejected)
        );

        let directory_err = client
            .upload_file_path("sess-stream", &temp_dir, None, None)
            .await
            .expect_err("directory must be rejected before open");
        assert!(matches!(
            directory_err,
            ClientError::LocalIo {
                operation: "file upload open",
                kind: std::io::ErrorKind::InvalidInput,
                ..
            }
        ));
        assert_eq!(
            directory_err.classify(),
            TransportErrorDisposition::Terminal(TerminalErrorKind::Rejected)
        );

        let _ = std::fs::remove_dir_all(&temp_dir);
        server.abort();
    }

    async fn spawn_attachment_readback_server(
        large_b64: Arc<String>,
        large_len: usize,
    ) -> (std::net::SocketAddr, JoinHandle<()>) {
        use tokio::io::AsyncWriteExt as _;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind attachment server");
        let addr = listener.local_addr().expect("local addr");
        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let large_b64_req = Arc::clone(&large_b64);
                tokio::spawn(async move {
                    let (_, _, body) = read_http_request(&mut stream).await;
                    let envelope: Value = serde_json::from_slice(&body).expect("json rpc");
                    let rpc_id = envelope["rpcId"].as_str().unwrap_or("").to_owned();
                    let req = &envelope["payload"]["args"]["request"];
                    let att_id = req["attachment"]["attachmentId"].as_str().unwrap_or("");
                    if att_id == "sha256:oversize" {
                        let response = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            MAX_ATTACHMENT_RPC_RESPONSE_BYTES + 1
                        );
                        let _ = stream.write_all(response.as_bytes()).await;
                        return;
                    }
                    let result = match att_id {
                        "sha256:large" => json!({
                            "ok": true,
                            "value": {
                                "attachment": {
                                    "attachmentId": "sha256:large",
                                    "mediaType": "image/png",
                                    "bytes": large_len,
                                    "width": 2048,
                                    "height": 1536,
                                    "name": "big.png",
                                    "originalDimensions": { "width": 4096, "height": 3072 }
                                },
                                "data": *large_b64_req,
                            }
                        }),
                        "sha256:bad-b64" => json!({
                            "ok": true,
                            "value": {
                                "attachment": req["attachment"].clone(),
                                "data": "not!valid=base64",
                            }
                        }),
                        "sha256:wrong-id" => json!({
                            "ok": true,
                            "value": {
                                "attachment": {
                                    "attachmentId": "sha256:other",
                                    "mediaType": "image/png",
                                    "bytes": 3,
                                    "width": 1,
                                    "height": 1,
                                },
                                "data": "Zm9v",
                            }
                        }),
                        _ => json!({
                            "ok": true,
                            "value": {
                                "attachment": {
                                    "attachmentId": "sha256:mismatch",
                                    "mediaType": "image/png",
                                    "bytes": 999,
                                    "width": 1,
                                    "height": 1,
                                },
                                "data": "Zm9v",
                            }
                        }),
                    };
                    let body_str = json!({
                        "type": "server-response",
                        "rpcId": rpc_id,
                        "result": result,
                    })
                    .to_string();
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_str}",
                        body_str.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });
        (addr, server)
    }

    #[tokio::test]
    async fn attachment_session_attachment_reads_over_4mib_payload_and_rejects_bad_base64() {
        // 3.5 MiB raw bytes -> ~4.67 MiB base64, exceeding the 4 MiB normal RPC cap.
        let large_bytes: Vec<u8> = (0..3_500_000_usize)
            .map(|i| u8::try_from((i * 31) % 256).expect("fits u8"))
            .collect();
        let large_b64 = Arc::new(encode_base64(&large_bytes));
        assert!(large_b64.len() > MAX_RPC_RESPONSE_BYTES);
        assert!(large_b64.len() < MAX_ATTACHMENT_RPC_RESPONSE_BYTES);

        let (addr, server) = spawn_attachment_readback_server(large_b64, large_bytes.len()).await;
        let client = attachment_test_client(Url::parse(&format!("http://{addr}/")).expect("url"));

        let large_ref = ImageAttachmentRef {
            attachment_id: "sha256:large".to_owned(),
            media_type: "image/png".to_owned(),
            bytes: u64::try_from(large_bytes.len()).expect("usize fits u64"),
            width: 2048,
            height: 1536,
            name: Some("big.png".to_owned()),
            original_dimensions: Some((4096, 3072)),
        };
        let fetched = client
            .session_attachment("sess-1", &large_ref)
            .await
            .expect("over-4MiB image readback must succeed");
        assert_eq!(fetched.attachment, large_ref);
        assert_eq!(fetched.bytes, large_bytes);

        let make_ref = |id: &str, bytes: u64| ImageAttachmentRef {
            attachment_id: id.to_owned(),
            media_type: "image/png".to_owned(),
            bytes,
            width: 1,
            height: 1,
            name: None,
            original_dimensions: None,
        };
        assert!(matches!(
            client
                .session_attachment("sess-1", &make_ref("sha256:bad-b64", 4))
                .await,
            Err(ClientError::Protocol(_))
        ));
        assert!(matches!(
            client
                .session_attachment("sess-1", &make_ref("sha256:mismatch", 999))
                .await,
            Err(ClientError::Protocol(_))
        ));
        assert_eq!(
            client
                .session_attachment("sess-1", &make_ref("sha256:wrong-id", 3))
                .await,
            Err(ClientError::Protocol(
                "session/attachment response attachmentId did not match request"
            ))
        );
        assert_eq!(
            client
                .session_attachment("sess-1", &make_ref("sha256:oversize", 1))
                .await,
            Err(ClientError::ResponseTooLarge {
                operation: "RPC response",
                limit: MAX_ATTACHMENT_RPC_RESPONSE_BYTES,
            })
        );

        server.abort();
    }

    #[test]
    fn attachment_image_limits_projection_parses_and_validates() {
        let limits_json = json!({
            "mediaTypes": ["image/png", "image/jpeg", "image/webp", "image/gif"],
            "maxImageBytes": 4_194_304,
            "maxImagesPerMessage": 8,
            "maxMessageImageBytes": 16_777_216,
            "maxImagePixels": 16_777_216,
            "maxImageDimension": 4096
        });
        let limits = parse_image_limits(&limits_json).expect("parse imageLimits");
        assert_eq!(
            limits,
            ImageLimitsProjection {
                media_types: vec![
                    "image/png".to_owned(),
                    "image/jpeg".to_owned(),
                    "image/webp".to_owned(),
                    "image/gif".to_owned(),
                ],
                max_image_bytes: 4_194_304,
                max_images_per_message: 8,
                max_message_image_bytes: 16_777_216,
                max_image_pixels: 16_777_216,
                max_image_dimension: 4096,
            }
        );
        let projections = SessionProjections::Sequenced(SessionProjectionBaseline {
            as_of_seq: 1,
            values: HashMap::from([("imageLimits".to_owned(), limits_json)]),
        });
        assert_eq!(projections.image_limits().expect("accessor"), Some(limits));
        let empty_projections = SessionProjections::Sequenced(SessionProjectionBaseline {
            as_of_seq: 0,
            values: HashMap::new(),
        });
        assert_eq!(empty_projections.image_limits().expect("absent"), None);
        assert!(parse_image_limits(&json!({ "mediaTypes": [] })).is_err());
        assert!(
            parse_image_limits(&json!({
                "mediaTypes": ["image/png"],
                "maxImageBytes": 0,
                "maxImagesPerMessage": 1,
                "maxMessageImageBytes": 1,
                "maxImagePixels": 1,
                "maxImageDimension": 1
            }))
            .is_err()
        );
    }

    async fn spawn_prompt_and_refs_mock_server() -> (
        std::net::SocketAddr,
        Arc<Mutex<Vec<(String, Value)>>>,
        JoinHandle<()>,
    ) {
        use tokio::io::AsyncWriteExt as _;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind rpc mock");
        let addr = listener.local_addr().expect("local addr");
        let recorded = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let recorded_srv = Arc::clone(&recorded);

        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let recorded_req = Arc::clone(&recorded_srv);
                tokio::spawn(async move {
                    let (_, _, body) = read_http_request(&mut stream).await;
                    let envelope: Value = serde_json::from_slice(&body).expect("json rpc");
                    let rpc_id = envelope["rpcId"].as_str().unwrap_or("").to_owned();
                    let method = envelope["method"].as_str().unwrap_or("").to_owned();
                    let args = envelope["payload"]["args"].clone();
                    recorded_req
                        .lock()
                        .expect("lock recorded")
                        .push((method.clone(), args.clone()));

                    let result = match method.as_str() {
                        "session/prompt" => json!({ "ok": true, "value": { "accepted": true } }),
                        "fileReferences/list" if args["query"] == "bad-kind" => {
                            json!({ "ok": true, "value": [{ "path": "a", "kind": "symlink" }] })
                        }
                        "fileReferences/list" => json!({
                            "ok": true,
                            "value": [
                                { "path": "src", "kind": "directory" },
                                { "path": "src/client.rs", "kind": "file" }
                            ]
                        }),
                        _ => json!({
                            "ok": false,
                            "error": { "code": "gateway/not-found", "message": "unknown", "details": {} }
                        }),
                    };
                    let body_str = json!({
                        "type": "server-response",
                        "rpcId": rpc_id,
                        "result": result,
                    })
                    .to_string();
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_str}",
                        body_str.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });
        (addr, recorded, server)
    }

    #[tokio::test]
    async fn attachment_prompt_parts_and_file_references_round_trip() {
        let (addr, recorded, server) = spawn_prompt_and_refs_mock_server().await;
        let client = attachment_test_client(Url::parse(&format!("http://{addr}/")).expect("url"));
        client
            .prompt_parts(
                "sess-9",
                "req-9",
                &[
                    PromptPart::Text("Check these".to_owned()),
                    PromptPart::File {
                        receipt_id: "rcpt-42".to_owned(),
                    },
                    PromptPart::Image {
                        media_type: "image/png".to_owned(),
                        data: "Zm9v".to_owned(),
                        name: Some("inline.png".to_owned()),
                    },
                ],
                PromptMode::Steer,
            )
            .await
            .expect("prompt_parts accepted");

        let refs = client
            .list_file_references("sess-9", "src")
            .await
            .expect("file references");
        assert_eq!(
            refs,
            vec![
                FileReferenceCandidate {
                    path: "src".to_owned(),
                    kind: FileReferenceKind::Directory,
                },
                FileReferenceCandidate {
                    path: "src/client.rs".to_owned(),
                    kind: FileReferenceKind::File,
                },
            ]
        );
        assert!(matches!(
            client.list_file_references("sess-9", "bad-kind").await,
            Err(ClientError::Protocol(_))
        ));

        let calls = recorded.lock().expect("lock recorded").clone();
        assert_eq!(calls[0].0, "session/prompt");
        assert_eq!(
            calls[0].1,
            json!({
                "request": {
                    "requestId": "req-9",
                    "sessionId": "sess-9",
                    "mode": "steer",
                    "content": [
                        { "type": "text", "text": "Check these" },
                        { "type": "file", "receiptId": "rcpt-42" },
                        { "type": "image", "mediaType": "image/png", "data": "Zm9v", "name": "inline.png" }
                    ]
                }
            })
        );
        assert_eq!(calls[1].0, "fileReferences/list");
        assert_eq!(calls[1].1, json!({ "agentId": "sess-9", "query": "src" }));

        server.abort();
    }

    #[test]
    fn attachment_error_reason_maps_all_dsh_codes() {
        let cases = [
            ("TOO_MANY_IMAGES", AttachmentErrorReason::TooManyImages),
            ("IMAGES_TOO_LARGE", AttachmentErrorReason::ImagesTooLarge),
            (
                "UNSUPPORTED_IMAGE_TYPE",
                AttachmentErrorReason::UnsupportedImageType,
            ),
            (
                "INVALID_IMAGE_BASE64",
                AttachmentErrorReason::InvalidImageBase64,
            ),
            ("INVALID_IMAGE", AttachmentErrorReason::InvalidImage),
            (
                "IMAGE_TYPE_MISMATCH",
                AttachmentErrorReason::ImageTypeMismatch,
            ),
            ("IMAGE_TOO_LARGE", AttachmentErrorReason::ImageTooLarge),
            (
                "IMAGE_TOO_MANY_PIXELS",
                AttachmentErrorReason::ImageTooManyPixels,
            ),
            (
                "IMAGE_DIMENSION_TOO_LARGE",
                AttachmentErrorReason::ImageDimensionTooLarge,
            ),
            (
                "MODEL_DOES_NOT_SUPPORT_IMAGES",
                AttachmentErrorReason::ModelDoesNotSupportImages,
            ),
            (
                "SUBAGENT_FILE_UNSUPPORTED",
                AttachmentErrorReason::SubagentFileUnsupported,
            ),
            ("FILE_NOT_STAGED", AttachmentErrorReason::FileNotStaged),
            (
                "INVALID_FILE_BASE64",
                AttachmentErrorReason::InvalidFileBase64,
            ),
            (
                "INVALID_ATTACHMENT_REF",
                AttachmentErrorReason::InvalidAttachmentRef,
            ),
            (
                "ATTACHMENT_CORRUPT",
                AttachmentErrorReason::AttachmentCorrupt,
            ),
            (
                "ATTACHMENT_WRITE_FAILED",
                AttachmentErrorReason::AttachmentWriteFailed,
            ),
            (
                "ATTACHMENT_NOT_FOUND",
                AttachmentErrorReason::AttachmentNotFound,
            ),
            (
                "ATTACHMENT_READ_FAILED",
                AttachmentErrorReason::AttachmentReadFailed,
            ),
            (
                "ATTACHMENT_FILES_UNSUPPORTED",
                AttachmentErrorReason::AttachmentFilesUnsupported,
            ),
            (
                "QUEUE_EDIT_NON_TEXT",
                AttachmentErrorReason::QueueEditNonText,
            ),
            (
                "FUTURE_NEW_REASON",
                AttachmentErrorReason::Other("FUTURE_NEW_REASON".to_owned()),
            ),
        ];

        for (wire, expected) in cases {
            for code in ["session/attachment-invalid", "subagent/attachment-invalid"] {
                let err = ClientError::Remote {
                    code: code.to_owned(),
                    message: "rejected".to_owned(),
                    details: json!({ "reason": wire }),
                };
                assert_eq!(err.attachment_error_reason(), Some(expected.clone()));
            }
        }

        let other_code = ClientError::Remote {
            code: "session/agent-busy".to_owned(),
            message: "busy".to_owned(),
            details: json!({ "reason": "TOO_MANY_IMAGES" }),
        };
        assert_eq!(other_code.attachment_error_reason(), None);
        let missing_reason = ClientError::Remote {
            code: "session/attachment-invalid".to_owned(),
            message: "missing".to_owned(),
            details: json!({}),
        };
        assert_eq!(missing_reason.attachment_error_reason(), None);
        assert_eq!(
            ClientError::ConnectionClosed.attachment_error_reason(),
            None
        );
    }

    #[test]
    fn attachment_queued_item_detects_non_text_parts_and_extracts_refs() {
        let text_only = SessionQueuedItem {
            id: "msg-1".to_owned(),
            placement: QueuePlacement::Queued,
            rpc_id: Some("req-1".to_owned()),
            content: vec![
                json!({ "type": "text", "text": "line 1" }),
                json!({ "type": "text", "text": "line 2" }),
            ],
        };
        assert!(!text_only.has_non_text_parts());
        assert_eq!(text_only.non_text_part_count(), 0);
        assert_eq!(text_only.file_attachments(), Vec::new());
        assert_eq!(text_only.image_attachments(), Vec::new());
        assert_eq!(text_only.text(), "line 1\nline 2");

        let mixed = SessionQueuedItem {
            id: "msg-2".to_owned(),
            placement: QueuePlacement::Queued,
            rpc_id: Some("req-2".to_owned()),
            content: vec![
                json!({ "type": "text", "text": "see attached" }),
                json!({
                    "type": "file",
                    "attachment": {
                        "attachmentId": "sha256:f1",
                        "name": "log.txt",
                        "bytes": 42
                    }
                }),
                json!({
                    "type": "image",
                    "attachment": {
                        "attachmentId": "sha256:i1",
                        "mediaType": "image/png",
                        "bytes": 128,
                        "width": 16,
                        "height": 16,
                        "name": "icon.png"
                    }
                }),
            ],
        };
        assert!(mixed.has_non_text_parts());
        assert_eq!(mixed.non_text_part_count(), 2);
        assert_eq!(
            mixed.file_attachments(),
            vec![FileAttachmentRef {
                attachment_id: "sha256:f1".to_owned(),
                name: "log.txt".to_owned(),
                bytes: 42,
            }]
        );
        assert_eq!(
            mixed.image_attachments(),
            vec![ImageAttachmentRef {
                attachment_id: "sha256:i1".to_owned(),
                media_type: "image/png".to_owned(),
                bytes: 128,
                width: 16,
                height: 16,
                name: Some("icon.png".to_owned()),
                original_dimensions: None,
            }]
        );
    }

    #[test]
    fn attachment_wire_parsers_reject_control_bidi_oversized_and_cap_candidates() {
        let bad_labels = [
            "bad\nname.txt",
            "bad\rname.txt",
            "bad\0name.txt",
            "bad\x1b[31mname.txt",
            "bad\u{202E}gpj.exe",
            "bad\u{2066}name.txt",
        ];
        for bad in bad_labels {
            assert!(
                parse_file_attachment_ref(&json!({
                    "attachmentId": "sha256:f1",
                    "name": bad,
                    "bytes": 12
                }))
                .is_err(),
                "file name should reject {bad:?}"
            );
            assert!(
                parse_image_attachment_ref(&json!({
                    "attachmentId": "sha256:i1",
                    "mediaType": "image/png",
                    "bytes": 12,
                    "width": 1,
                    "height": 1,
                    "name": bad
                }))
                .is_err(),
                "image name should reject {bad:?}"
            );
            assert!(
                parse_file_reference_candidates(&json!([
                    { "path": bad, "kind": "file" }
                ]))
                .is_err(),
                "file reference path should reject {bad:?}"
            );
        }

        let oversized_name = "a".repeat(MAX_ATTACHMENT_NAME_BYTES + 1);
        assert!(
            parse_file_attachment_ref(&json!({
                "attachmentId": "sha256:f1",
                "name": oversized_name,
                "bytes": 12
            }))
            .is_err()
        );
        assert!(
            parse_image_attachment_ref(&json!({
                "attachmentId": "sha256:i1",
                "mediaType": "image/png",
                "bytes": 12,
                "width": 1,
                "height": 1,
                "name": oversized_name
            }))
            .is_err()
        );

        let oversized_path = "p".repeat(MAX_FILE_REFERENCE_PATH_BYTES + 1);
        assert!(
            parse_file_reference_candidates(&json!([
                { "path": oversized_path, "kind": "file" }
            ]))
            .is_err()
        );

        // Empty image name normalizes to None, and zero-byte images are rejected.
        let empty_name_img = parse_image_attachment_ref(&json!({
            "attachmentId": "sha256:i2",
            "mediaType": "image/png",
            "bytes": 16,
            "width": 2,
            "height": 2,
            "name": ""
        }))
        .expect("empty image name normalizes to None");
        assert_eq!(empty_name_img.name, None);
        assert!(
            parse_image_attachment_ref(&json!({
                "attachmentId": "sha256:i3",
                "mediaType": "image/png",
                "bytes": 0,
                "width": 2,
                "height": 2
            }))
            .is_err()
        );

        // Candidate list is capped at MAX_FILE_REFERENCE_CANDIDATES.
        let many: Vec<Value> = (0..(MAX_FILE_REFERENCE_CANDIDATES + 40))
            .map(|i| json!({ "path": format!("src/file_{i}.rs"), "kind": "file" }))
            .collect();
        let parsed = parse_file_reference_candidates(&Value::Array(many))
            .expect("oversized candidate list should cap cleanly");
        assert_eq!(parsed.len(), MAX_FILE_REFERENCE_CANDIDATES);
        assert_eq!(parsed[0].path, "src/file_0.rs");
        assert_eq!(
            parsed[MAX_FILE_REFERENCE_CANDIDATES - 1].path,
            format!("src/file_{}.rs", MAX_FILE_REFERENCE_CANDIDATES - 1)
        );
    }

    #[tokio::test]
    async fn attachment_prompt_parts_validation_rejects_mixed_invalid_parts() {
        let invalid_cases = [
            vec![],
            vec![PromptPart::Text("   \n\t ".to_owned())],
            vec![
                PromptPart::Text("valid text".to_owned()),
                PromptPart::File {
                    receipt_id: String::new(),
                },
            ],
            vec![
                PromptPart::Text("valid text".to_owned()),
                PromptPart::File {
                    receipt_id: "   ".to_owned(),
                },
            ],
            vec![
                PromptPart::Text("valid text".to_owned()),
                PromptPart::Image {
                    media_type: "  ".to_owned(),
                    data: "Zm9v".to_owned(),
                    name: None,
                },
            ],
            vec![
                PromptPart::Text("valid text".to_owned()),
                PromptPart::Image {
                    media_type: "image/png".to_owned(),
                    data: "   ".to_owned(),
                    name: None,
                },
            ],
        ];
        // Unreachable port confirms client-side validation fails before any network call.
        let client = attachment_test_client(Url::parse("http://127.0.0.1:1/").expect("url"));
        for parts in &invalid_cases {
            assert!(
                matches!(validate_prompt_parts(parts), Err(ClientError::Protocol(_))),
                "expected validate_prompt_parts to reject {parts:?}"
            );
            assert!(
                matches!(
                    client
                        .prompt_parts("sess-1", "req-1", parts, PromptMode::Queue)
                        .await,
                    Err(ClientError::Protocol(_))
                ),
                "expected prompt_parts to reject {parts:?} before transport"
            );
        }

        assert!(
            validate_prompt_parts(&[PromptPart::File {
                receipt_id: "rcpt-1".to_owned(),
            }])
            .is_ok()
        );
        assert!(
            validate_prompt_parts(&[
                PromptPart::Text(String::new()),
                PromptPart::File {
                    receipt_id: "rcpt-1".to_owned(),
                },
            ])
            .is_ok()
        );
    }

    #[test]
    fn diff_budget_text_budget_error_parses_git_and_project_codes() {
        let git_diff_overflow = ClientError::Remote {
            code: "git/budget-exceeded".to_owned(),
            message: "Workspace diff exceeds the 512 KiB text budget.".to_owned(),
            details: json!({
                "projectId": "proj-1",
                "operation": "diff",
                "limitBytes": 524_288_u64,
                "actualBytes": 900_000_u64,
                "path": "huge.txt",
            }),
        };
        assert_eq!(
            git_diff_overflow.text_budget_error(),
            Some(TextBudgetError {
                limit_bytes: 524_288,
                actual_bytes: Some(900_000),
                operation: Some("diff".to_owned()),
                path: Some("huge.txt".to_owned()),
            })
        );

        let git_status_overflow = ClientError::Remote {
            code: "git/budget-exceeded".to_owned(),
            message: "Workspace git status exceeds the 512 KiB text budget.".to_owned(),
            details: json!({
                "projectId": "proj-1",
                "operation": "status",
                "limitBytes": 524_288_u64,
            }),
        };
        assert_eq!(
            git_status_overflow.text_budget_error(),
            Some(TextBudgetError {
                limit_bytes: 524_288,
                actual_bytes: None,
                operation: Some("status".to_owned()),
                path: None,
            })
        );

        let project_read_overflow = ClientError::Remote {
            code: "project/budget-exceeded".to_owned(),
            message: "exceeds text budget".to_owned(),
            details: json!({
                "projectId": "proj-1",
                "path": "big.log",
                "limitBytes": 65_536_u64,
                "actualBytes": 120_000_u64,
            }),
        };
        assert_eq!(
            project_read_overflow.text_budget_error(),
            Some(TextBudgetError {
                limit_bytes: 65_536,
                actual_bytes: Some(120_000),
                operation: None,
                path: Some("big.log".to_owned()),
            })
        );

        // Non-budget codes, missing/zero limitBytes, and non-Remote variants return None.
        let other_remote = ClientError::Remote {
            code: "git/command-failed".to_owned(),
            message: "failed".to_owned(),
            details: json!({ "limitBytes": 524_288_u64 }),
        };
        assert_eq!(other_remote.text_budget_error(), None);
        let zero_limit = ClientError::Remote {
            code: "git/budget-exceeded".to_owned(),
            message: "bad".to_owned(),
            details: json!({ "limitBytes": 0_u64 }),
        };
        assert_eq!(zero_limit.text_budget_error(), None);
        let missing_limit = ClientError::Remote {
            code: "project/budget-exceeded".to_owned(),
            message: "missing".to_owned(),
            details: json!({ "path": "a.txt" }),
        };
        assert_eq!(missing_limit.text_budget_error(), None);
        assert_eq!(ClientError::ConnectionClosed.text_budget_error(), None);
    }

    #[test]
    fn diff_budget_parse_git_status_porcelain_z_handles_all_variants_and_bounds() {
        use std::fmt::Write as _;

        let raw = concat!(
            "?? new_note.md\0",
            "M  staged.rs\0",
            " M unstaged.rs\0",
            "R  renamed to.rs\0renamed from.rs\0",
            "C  copied.rs\0source.rs\0",
            "bad\0",
            "?? bad\nnewline.rs\0",
            "?? bad\u{202E}bidi.rs\0",
            "R  bad\x1bdest.rs\0skipped_orig.rs\0",
            "R  missing_orig.rs\0\0",
            "A  valid_after.rs\0",
        );
        let entries = parse_git_status_porcelain_z(raw);
        assert_eq!(
            entries,
            vec![
                GitStatusEntry {
                    path: "new_note.md".to_owned(),
                    index_status: '?',
                    worktree_status: '?',
                    orig_path: None,
                },
                GitStatusEntry {
                    path: "staged.rs".to_owned(),
                    index_status: 'M',
                    worktree_status: ' ',
                    orig_path: None,
                },
                GitStatusEntry {
                    path: "unstaged.rs".to_owned(),
                    index_status: ' ',
                    worktree_status: 'M',
                    orig_path: None,
                },
                GitStatusEntry {
                    path: "renamed to.rs".to_owned(),
                    index_status: 'R',
                    worktree_status: ' ',
                    orig_path: Some("renamed from.rs".to_owned()),
                },
                GitStatusEntry {
                    path: "copied.rs".to_owned(),
                    index_status: 'C',
                    worktree_status: ' ',
                    orig_path: Some("source.rs".to_owned()),
                },
                GitStatusEntry {
                    path: "valid_after.rs".to_owned(),
                    index_status: 'A',
                    worktree_status: ' ',
                    orig_path: None,
                },
            ]
        );
        assert!(entries[0].is_untracked());
        assert!(!entries[1].is_untracked());
        assert!(!entries[2].is_untracked());

        // Count is deterministically bounded to MAX_GIT_STATUS_ENTRIES.
        let mut huge_status = String::new();
        for idx in 0..(MAX_GIT_STATUS_ENTRIES + 32) {
            let _ = write!(huge_status, "?? file_{idx}.txt\0");
        }
        let bounded = parse_git_status_porcelain_z(&huge_status);
        assert_eq!(bounded.len(), MAX_GIT_STATUS_ENTRIES);
        assert_eq!(bounded[0].path, "file_0.txt");
        assert_eq!(
            bounded[MAX_GIT_STATUS_ENTRIES - 1].path,
            format!("file_{}.txt", MAX_GIT_STATUS_ENTRIES - 1)
        );
    }

    #[test]
    fn diff_budget_parse_git_status_response_handles_optional_repo_prefix() {
        assert_eq!(
            parse_git_status_response(&json!({ "status": " M a.rs\0" }))
                .expect("absent repoPrefix"),
            GitStatusResponse {
                status: " M a.rs\0".to_owned(),
                repo_prefix: None,
            }
        );
        assert_eq!(
            parse_git_status_response(&json!({ "status": "", "repoPrefix": "" }))
                .expect("empty repoPrefix"),
            GitStatusResponse {
                status: String::new(),
                repo_prefix: None,
            }
        );
        assert_eq!(
            parse_git_status_response(
                &json!({ "status": " M packages/foo/a.rs\0", "repoPrefix": "packages/foo/" })
            )
            .expect("subdir repoPrefix"),
            GitStatusResponse {
                status: " M packages/foo/a.rs\0".to_owned(),
                repo_prefix: Some("packages/foo".to_owned()),
            }
        );
        assert!(matches!(
            parse_git_status_response(&json!({ "status": "", "repoPrefix": 42 })),
            Err(ClientError::Protocol(_))
        ));
    }

    async fn spawn_diff_budget_mock_server() -> (
        std::net::SocketAddr,
        Arc<Mutex<Vec<(String, Value)>>>,
        JoinHandle<()>,
    ) {
        use tokio::io::AsyncWriteExt as _;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind diff budget mock");
        let addr = listener.local_addr().expect("local addr");
        let recorded = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let recorded_srv = Arc::clone(&recorded);

        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let recorded_req = Arc::clone(&recorded_srv);
                tokio::spawn(async move {
                    let (_, _, body) = read_http_request(&mut stream).await;
                    let envelope: Value = serde_json::from_slice(&body).expect("json rpc");
                    let rpc_id = envelope["rpcId"].as_str().unwrap_or("").to_owned();
                    let method = envelope["method"].as_str().unwrap_or("").to_owned();
                    let args = envelope["payload"]["args"].clone();
                    recorded_req
                        .lock()
                        .expect("lock recorded")
                        .push((method.clone(), args.clone()));

                    let result = match method.as_str() {
                        "git/diff" if args["request"]["path"] == "big.txt" => json!({
                            "ok": true,
                            "value": {
                                "patch": "diff --git a/big.txt b/big.txt\n+prefix\n",
                                "truncated": true,
                                "binary": false,
                                "untracked": false,
                                "limitBytes": 524_288_u64
                            }
                        }),
                        "git/diff" if args["request"]["path"] == "blob.bin" => json!({
                            "ok": true,
                            "value": {
                                "patch": "",
                                "truncated": false,
                                "binary": true,
                                "untracked": true,
                                "totalBytes": 42_u64,
                                "limitBytes": 524_288_u64
                            }
                        }),
                        "git/diff" if args["request"]["path"] == "bad-type" => json!({
                            "ok": true,
                            "value": { "patch": "", "truncated": "yes" }
                        }),
                        "project/read" if args["request"]["path"] == "large.log" => json!({
                            "ok": true,
                            "value": {
                                "content": "head of log\n",
                                "truncated": true,
                                "totalBytes": 700_000_u64,
                                "limitBytes": 4096_u64,
                                "binary": false
                            }
                        }),
                        "project/read" if args["request"]["path"] == "legacy.txt" => json!({
                            "ok": true,
                            "value": { "content": "hello" }
                        }),
                        "project/read" if args["request"]["path"] == "bad-total" => json!({
                            "ok": true,
                            "value": { "content": "hello", "totalBytes": "oops" }
                        }),
                        _ => json!({
                            "ok": false,
                            "error": { "code": "gateway/not-found", "message": "unknown", "details": {} }
                        }),
                    };
                    let body_str = json!({
                        "type": "server-response",
                        "rpcId": rpc_id,
                        "result": result,
                    })
                    .to_string();
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_str}",
                        body_str.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });
        (addr, recorded, server)
    }

    #[tokio::test]
    async fn diff_budget_git_diff_file_and_project_read_preview_round_trip() {
        let (addr, recorded, server) = spawn_diff_budget_mock_server().await;
        let client = attachment_test_client(Url::parse(&format!("http://{addr}/")).expect("url"));
        let truncated_diff = client
            .git_diff_file("proj-1", "big.txt", true)
            .await
            .expect("truncated file diff");
        assert_eq!(
            truncated_diff,
            GitDiffFileResponse {
                patch: "diff --git a/big.txt b/big.txt\n+prefix\n".to_owned(),
                truncated: true,
                binary: false,
                untracked: false,
                total_bytes: None,
                limit_bytes: Some(524_288),
            }
        );

        let binary_diff = client
            .git_diff_file("proj-1", "blob.bin", true)
            .await
            .expect("binary untracked file diff");
        assert_eq!(
            binary_diff,
            GitDiffFileResponse {
                patch: String::new(),
                truncated: false,
                binary: true,
                untracked: true,
                total_bytes: Some(42),
                limit_bytes: Some(524_288),
            }
        );
        assert!(matches!(
            client.git_diff_file("proj-1", "bad-type", true).await,
            Err(ClientError::Protocol(_))
        ));

        let preview = client
            .read_project_file_preview("proj-1", "large.log", Some(4096))
            .await
            .expect("project read preview");
        assert_eq!(
            preview,
            ProjectReadPreview {
                content: "head of log\n".to_owned(),
                truncated: true,
                total_bytes: 700_000,
                limit_bytes: 4096,
                binary: false,
            }
        );

        let legacy_preview = client
            .read_project_file_preview("proj-1", "legacy.txt", None)
            .await
            .expect("legacy project read preview");
        assert_eq!(
            legacy_preview,
            ProjectReadPreview {
                content: "hello".to_owned(),
                truncated: false,
                total_bytes: 5,
                limit_bytes: 5,
                binary: false,
            }
        );
        assert!(matches!(
            client
                .read_project_file_preview("proj-1", "bad-total", None)
                .await,
            Err(ClientError::Protocol(_))
        ));

        let calls = recorded.lock().expect("lock recorded").clone();
        assert_eq!(calls[0].0, "git/diff");
        assert_eq!(
            calls[0].1,
            json!({ "request": { "projectId": "proj-1", "path": "big.txt", "allowTruncated": true } })
        );
        assert_eq!(calls[3].0, "project/read");
        assert_eq!(
            calls[3].1,
            json!({ "request": { "projectId": "proj-1", "path": "large.log", "allowTruncated": true, "maxBytes": 4096 } })
        );
        assert_eq!(calls[4].0, "project/read");
        assert_eq!(
            calls[4].1,
            json!({ "request": { "projectId": "proj-1", "path": "legacy.txt", "allowTruncated": true } })
        );

        server.abort();
    }

    fn work_rpc_mock_result(method: &str, args: &Value) -> Value {
        match args["request"]["simulateError"].as_str() {
            Some("owner-required") => json!({
                "ok": false,
                "error": {
                    "code": "work/owner-required",
                    "message": "Operation work/approve requires owner principal",
                    "details": {
                        "operation": "work/approve",
                        "principal": "agent"
                    }
                }
            }),
            Some("not-found") => json!({
                "ok": false,
                "error": {
                    "code": "work/not-found",
                    "message": "Work item \"wi_missing\" not found",
                    "details": { "itemId": "wi_missing" }
                }
            }),
            Some("invalid-transition") => json!({
                "ok": false,
                "error": {
                    "code": "work/invalid-transition",
                    "message": "Cannot transition work item wi_1 from done to in_progress",
                    "details": {
                        "itemId": "wi_1",
                        "from": "done",
                        "to": "in_progress"
                    }
                }
            }),
            _ => json!({
                "ok": true,
                "value": {
                    "echoMethod": method,
                    "echoRequest": args["request"]
                }
            }),
        }
    }

    async fn spawn_work_rpc_mock_server() -> (
        std::net::SocketAddr,
        Arc<Mutex<Vec<(String, String, Value)>>>,
        JoinHandle<()>,
    ) {
        use tokio::io::AsyncWriteExt as _;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind work rpc mock");
        let addr = listener.local_addr().expect("local addr");
        let recorded = Arc::new(Mutex::new(Vec::<(String, String, Value)>::new()));
        let recorded_srv = Arc::clone(&recorded);

        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let recorded_req = Arc::clone(&recorded_srv);
                tokio::spawn(async move {
                    let (request_line, headers, body) = read_http_request(&mut stream).await;
                    let path = request_line
                        .split_whitespace()
                        .nth(1)
                        .unwrap_or("")
                        .to_owned();

                    if path.starts_with("/connect") {
                        assert!(
                            !path.contains("interactions=answer"),
                            "connect_rpc_only must not request interactions=answer: {path}"
                        );
                        let response = "HTTP/1.1 302 Found\r\nLocation: /\r\nSet-Cookie: dsh_session=rpc-only-cookie; HttpOnly; Path=/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(response.as_bytes()).await;
                        return;
                    }

                    let cookie = headers
                        .iter()
                        .find(|(name, _)| name.eq_ignore_ascii_case("cookie"))
                        .map(|(_, value)| value.as_str());
                    assert!(
                        cookie == Some("dsh_session=secret-cookie")
                            || cookie == Some("dsh_session=rpc-only-cookie"),
                        "unexpected cookie header: {cookie:?}"
                    );

                    let envelope: Value = serde_json::from_slice(&body).expect("json rpc");
                    assert_eq!(envelope["type"], "client-request");
                    let rpc_id = envelope["rpcId"].as_str().unwrap_or("").to_owned();
                    let method = envelope["method"].as_str().unwrap_or("").to_owned();
                    let args = envelope["payload"]["args"].clone();
                    recorded_req.lock().expect("lock recorded").push((
                        path,
                        method.clone(),
                        args.clone(),
                    ));

                    if args["request"]["stall"] == json!(true) {
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        return;
                    }

                    let body_str = json!({
                        "type": "server-response",
                        "rpcId": rpc_id,
                        "result": work_rpc_mock_result(&method, &args),
                    })
                    .to_string();
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_str}",
                        body_str.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });
        (addr, recorded, server)
    }

    #[tokio::test]
    async fn work_rpc_methods_send_expected_envelopes_and_normalize_null_request() {
        let (addr, recorded, server) = spawn_work_rpc_mock_server().await;
        let client = attachment_test_client(Url::parse(&format!("http://{addr}/")).expect("url"));

        let status = client.work_status(Value::Null).await.expect("work_status");
        assert_eq!(status["echoMethod"], "work/status");
        assert_eq!(status["echoRequest"], json!({}));

        let added = client
            .work_add(json!({ "cwd": "/tmp/repo", "title": "Implement Phase 3.1" }))
            .await
            .expect("work_add");
        assert_eq!(added["echoMethod"], "work/add");
        assert_eq!(
            added["echoRequest"],
            json!({ "cwd": "/tmp/repo", "title": "Implement Phase 3.1" })
        );

        let generic = client
            .work_rpc("work/status", json!({ "recentDoneLimit": 5 }))
            .await
            .expect("work_rpc");
        assert_eq!(generic["echoMethod"], "work/status");
        assert_eq!(generic["echoRequest"], json!({ "recentDoneLimit": 5 }));

        let all_named: Vec<(&str, Value)> = vec![
            ("work/space", client.work_space(json!({ "action": "list" })).await.expect("work_space")),
            ("work/list", client.work_list(json!({})).await.expect("work_list")),
            ("work/show", client.work_show(json!({ "itemId": "wi_1" })).await.expect("work_show")),
            ("work/edit", client.work_edit(json!({ "itemId": "wi_1" })).await.expect("work_edit")),
            ("work/approve", client.work_approve(json!({ "itemId": "wi_1" })).await.expect("work_approve")),
            ("work/defer", client.work_defer(json!({ "itemId": "wi_1" })).await.expect("work_defer")),
            ("work/drop", client.work_drop(json!({ "itemId": "wi_1" })).await.expect("work_drop")),
            ("work/decide", client.work_decide(json!({ "itemId": "wi_1", "decision": "approve" })).await.expect("work_decide")),
            ("work/delete", client.work_delete(json!({ "itemId": "wi_1" })).await.expect("work_delete")),
            ("work/reopen", client.work_reopen(json!({ "itemId": "wi_1", "reason": "regress" })).await.expect("work_reopen")),
            ("work/review", client.work_review(json!({ "itemId": "wi_1", "decision": "approve" })).await.expect("work_review")),
            ("work/start", client.work_start(json!({ "itemId": "wi_1" })).await.expect("work_start")),
            ("work/heartbeat", client.work_heartbeat(json!({ "itemId": "wi_1" })).await.expect("work_heartbeat")),
            ("work/release", client.work_release(json!({ "itemId": "wi_1" })).await.expect("work_release")),
            ("work/handoff", client.work_handoff(json!({ "itemId": "wi_1", "summary": "done" })).await.expect("work_handoff")),
            ("work/plan", client.work_plan(json!({ "itemId": "wi_1", "summary": "p", "steps": [], "expectedScope": [] })).await.expect("work_plan")),
            ("work/deliver", client.work_deliver(json!({ "itemId": "wi_1", "summary": "ship" })).await.expect("work_deliver")),
            ("work/split", client.work_split(json!({ "goalId": "wi_g", "tasks": [] })).await.expect("work_split")),
            ("work/batch", client.work_batch(json!({ "action": "list" })).await.expect("work_batch")),
            ("work/search", client.work_search(json!({ "query": "phase" })).await.expect("work_search")),
            ("work/export", client.work_export(json!({ "format": "json" })).await.expect("work_export")),
            ("work/artifact", client.work_artifact(json!({ "action": "list" })).await.expect("work_artifact")),
        ];
        for (expected_method, response) in all_named {
            assert_eq!(response["echoMethod"], expected_method);
        }

        let calls = recorded.lock().expect("lock recorded").clone();
        assert_eq!(calls[0].0, "/api/work/status");
        assert_eq!(calls[0].1, "work/status");
        assert_eq!(calls[0].2, json!({ "request": {} }));
        assert_eq!(calls[1].0, "/api/work/add");
        assert_eq!(calls[1].1, "work/add");
        assert_eq!(
            calls[1].2,
            json!({ "request": { "cwd": "/tmp/repo", "title": "Implement Phase 3.1" } })
        );
        for (path, method, args) in &calls {
            assert_eq!(path, &format!("/api/{method}"));
            assert!(args.get("request").is_some_and(Value::is_object));
        }

        server.abort();
    }

    #[tokio::test]
    async fn work_rpc_rejects_invalid_methods_and_non_object_requests() {
        let (addr, recorded, server) = spawn_work_rpc_mock_server().await;
        let client = attachment_test_client(Url::parse(&format!("http://{addr}/")).expect("url"));

        for invalid_method in [
            "",
            "project/open",
            "session/list",
            "work/",
            "work/../project/open",
            "work/status?x=1",
            "work/status#frag",
            "work/status/extra",
            "work/ status",
            "WORK/status",
        ] {
            let error = client
                .work_rpc(invalid_method, json!({}))
                .await
                .expect_err("invalid work method must be rejected");
            assert!(
                matches!(error, ClientError::Protocol(_)),
                "expected Protocol error for {invalid_method:?}, got {error:?}"
            );
        }

        for invalid_request in [json!([]), json!("not-an-object"), json!(42), json!(true)] {
            let error = client
                .work_rpc("work/status", invalid_request.clone())
                .await
                .expect_err("non-object request must be rejected");
            assert!(
                matches!(error, ClientError::Protocol(_)),
                "expected Protocol error for {invalid_request:?}, got {error:?}"
            );
        }

        assert!(
            recorded.lock().expect("lock recorded").is_empty(),
            "rejected calls must not hit the network"
        );
        server.abort();
    }

    #[tokio::test]
    async fn work_rpc_remote_errors_preserve_fields_and_classify_as_terminal() {
        let (addr, _, server) = spawn_work_rpc_mock_server().await;
        let client = attachment_test_client(Url::parse(&format!("http://{addr}/")).expect("url"));

        let owner_err = client
            .work_approve(json!({ "itemId": "wi_1", "simulateError": "owner-required" }))
            .await
            .expect_err("owner-required error");
        assert_eq!(
            owner_err,
            ClientError::Remote {
                code: "work/owner-required".to_owned(),
                message: "Operation work/approve requires owner principal".to_owned(),
                details: json!({
                    "operation": "work/approve",
                    "principal": "agent",
                }),
            }
        );
        assert_eq!(
            owner_err.classify(),
            TransportErrorDisposition::Terminal(TerminalErrorKind::Rejected)
        );
        assert!(owner_err.user_message().contains("owner principal"));

        let not_found_err = client
            .work_show(json!({ "itemId": "wi_missing", "simulateError": "not-found" }))
            .await
            .expect_err("not-found error");
        assert_eq!(
            not_found_err,
            ClientError::Remote {
                code: "work/not-found".to_owned(),
                message: "Work item \"wi_missing\" not found".to_owned(),
                details: json!({ "itemId": "wi_missing" }),
            }
        );
        assert_eq!(
            not_found_err.classify(),
            TransportErrorDisposition::Terminal(TerminalErrorKind::Rejected)
        );

        let transition_err = client
            .work_start(json!({ "itemId": "wi_1", "simulateError": "invalid-transition" }))
            .await
            .expect_err("invalid-transition error");
        assert_eq!(
            transition_err,
            ClientError::Remote {
                code: "work/invalid-transition".to_owned(),
                message: "Cannot transition work item wi_1 from done to in_progress".to_owned(),
                details: json!({
                    "itemId": "wi_1",
                    "from": "done",
                    "to": "in_progress",
                }),
            }
        );
        assert_eq!(
            transition_err.classify(),
            TransportErrorDisposition::Terminal(TerminalErrorKind::Rejected)
        );

        server.abort();
    }

    #[tokio::test]
    async fn work_rpc_deliver_timeout_and_explicit_deadline() {
        let (addr, _, server) = spawn_work_rpc_mock_server().await;
        let client = attachment_test_client(Url::parse(&format!("http://{addr}/")).expect("url"));
        assert_eq!(client.work_deliver_timeout(), DEFAULT_WORK_DELIVER_TIMEOUT);

        let mut custom_client =
            attachment_test_client(Url::parse(&format!("http://{addr}/")).expect("url"));
        custom_client.config.request_timeout = Duration::from_secs(600);
        assert_eq!(
            custom_client.work_deliver_timeout(),
            Duration::from_secs(600)
        );

        let error = client
            .work_deliver_with_timeout(
                json!({ "itemId": "wi_1", "summary": "slow", "stall": true }),
                Duration::from_millis(50),
            )
            .await
            .expect_err("explicit short timeout should trigger");
        assert_eq!(
            error,
            ClientError::Timeout {
                operation: "RPC request",
                timeout: Duration::from_millis(50),
            }
        );

        server.abort();
    }

    #[tokio::test]
    async fn connect_rpc_only_authenticates_runs_work_rpc_and_rejects_streams() {
        let (addr, recorded, server) = spawn_work_rpc_mock_server().await;
        let auth_url = format!("http://{addr}/connect?token=rpc-only-token");
        let mut client = DshClient::connect_rpc_only(&auth_url, DshClientConfig::default())
            .await
            .expect("connect_rpc_only");

        let status = client
            .work_status(json!({ "cwd": "/tmp/repo" }))
            .await
            .expect("work_status over rpc-only client");
        assert_eq!(status["echoMethod"], "work/status");
        assert_eq!(status["echoRequest"], json!({ "cwd": "/tmp/repo" }));

        assert!(client.take_events().is_none());
        assert_eq!(
            client.next_event().await,
            Err(ClientError::ConnectionClosed)
        );
        assert!(matches!(
            client.follow_workspaces().await,
            Err(ClientError::ConnectionClosed)
        ));
        assert!(matches!(
            client.follow_work(WorkFollowRequest::default()).await,
            Err(ClientError::ConnectionClosed)
        ));
        client.close().await.expect("close rpc-only client");

        let calls = recorded.lock().expect("lock recorded").clone();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "/api/work/status");

        server.abort();
    }

    async fn mux_test_client() -> (DshClient, WebSocketStream<TcpStream>) {
        let (socket, server) = websocket_pair().await;
        let shared = Arc::new(MuxShared::new());
        let (commands, command_receiver) = mpsc::channel(MUX_COMMAND_CAPACITY);
        let task = tokio::spawn(run_mux(
            socket,
            command_receiver,
            Duration::from_secs(1),
            Arc::clone(&shared),
            Arc::new(sensitive()),
        ));
        let client = DshClient {
            http: reqwest::Client::builder()
                .redirect(Policy::none())
                .build()
                .expect("build http client"),
            base_url: Url::parse("http://127.0.0.1:1/").expect("base url"),
            cookie: Cookie("dsh_session=test-cookie".to_owned()),
            sensitive: Arc::new(sensitive()),
            config: DshClientConfig {
                request_timeout: Duration::from_secs(1),
                stream_open_timeout: Duration::from_secs(1),
            },
            next_id: AtomicU64::new(0),
            commands,
            shared,
            events: None,
            client_id: "client-test".to_owned(),
            task: Some(task),
        };
        (client, server)
    }

    #[test]
    fn work_follow_request_and_event_wire_parsing() {
        assert_eq!(
            work_follow_args(&WorkFollowRequest::default()),
            json!({ "request": {} })
        );
        assert_eq!(
            work_follow_args(&WorkFollowRequest {
                space_id: Some("git-abc".to_owned()),
                project_id: Some("proj-1".to_owned()),
                cwd: Some("/tmp/repo".to_owned()),
                global: Some(false),
                after_seq: Some(42),
            }),
            json!({
                "request": {
                    "spaceId": "git-abc",
                    "projectId": "proj-1",
                    "cwd": "/tmp/repo",
                    "global": false,
                    "afterSeq": 42
                }
            })
        );

        let full = parse_work_change_event(&json!({
            "seq": 15,
            "spaceId": "git-abc",
            "type": "item.updated",
            "itemId": "wi_01",
            "batchId": "wb_02",
            "at": "2026-12-08T15:00:00Z"
        }))
        .expect("parse full WorkChangeEvent");
        assert_eq!(
            full,
            WorkChangeEvent {
                seq: 15,
                space_id: "git-abc".to_owned(),
                event_type: "item.updated".to_owned(),
                item_id: Some("wi_01".to_owned()),
                batch_id: Some("wb_02".to_owned()),
                at: "2026-12-08T15:00:00Z".to_owned(),
            }
        );

        let space_only = parse_work_change_event(&json!({
            "seq": 1,
            "spaceId": "global",
            "type": "space.created",
            "at": "2026-12-08T15:00:00Z"
        }))
        .expect("parse minimal WorkChangeEvent");
        assert_eq!(space_only.item_id, None);
        assert_eq!(space_only.batch_id, None);

        for malformed in [
            json!("not-an-object"),
            json!({ "spaceId": "s", "type": "item.created", "at": "t" }),
            json!({ "seq": -1, "spaceId": "s", "type": "item.created", "at": "t" }),
            json!({ "seq": 1, "spaceId": "", "type": "item.created", "at": "t" }),
            json!({ "seq": 1, "spaceId": "s", "type": "", "at": "t" }),
            json!({ "seq": 1, "spaceId": "s", "type": "item.created", "at": "" }),
            json!({ "seq": 1, "spaceId": "s", "type": "item.created", "itemId": 9, "at": "t" }),
            json!({ "seq": 1, "spaceId": "s", "type": "item.created", "batchId": true, "at": "t" }),
        ] {
            assert!(
                matches!(
                    parse_work_change_event(&malformed),
                    Err(ClientError::Protocol(_))
                ),
                "expected Protocol error for malformed work/follow event: {malformed}"
            );
        }
    }

    async fn read_ws_json(server: &mut WebSocketStream<TcpStream>) -> Value {
        let Message::Text(text) = timeout(Duration::from_secs(1), server.next())
            .await
            .expect("read ws frame within timeout")
            .expect("ws frame arrives")
            .expect("valid ws frame")
        else {
            panic!("expected text ws frame");
        };
        serde_json::from_str(&text).expect("parse ws frame JSON")
    }

    #[tokio::test]
    async fn follow_work_opens_streams_events_and_cancels_over_mux() {
        let (client, mut server) = mux_test_client().await;

        let mut stream = client
            .follow_work(WorkFollowRequest {
                space_id: Some("git-metis".to_owned()),
                after_seq: Some(3),
                ..WorkFollowRequest::default()
            })
            .await
            .expect("open work/follow without blocking for an opening item");

        let open = read_ws_json(&mut server).await;
        assert_eq!(open["type"], "open");
        assert_eq!(open["endpoint"], "work/follow");
        assert_eq!(
            open["payload"],
            json!({
                "args": {
                    "request": {
                        "spaceId": "git-metis",
                        "afterSeq": 3
                    }
                }
            })
        );
        let stream_id = open["streamId"].as_str().expect("open streamId").to_owned();

        for value in [
            json!({
                "seq": 4,
                "spaceId": "git-metis",
                "type": "item.created",
                "itemId": "wi_1",
                "at": "2026-12-08T15:10:00Z"
            }),
            json!({
                "seq": 5,
                "spaceId": "git-metis",
                "type": "batch.decided",
                "batchId": "wb_9",
                "at": "2026-12-08T15:10:01Z"
            }),
        ] {
            server
                .send(Message::Text(
                    json!({ "type": "item", "streamId": stream_id, "value": value })
                        .to_string()
                        .into(),
                ))
                .await
                .expect("send work event");
        }

        assert_eq!(
            stream.next_event().await.expect("first event ok"),
            Some(WorkChangeEvent {
                seq: 4,
                space_id: "git-metis".to_owned(),
                event_type: "item.created".to_owned(),
                item_id: Some("wi_1".to_owned()),
                batch_id: None,
                at: "2026-12-08T15:10:00Z".to_owned(),
            })
        );
        assert_eq!(
            stream.next_event().await.expect("second event ok"),
            Some(WorkChangeEvent {
                seq: 5,
                space_id: "git-metis".to_owned(),
                event_type: "batch.decided".to_owned(),
                item_id: None,
                batch_id: Some("wb_9".to_owned()),
                at: "2026-12-08T15:10:01Z".to_owned(),
            })
        );

        stream.cancel();
        let cancel = read_ws_json(&mut server).await;
        assert_eq!(cancel["type"], "cancel");
        assert_eq!(cancel["streamId"], stream_id);

        client.close().await.expect("close mux test client");
    }

    #[tokio::test]
    async fn follow_work_handles_host_end_and_drop_cancel_over_mux() {
        let (client, mut server) = mux_test_client().await;

        let mut ended_stream = client
            .follow_work(WorkFollowRequest {
                global: Some(true),
                ..WorkFollowRequest::default()
            })
            .await
            .expect("open work/follow");
        let ended_open = read_ws_json(&mut server).await;
        let ended_stream_id = ended_open["streamId"]
            .as_str()
            .expect("first streamId")
            .to_owned();
        server
            .send(Message::Text(
                json!({ "type": "end", "streamId": ended_stream_id })
                    .to_string()
                    .into(),
            ))
            .await
            .expect("send end frame");
        assert_eq!(ended_stream.next_event().await.expect("end ok"), None);

        let drop_stream = client
            .follow_work(WorkFollowRequest::default())
            .await
            .expect("open drop-test work/follow");
        let drop_open = read_ws_json(&mut server).await;
        let drop_stream_id = drop_open["streamId"]
            .as_str()
            .expect("drop streamId")
            .to_owned();
        drop(drop_stream);
        let drop_cancel = read_ws_json(&mut server).await;
        assert_eq!(drop_cancel["type"], "cancel");
        assert_eq!(drop_cancel["streamId"], drop_stream_id);

        client.close().await.expect("close mux test client");
    }

    #[test]
    fn session_list_parses_optional_pending_input_gracefully() {
        let summaries = parse_session_list(&json!({
            "items": [
                {
                    "sessionId": "s-absent",
                    "updatedAt": 10,
                    "agentAvailable": true,
                    "running": false,
                    "blank": false
                },
                {
                    "sessionId": "s-array",
                    "updatedAt": 20,
                    "agentAvailable": true,
                    "running": true,
                    "blank": false,
                    "pendingInput": ["approval", "question", "approval", "future-kind", 42]
                },
                {
                    "sessionId": "s-string",
                    "updatedAt": 30,
                    "agentAvailable": true,
                    "running": true,
                    "blank": false,
                    "pendingInput": "question"
                },
                {
                    "sessionId": "s-null-and-unknown",
                    "updatedAt": 40,
                    "agentAvailable": false,
                    "running": false,
                    "blank": false,
                    "pendingInput": { "unexpected": true }
                }
            ]
        }))
        .expect("parse session/list with optional pendingInput");

        assert_eq!(summaries[0].pending_input, Vec::new());
        assert_eq!(
            summaries[1].pending_input,
            vec![
                SessionPendingInput::Approval,
                SessionPendingInput::Question,
                SessionPendingInput::Other,
            ]
        );
        assert_eq!(
            summaries[2].pending_input,
            vec![SessionPendingInput::Question]
        );
        assert_eq!(summaries[3].pending_input, Vec::new());
    }

    #[test]
    fn user_questions_projection_parses_active_settled_null_and_unknown_shapes() {
        let active_val = json!({
            "active": [
                {
                    "callId": "call_1",
                    "state": "open",
                    "questions": [
                        {
                            "id": "q-1",
                            "header": "Deploy",
                            "question": "Choose a target environment"
                        }
                    ]
                },
                {
                    "callId": "call_2",
                    "state": "continued",
                    "questions": [
                        {
                            "id": "q-2",
                            "header": "Fallback Header"
                        }
                    ]
                }
            ],
            "settled": []
        });
        assert_eq!(
            parse_user_questions_projection(&active_val),
            Some(UserQuestionsAttention {
                has_pending: true,
                active_count: 2,
                title: Some("Choose a target environment".to_owned()),
            })
        );

        let header_fallback = json!({
            "active": [
                {
                    "callId": "call_2",
                    "state": "continued",
                    "questions": [{ "id": "q-2", "header": "Plan Review" }]
                }
            ],
            "settled": []
        });
        assert_eq!(
            parse_user_questions_projection(&header_fallback),
            Some(UserQuestionsAttention {
                has_pending: true,
                active_count: 1,
                title: Some("Plan Review".to_owned()),
            })
        );

        let settled_only = json!({
            "active": [],
            "settled": [{ "callId": "call_1", "answers": [] }]
        });
        assert_eq!(
            parse_user_questions_projection(&settled_only),
            Some(UserQuestionsAttention::default())
        );

        assert_eq!(
            parse_user_questions_projection(&Value::Null),
            Some(UserQuestionsAttention::default())
        );

        for unknown in [
            json!(true),
            json!(123),
            json!("legacy"),
            json!({ "unrelated": 1 }),
            json!({ "active": "not-an-array" }),
        ] {
            assert_eq!(
                parse_user_questions_projection(&unknown),
                None,
                "expected None for unknown shape {unknown}"
            );
        }

        let control = parse_session_control_event(&json!({
            "type": "projection",
            "sessionId": "sess-q",
            "seq": 11,
            "changes": [
                { "key": "userQuestions", "val": active_val }
            ]
        }))
        .expect("parse session/control userQuestions projection");
        let SessionControlEvent::Projection { changes, .. } = control else {
            panic!("expected Projection");
        };
        assert_eq!(
            changes[0].user_questions_attention(),
            Some(UserQuestionsAttention {
                has_pending: true,
                active_count: 2,
                title: Some("Choose a target environment".to_owned()),
            })
        );
    }

    #[test]
    fn host_activity_snapshot_parses_counts_arrays_quiescence_and_rejects_malformed() {
        let idle = parse_host_activity_snapshot(&json!({
            "runningSessions": 0,
            "queuedPromptCount": 0,
            "pendingInputs": 0,
            "runningJobs": 0,
            "verifyingDeliveries": 0,
        }))
        .expect("parse quiescent activity");
        assert!(idle.is_quiescent());
        assert_eq!(idle.summary(), "idle");
        assert_eq!(idle.to_string(), "idle");

        let busy = parse_host_activity_snapshot(&json!({
            "runningSessions": 2,
            "queuedPromptCount": 1,
            "pendingInputs": 1,
            "runningJobs": 3,
            "verifyingDeliveries": 2,
        }))
        .expect("parse active counts");
        assert!(!busy.is_quiescent());
        assert_eq!(
            busy,
            HostActivitySnapshot {
                running_sessions: 2,
                queued_prompt_count: 1,
                pending_inputs: 1,
                running_jobs: 3,
                verifying_deliveries: 2,
            }
        );
        assert_eq!(
            busy.summary(),
            "2 running sessions, 1 queued prompt, 1 pending input, 3 running jobs, 2 verifying deliveries"
        );

        for malformed in [
            json!(null),
            json!([]),
            json!({
                "queuedPromptCount": 0,
                "pendingInputs": 0,
                "runningJobs": 0,
                "verifyingDeliveries": 0,
            }),
            json!({
                "runningSessions": -1,
                "queuedPromptCount": 0,
                "pendingInputs": 0,
                "runningJobs": 0,
                "verifyingDeliveries": 0,
            }),
            json!({
                "runningSessions": 0,
                "queuedPromptCount": "1",
                "pendingInputs": 0,
                "runningJobs": 0,
                "verifyingDeliveries": 0,
            }),
            json!({
                "runningSessions": 0,
                "queuedPromptCount": [1],
                "pendingInputs": 0,
                "runningJobs": 0,
                "verifyingDeliveries": 0,
            }),
            json!({
                "runningSessions": 0,
                "queuedPromptCount": 0,
                "pendingInputs": true,
                "runningJobs": 0,
                "verifyingDeliveries": 0,
            }),
        ] {
            assert!(
                matches!(
                    parse_host_activity_snapshot(&malformed),
                    Err(ClientError::Protocol(_))
                ),
                "expected protocol error for {malformed}"
            );
        }
    }

    #[test]
    fn host_activity_snapshot_parses_host_control_object_arrays() {
        let from_arrays = parse_host_activity_snapshot(&json!({
            "runningSessions": [
                {
                    "sessionId": "sess-1",
                    "cwd": "/repo",
                    "status": "running",
                    "queuedPromptCount": 1,
                    "pendingInputCount": 0,
                    "runningJobCount": 1,
                }
            ],
            "queuedPromptCount": 1,
            "pendingInputs": [
                {
                    "sessionId": "sess-1",
                    "kind": "approval",
                    "event": "tool/approval",
                }
            ],
            "runningJobs": [
                {
                    "id": "job-1",
                    "kind": "shell",
                    "label": "cargo test",
                    "owner": "sess-1",
                    "status": "running",
                    "startedAt": 1_765_255_444_000_u64,
                },
                {
                    "id": "job-2",
                    "kind": "shell",
                    "label": "pnpm test",
                    "owner": null,
                    "status": "stopping",
                    "startedAt": 1_765_255_445_000_u64,
                }
            ],
            "verifyingDeliveries": [
                {
                    "deliveryId": "del-1",
                    "itemId": "item-1",
                }
            ],
        }))
        .expect("parse object-array-shaped plural activity fields");
        assert!(!from_arrays.is_quiescent());
        assert_eq!(from_arrays.running_sessions, 1);
        assert_eq!(from_arrays.queued_prompt_count, 1);
        assert_eq!(from_arrays.pending_inputs, 1);
        assert_eq!(from_arrays.running_jobs, 2);
        assert_eq!(from_arrays.verifying_deliveries, 1);
        assert_eq!(
            from_arrays.summary(),
            "1 running session, 1 queued prompt, 1 pending input, 2 running jobs, 1 verifying delivery"
        );
    }

    #[test]
    fn prepare_restart_request_and_result_wire_parsing_and_redaction() {
        assert_eq!(
            prepare_restart_args(&PrepareRestartRequest::default()),
            json!({ "request": {} })
        );
        assert_eq!(
            prepare_restart_args(&PrepareRestartRequest {
                old_build_sha: Some("111111111111".to_owned()),
                target_build_sha: Some("222222222222".to_owned()),
                reason: Some("upgrade".to_owned()),
                ttl_ms: Some(60_000),
            }),
            json!({
                "request": {
                    "oldBuildSha": "111111111111",
                    "targetBuildSha": "222222222222",
                    "reason": "upgrade",
                    "ttlMs": 60_000,
                }
            })
        );

        let parsed = parse_prepare_restart_result(&json!({
            "path": "/tmp/metis/restart-handoff.json",
            "token": "handoff-secret-token-xyz",
            "sessionCount": 3,
            "capturedAt": "2026-12-09T04:44:04.000Z",
        }))
        .expect("parse prepareRestart result");
        assert_eq!(parsed.path, "/tmp/metis/restart-handoff.json");
        assert_eq!(parsed.token, "handoff-secret-token-xyz");
        assert_eq!(parsed.session_count, 3);
        assert_eq!(parsed.captured_at, "2026-12-09T04:44:04.000Z");

        let debug = format!("{parsed:?}");
        assert!(
            !debug.contains("handoff-secret-token-xyz"),
            "PrepareRestartResult Debug must redact token: {debug}"
        );
        assert!(debug.contains("[redacted]"));

        let numeric_ts = parse_prepare_restart_result(&json!({
            "path": "/tmp/metis/restart-handoff.json",
            "token": "tok-2",
            "sessionCount": 0,
            "capturedAt": 1_765_255_444_000_u64,
        }))
        .expect("parse prepareRestart with numeric capturedAt");
        assert_eq!(numeric_ts.captured_at, "1765255444000");

        for malformed in [
            json!(null),
            json!({
                "path": "",
                "token": "tok",
                "sessionCount": 1,
                "capturedAt": "2026-12-09T04:44:04.000Z",
            }),
            json!({
                "path": "/tmp/handoff.json",
                "token": "",
                "sessionCount": 1,
                "capturedAt": "2026-12-09T04:44:04.000Z",
            }),
            json!({
                "path": "/tmp/handoff.json",
                "token": "tok",
                "sessionCount": -1,
                "capturedAt": "2026-12-09T04:44:04.000Z",
            }),
            json!({
                "path": "/tmp/handoff.json",
                "token": "tok",
                "sessionCount": 1,
                "capturedAt": "",
            }),
            json!({
                "path": "/tmp/handoff.json",
                "token": "tok",
                "sessionCount": 1,
            }),
        ] {
            assert!(
                matches!(
                    parse_prepare_restart_result(&malformed),
                    Err(ClientError::Protocol(_))
                ),
                "expected protocol error for {malformed}"
            );
        }
    }

    type HostUpgradeRecordedCalls = Arc<Mutex<Vec<(String, String, Value)>>>;

    async fn spawn_host_upgrade_mock_server() -> (
        std::net::SocketAddr,
        HostUpgradeRecordedCalls,
        Arc<Mutex<&'static str>>,
        JoinHandle<()>,
    ) {
        use tokio::io::AsyncWriteExt as _;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind host upgrade mock");
        let addr = listener.local_addr().expect("local addr");
        let recorded: HostUpgradeRecordedCalls = Arc::new(Mutex::new(Vec::new()));
        let mode = Arc::new(Mutex::new("ok"));
        let recorded_srv = Arc::clone(&recorded);
        let mode_srv = Arc::clone(&mode);

        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let recorded_req = Arc::clone(&recorded_srv);
                let mode_req = Arc::clone(&mode_srv);
                tokio::spawn(async move {
                    let (request_line, _headers, body) = read_http_request(&mut stream).await;
                    let path = request_line
                        .split_whitespace()
                        .nth(1)
                        .unwrap_or("")
                        .to_owned();
                    let envelope: Value = serde_json::from_slice(&body).expect("json rpc");
                    let rpc_id = envelope["rpcId"].as_str().unwrap_or("").to_owned();
                    let method = envelope["method"].as_str().unwrap_or("").to_owned();
                    let args = envelope["payload"]["args"].clone();
                    recorded_req
                        .lock()
                        .expect("lock recorded")
                        .push((path, method.clone(), args));

                    let current_mode = *mode_req.lock().expect("lock mode");
                    if current_mode == "http-404" {
                        let response = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(response.as_bytes()).await;
                        return;
                    }

                    let result = if current_mode == "remote-unsupported" {
                        json!({
                            "ok": false,
                            "error": {
                                "code": "gateway/method-unavailable",
                                "message": format!("method {method} is not available"),
                                "details": {},
                            }
                        })
                    } else if method == "metis/hostActivity" {
                        json!({
                            "ok": true,
                            "value": {
                                "runningSessions": 1,
                                "queuedPromptCount": 2,
                                "pendingInputs": 0,
                                "runningJobs": 1,
                                "verifyingDeliveries": 0,
                            }
                        })
                    } else {
                        json!({
                            "ok": true,
                            "value": {
                                "path": "/state/restart-handoff.json",
                                "token": "handoff-tok-123",
                                "sessionCount": 4,
                                "capturedAt": "2026-12-09T04:44:04.000Z",
                            }
                        })
                    };
                    let body_str = json!({
                        "type": "server-response",
                        "rpcId": rpc_id,
                        "result": result,
                    })
                    .to_string();
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_str}",
                        body_str.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });

        (addr, recorded, mode, server)
    }

    #[tokio::test]
    async fn host_upgrade_rpcs_round_trip_and_classify_endpoint_unsupported() {
        let (addr, recorded, mode, server) = spawn_host_upgrade_mock_server().await;
        let client = attachment_test_client(Url::parse(&format!("http://{addr}/")).expect("url"));

        let activity = client.host_activity().await.expect("host_activity ok");
        assert_eq!(
            activity,
            HostActivitySnapshot {
                running_sessions: 1,
                queued_prompt_count: 2,
                pending_inputs: 0,
                running_jobs: 1,
                verifying_deliveries: 0,
            }
        );
        assert!(!activity.is_quiescent());

        let prepared = client
            .prepare_restart(&PrepareRestartRequest {
                old_build_sha: Some("aaaa1111bbbb".to_owned()),
                target_build_sha: Some("cccc2222dddd".to_owned()),
                reason: Some("upgrade".to_owned()),
                ttl_ms: Some(30_000),
            })
            .await
            .expect("prepare_restart ok");
        assert_eq!(prepared.path, "/state/restart-handoff.json");
        assert_eq!(prepared.token, "handoff-tok-123");
        assert_eq!(prepared.session_count, 4);
        assert_eq!(prepared.captured_at, "2026-12-09T04:44:04.000Z");

        {
            let calls = recorded.lock().expect("lock recorded");
            assert_eq!(calls.len(), 2);
            assert_eq!(calls[0].0, "/api/metis/hostActivity");
            assert_eq!(calls[0].1, "metis/hostActivity");
            assert_eq!(calls[0].2, json!({}));
            assert_eq!(calls[1].0, "/api/metis/prepareRestart");
            assert_eq!(calls[1].1, "metis/prepareRestart");
            assert_eq!(
                calls[1].2,
                json!({
                    "request": {
                        "oldBuildSha": "aaaa1111bbbb",
                        "targetBuildSha": "cccc2222dddd",
                        "reason": "upgrade",
                        "ttlMs": 30_000,
                    }
                })
            );
        }

        // Older Host returning HTTP 404 classifies as endpoint unsupported.
        *mode.lock().expect("lock mode") = "http-404";
        let err = client
            .host_activity()
            .await
            .expect_err("404 hostActivity errors");
        assert!(err.is_endpoint_unsupported());

        // Older Host returning gateway/method-unavailable classifies as endpoint unsupported.
        *mode.lock().expect("lock mode") = "remote-unsupported";
        let err = client
            .prepare_restart(&PrepareRestartRequest::default())
            .await
            .expect_err("unsupported prepareRestart errors");
        assert!(err.is_endpoint_unsupported());

        server.abort();
    }
}
