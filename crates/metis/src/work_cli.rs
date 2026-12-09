//! First-class `metis work` CLI subcommand with dual-mode routing.
//!
//! Routing prefers an already-running Metis Host via authenticated unary RPC
//! (`DshClient::connect_rpc_only` + `work_rpc`), and falls back to the
//! lightweight offline Node bridge (`work-cli-bridge.js`) when no Host owns the
//! state root lock or the Host is unreachable before execution. It never spawns
//! a private Host process.

use std::{
    collections::{HashMap, HashSet},
    fmt::Write as _,
    fs::{self, TryLockError},
    io::{self, Read as _, Write as _},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver, TryRecvError},
    thread,
    time::{Duration, Instant},
};

use clap::{ArgGroup, Args, Subcommand, ValueEnum};
use miette::Diagnostic;
use serde_json::{Map, Value, json};
use thiserror::Error;

use crate::{
    client::{ClientError, DshClient, DshClientConfig},
    headless::{
        ConnectionReadError, HOST_LOCK_FILE_NAME, HostMode, open_existing_private_lock_file,
        read_connection_bytes, read_connection_document,
    },
    runtime::SUPPORTED_HOST_PROTOCOL,
};

const DEFAULT_RECENT_DONE_LIMIT: usize = 5;
const DEFAULT_BRIDGE_TIMEOUT: Duration = Duration::from_secs(30);
const BRIDGE_POLL_INTERVAL: Duration = Duration::from_millis(10);
const MAX_BRIDGE_STDOUT_BYTES: usize = 16 * 1024 * 1024;
const MAX_BRIDGE_STDERR_BYTES: usize = 64 * 1024;

// ---------------------------------------------------------------------------
// CLI Arguments
// ---------------------------------------------------------------------------

/// Top-level arguments for `metis work`.
#[derive(Debug, Args)]
pub struct WorkArgs {
    /// Host/state home override (`DedicatedHome` state root, matching `metis host --home`)
    #[arg(long, global = true, value_name = "PATH")]
    pub home: Option<PathBuf>,

    /// Target work space ID (for example `git-...`, `dir-...`, or `global`)
    #[arg(
        long,
        global = true,
        value_name = "ID",
        conflicts_with_all = ["cwd", "global_space"]
    )]
    pub space: Option<String>,

    /// Directory used to resolve the work space (defaults to current directory)
    #[arg(
        long,
        global = true,
        value_name = "PATH",
        conflicts_with_all = ["space", "global_space"]
    )]
    pub cwd: Option<PathBuf>,

    /// Target the personal `global` space instead of the current directory
    #[arg(long = "global", global = true, conflicts_with_all = ["space", "cwd"])]
    pub global_space: bool,

    /// Emit raw machine-readable JSON output
    #[arg(long, global = true)]
    pub json: bool,

    #[command(subcommand)]
    pub command: Option<WorkCommand>,
}

/// Subcommands under `metis work` (defaults to `status` when omitted).
#[derive(Debug, Subcommand)]
pub enum WorkCommand {
    /// Show space status overview and next actionable steps
    Status(StatusArgs),
    /// List work items in the active space
    Ls(LsArgs),
    /// Inspect full Intent, Plan, Handoff, and Delivery details for an item
    Show(ShowArgs),
    /// Add a new goal or task to the work ledger
    Add(AddArgs),
    /// Edit an existing work item
    Edit(EditArgs),
    /// Approve an inbox/deferred/dropped item into `todo`
    Approve(DecisionArgs),
    /// Defer an item with an optional reason
    Defer(DecisionArgs),
    /// Drop an item with an optional reason
    Drop(DecisionArgs),
    /// Reopen a done, deferred, or dropped item back to `todo`
    Reopen(ReopenArgs),
    /// Approve or reject a delivery awaiting human review
    Review(ReviewArgs),
    /// Manage work batches
    Batch(BatchArgs),
    /// Search work items in the active space
    Search(SearchArgs),
    /// Export the active space as Markdown or JSON
    Export(ExportArgs),
    /// Inspect or resolve work spaces
    Space(SpaceArgs),
}

/// Arguments for `metis work status`.
#[derive(Debug, Args)]
pub struct StatusArgs {
    /// Number of recently done items to display (0 hides recently done)
    #[arg(long, default_value_t = DEFAULT_RECENT_DONE_LIMIT, value_name = "N")]
    pub recent: usize,
}

/// Arguments for `metis work ls`.
#[derive(Debug, Args)]
pub struct LsArgs {
    /// Include completed (`done`) items
    #[arg(long)]
    pub done: bool,
    /// Render `Goal -> Task` hierarchy as an indented tree
    #[arg(long)]
    pub tree: bool,
    /// Filter to items assigned to a specific batch
    #[arg(long, value_name = "ID")]
    pub batch: Option<String>,
    /// Include `done`, `deferred`, and `dropped` items
    #[arg(long)]
    pub all: bool,
    /// Filter by explicit state(s); repeatable
    #[arg(long = "state", value_enum, value_name = "STATE")]
    pub states: Vec<ItemStateArg>,
    /// Filter by item kind (`goal` or `task`)
    #[arg(long, value_enum, value_name = "KIND")]
    pub kind: Option<ItemKindArg>,
    /// Limit the number of items returned
    #[arg(long, value_name = "N")]
    pub limit: Option<usize>,
}

/// Arguments for `metis work show <ID>`.
#[derive(Debug, Args)]
pub struct ShowArgs {
    /// Work item ID (for example `G-1` or `T-2`)
    pub id: String,
}

/// Arguments for `metis work add <TITLE>`.
#[derive(Debug, Args)]
pub struct AddArgs {
    /// Short title describing the work item
    pub title: String,
    /// Why this work matters
    #[arg(long, value_name = "TEXT")]
    pub why: Option<String>,
    /// Observable outcome or goal
    #[arg(long, value_name = "TEXT")]
    pub goal: Option<String>,
    /// Item kind (`goal` by default, or `task` when `--parent` is supplied)
    #[arg(long, value_enum, value_name = "KIND")]
    pub kind: Option<ItemKindArg>,
    /// Parent goal ID (creates a child task under that goal)
    #[arg(long, value_name = "ID")]
    pub parent: Option<String>,
    /// Delivery review policy (`auto` or `human`)
    #[arg(long, value_enum, value_name = "POLICY")]
    pub review: Option<ReviewPolicyArg>,
    /// Priority label (`p0`, `p1`, `p2`, or `p3`)
    #[arg(long, value_enum, value_name = "PRIORITY")]
    pub priority: Option<PriorityArg>,
    /// Tag to attach to the item; repeatable
    #[arg(long = "tag", value_name = "TAG")]
    pub tags: Vec<String>,
    /// Reference in `<kind>:<target>` form (`file:`, `doc:`, `url:`, `item:`, `commit:`); repeatable
    #[arg(long = "ref", value_name = "REF")]
    pub refs: Vec<String>,
    /// Dependency item ID that must complete before this item; repeatable
    #[arg(long = "depends-on", value_name = "ID")]
    pub depends_on: Vec<String>,
    /// Related item ID; repeatable
    #[arg(long = "related-to", value_name = "ID")]
    pub related_to: Vec<String>,
    /// Batch ID to assign this item to
    #[arg(long, value_name = "ID")]
    pub batch: Option<String>,
    /// Directly approve into `todo` instead of `inbox`
    #[arg(long)]
    pub approve: bool,
}

/// Arguments for `metis work edit <ID>`.
#[derive(Debug, Args)]
pub struct EditArgs {
    /// Work item ID to edit
    pub id: String,
    /// Updated title
    #[arg(long, value_name = "TEXT")]
    pub title: Option<String>,
    /// Updated `why` rationale
    #[arg(long, value_name = "TEXT")]
    pub why: Option<String>,
    /// Updated `goal` outcome
    #[arg(long, value_name = "TEXT")]
    pub goal: Option<String>,
    /// Updated review policy (`auto` or `human`)
    #[arg(long, value_enum, value_name = "POLICY")]
    pub review: Option<ReviewPolicyArg>,
    /// Updated priority (`p0`, `p1`, `p2`, or `p3`)
    #[arg(long, value_enum, value_name = "PRIORITY")]
    pub priority: Option<PriorityArg>,
    /// Replace tags with the provided list; repeatable
    #[arg(long = "tag", value_name = "TAG")]
    pub tags: Vec<String>,
    /// Replace refs with the provided list (`<kind>:<target>`); repeatable
    #[arg(long = "ref", value_name = "REF")]
    pub refs: Vec<String>,
    /// Replace `dependsOn` list; repeatable
    #[arg(long = "depends-on", value_name = "ID")]
    pub depends_on: Vec<String>,
    /// Replace `relatedTo` list; repeatable
    #[arg(long = "related-to", value_name = "ID")]
    pub related_to: Vec<String>,
    /// Assign item to a batch
    #[arg(long, value_name = "ID", conflicts_with = "clear_batch")]
    pub batch: Option<String>,
    /// Remove item from its current batch
    #[arg(long, conflicts_with = "batch")]
    pub clear_batch: bool,
}

/// Arguments for `approve`, `defer`, and `drop`.
#[derive(Debug, Args)]
pub struct DecisionArgs {
    /// Work item ID
    pub id: String,
    /// Optional rationale recorded on the state transition
    #[arg(long, value_name = "TEXT")]
    pub reason: Option<String>,
}

/// Arguments for `metis work reopen <ID>`.
#[derive(Debug, Args)]
pub struct ReopenArgs {
    /// Work item ID to reopen
    pub id: String,
    /// Required reason explaining why the item is being reopened
    #[arg(long, value_name = "TEXT")]
    pub reason: String,
}

/// Arguments for `metis work review <ID>`.
#[derive(Debug, Args)]
#[command(group(
    ArgGroup::new("decision")
        .required(true)
        .multiple(false)
        .args(["approve", "reject"])
))]
pub struct ReviewArgs {
    /// Work item ID awaiting delivery review
    pub id: String,
    /// Accept the latest delivery and mark the item `done`
    #[arg(long)]
    pub approve: bool,
    /// Reject the latest delivery and return the item to `todo`
    #[arg(long)]
    pub reject: bool,
    /// Optional review note
    #[arg(long, value_name = "TEXT")]
    pub note: Option<String>,
}

/// Arguments for `metis work batch`.
#[derive(Debug, Args)]
pub struct BatchArgs {
    #[command(subcommand)]
    pub command: BatchCommand,
}

/// Subcommands under `metis work batch`.
#[derive(Debug, Subcommand)]
pub enum BatchCommand {
    /// List batches in the active space
    Ls(BatchLsArgs),
    /// Show details for a single batch
    Show(BatchShowArgs),
    /// Create a new active batch
    Create(BatchCreateArgs),
    /// Accept a suggested batch
    Accept(BatchAcceptArgs),
    /// Mark an active batch as completed
    Complete(BatchCompleteArgs),
    /// Dismiss a suggested or active batch
    Dismiss(BatchDismissArgs),
    /// Assign one or more items to a batch
    Assign(BatchAssignArgs),
}

/// Arguments for `metis work batch ls`.
#[derive(Debug, Args)]
pub struct BatchLsArgs {
    /// Filter by batch state(s); repeatable
    #[arg(long = "state", value_enum, value_name = "STATE")]
    pub states: Vec<BatchStateArg>,
}

/// Arguments for `metis work batch show <BATCH_ID>`.
#[derive(Debug, Args)]
pub struct BatchShowArgs {
    /// Batch ID
    pub batch_id: String,
}

/// Arguments for `metis work batch create <TITLE>`.
#[derive(Debug, Args)]
pub struct BatchCreateArgs {
    /// Batch title
    pub title: String,
    /// Rationale for grouping these items together
    #[arg(long, value_name = "TEXT")]
    pub rationale: String,
    /// Shared technical approach across the batch
    #[arg(long, value_name = "TEXT")]
    pub approach: String,
    /// Item ID to include in the batch; repeatable
    #[arg(long = "item", value_name = "ID")]
    pub items: Vec<String>,
}

/// Arguments for `metis work batch accept <BATCH_ID>`.
#[derive(Debug, Args)]
pub struct BatchAcceptArgs {
    /// Batch ID to accept
    pub batch_id: String,
    /// Optional explicit item IDs to assign when accepting; repeatable
    #[arg(long = "item", value_name = "ID")]
    pub items: Vec<String>,
}

/// Arguments for `metis work batch complete <BATCH_ID>`.
#[derive(Debug, Args)]
pub struct BatchCompleteArgs {
    /// Batch ID to mark as completed
    pub batch_id: String,
}

/// Arguments for `metis work batch dismiss <BATCH_ID>`.
#[derive(Debug, Args)]
pub struct BatchDismissArgs {
    /// Batch ID to dismiss
    pub batch_id: String,
}

/// Arguments for `metis work batch assign <BATCH_ID> <ITEM_ID>...`.
#[derive(Debug, Args)]
pub struct BatchAssignArgs {
    /// Target batch ID
    pub batch_id: String,
    /// One or more item IDs to assign to the batch
    #[arg(required = true, value_name = "ITEM_ID")]
    pub item_ids: Vec<String>,
}

/// Arguments for `metis work search <QUERY>`.
#[derive(Debug, Args)]
pub struct SearchArgs {
    /// Search query text or item ID prefix
    pub query: String,
    /// Search across all states including `done`, `deferred`, and `dropped`
    #[arg(long)]
    pub all: bool,
    /// Include `done` items in search results
    #[arg(long)]
    pub done: bool,
    /// Filter by explicit state(s); repeatable
    #[arg(long = "state", value_enum, value_name = "STATE")]
    pub states: Vec<ItemStateArg>,
    /// Limit the number of search hits
    #[arg(long, value_name = "N")]
    pub limit: Option<usize>,
}

/// Arguments for `metis work export`.
#[derive(Debug, Args)]
pub struct ExportArgs {
    /// Export format (`markdown` or `json`)
    #[arg(long, value_enum, default_value_t = ExportFormatArg::Markdown)]
    pub format: ExportFormatArg,
    /// Write exported content to a file instead of stdout
    #[arg(long, short = 'o', value_name = "PATH")]
    pub output: Option<PathBuf>,
}

/// Arguments for `metis work space`.
#[derive(Debug, Args)]
pub struct SpaceArgs {
    #[command(subcommand)]
    pub command: Option<SpaceCommand>,
}

/// Subcommands under `metis work space` (defaults to `resolve`).
#[derive(Debug, Subcommand)]
pub enum SpaceCommand {
    /// List all known spaces in the work ledger
    Ls,
    /// Show metadata for a space ID (or the resolved current space)
    Show(SpaceShowArgs),
    /// Resolve and register the space for the current directory or flags
    Resolve(SpaceResolveArgs),
}

/// Arguments for `metis work space show [SPACE_ID]`.
#[derive(Debug, Args)]
pub struct SpaceShowArgs {
    /// Optional explicit space ID; defaults to the resolved current space
    pub space_id: Option<String>,
}

/// Arguments for `metis work space resolve`.
#[derive(Debug, Args)]
pub struct SpaceResolveArgs {
    /// Optional custom display name when creating a new space
    #[arg(long, value_name = "NAME")]
    pub name: Option<String>,
}

/// CLI value enum for work item kinds.
#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
pub enum ItemKindArg {
    Goal,
    Task,
}

impl ItemKindArg {
    #[must_use]
    const fn as_str(self) -> &'static str {
        match self {
            Self::Goal => "goal",
            Self::Task => "task",
        }
    }
}

/// CLI value enum for work item states.
#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
pub enum ItemStateArg {
    Inbox,
    Todo,
    #[value(name = "in_progress", alias = "in-progress")]
    InProgress,
    Review,
    Done,
    Deferred,
    Dropped,
}

impl ItemStateArg {
    #[must_use]
    const fn as_str(self) -> &'static str {
        match self {
            Self::Inbox => "inbox",
            Self::Todo => "todo",
            Self::InProgress => "in_progress",
            Self::Review => "review",
            Self::Done => "done",
            Self::Deferred => "deferred",
            Self::Dropped => "dropped",
        }
    }
}

/// CLI value enum for review policies.
#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
pub enum ReviewPolicyArg {
    Auto,
    Human,
}

impl ReviewPolicyArg {
    #[must_use]
    const fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Human => "human",
        }
    }
}

/// CLI value enum for item priorities.
#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
pub enum PriorityArg {
    P0,
    P1,
    P2,
    P3,
}

impl PriorityArg {
    #[must_use]
    const fn as_str(self) -> &'static str {
        match self {
            Self::P0 => "p0",
            Self::P1 => "p1",
            Self::P2 => "p2",
            Self::P3 => "p3",
        }
    }
}

/// CLI value enum for batch states.
#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
pub enum BatchStateArg {
    Suggested,
    Active,
    Completed,
    Dismissed,
}

impl BatchStateArg {
    #[must_use]
    const fn as_str(self) -> &'static str {
        match self {
            Self::Suggested => "suggested",
            Self::Active => "active",
            Self::Completed => "completed",
            Self::Dismissed => "dismissed",
        }
    }
}

/// CLI value enum for export formats.
#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
pub enum ExportFormatArg {
    Json,
    Markdown,
}

impl ExportFormatArg {
    #[must_use]
    const fn as_str(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Markdown => "markdown",
        }
    }
}

// ---------------------------------------------------------------------------
// Structured Error Diagnostics
// ---------------------------------------------------------------------------

/// Structured error boundary for `metis work`.
#[derive(Debug, Error, Diagnostic)]
pub enum WorkCliError {
    /// Invalid CLI flag combination or argument format.
    #[error("{message}")]
    #[diagnostic(code(metis::work::input))]
    Input {
        message: String,
        #[help]
        help: String,
    },

    /// Structured domain error returned by the Host RPC or offline bridge.
    #[error("{}", format_remote_error(.code, .message, .details))]
    #[diagnostic(code(metis::work::remote))]
    Remote {
        code: String,
        message: String,
        details: Box<Value>,
        #[help]
        help: &'static str,
    },

    /// The offline `work-cli-bridge.js` subprocess could not be run or parsed.
    #[error("{message}")]
    #[diagnostic(code(metis::work::bridge))]
    Bridge {
        message: String,
        #[help]
        help: String,
    },

    /// Local filesystem read or write failure.
    #[error("failed to access `{}`: {source}", .path.display())]
    #[diagnostic(
        code(metis::work::io),
        help("verify the path exists and is readable/writable by the current user")
    )]
    Io {
        path: PathBuf,
        #[source]
        source: io::Error,
    },

    /// Host discovery, protocol compatibility, RPC transport, or async runtime error.
    #[error("{message}")]
    #[diagnostic(code(metis::work::runtime))]
    Runtime {
        message: String,
        #[help]
        help: String,
    },
}

impl WorkCliError {
    /// Construct a `Remote` error while preserving exact backend code, message, and details.
    #[must_use]
    pub fn remote(code: String, message: String, details: Value) -> Self {
        let help = remote_error_help(&code);
        Self::Remote {
            code,
            message,
            details: Box::new(details),
            help,
        }
    }

    /// Render this error as a structured JSON envelope for `--json` mode.
    #[must_use]
    pub fn to_error_json(&self) -> Value {
        match self {
            Self::Remote {
                code,
                message,
                details,
                ..
            } => json!({
                "ok": false,
                "error": {
                    "code": code,
                    "message": message,
                    "details": details.as_ref(),
                }
            }),
            Self::Input { message, .. } => json!({
                "ok": false,
                "error": {
                    "code": "metis/work/input",
                    "message": message,
                    "details": {},
                }
            }),
            Self::Bridge { message, .. } => json!({
                "ok": false,
                "error": {
                    "code": "metis/work/bridge",
                    "message": message,
                    "details": {},
                }
            }),
            Self::Io { path, source } => json!({
                "ok": false,
                "error": {
                    "code": "metis/work/io",
                    "message": format!("failed to access `{}`: {source}", path.display()),
                    "details": { "path": path.display().to_string() },
                }
            }),
            Self::Runtime { message, .. } => json!({
                "ok": false,
                "error": {
                    "code": "metis/work/runtime",
                    "message": message,
                    "details": {},
                }
            }),
        }
    }
}

/// Marker wrapper signaling `main.rs` to print structured JSON error output to
/// stderr instead of the fancy `miette` terminal report when `--json` is active.
#[derive(Debug, Error, Diagnostic)]
#[error(transparent)]
#[diagnostic(transparent)]
pub struct JsonReportedError(#[from] pub WorkCliError);

fn has_non_empty_details(details: &Value) -> bool {
    match details {
        Value::Null => false,
        Value::Object(map) => !map.is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::String(text) => !text.is_empty(),
        Value::Bool(_) | Value::Number(_) => true,
    }
}

fn format_remote_error(code: &str, message: &str, details: &Value) -> String {
    if has_non_empty_details(details) {
        let serialized = serde_json::to_string(details).unwrap_or_else(|_| details.to_string());
        format!("[{code}] {message}\nDetails: {serialized}")
    } else {
        format!("[{code}] {message}")
    }
}

fn remote_error_help(code: &str) -> &'static str {
    match code {
        "work/not-found" => "run `metis work ls --all` to inspect available items and batches",
        "work/space-not-found" => {
            "run `metis work space ls` to list known spaces, or omit `--space` to resolve from the current directory"
        }
        "work/invalid-transition" => {
            "run `metis work show <ID>` to inspect the item's current state and allowed transitions"
        }
        "work/invalid-input" => "check the command arguments with `metis work <SUBCOMMAND> --help`",
        "work/dependency-cycle" => {
            "inspect dependencies with `metis work show <ID>` and break the cycle"
        }
        "work/hierarchy-violation" => {
            "Metis enforces a two-level hierarchy: top-level goals and leaf tasks under a goal"
        }
        "work/blocked" => {
            "finish or remove unfinished dependencies first; inspect them with `metis work show <ID>`"
        }
        "work/leased" => {
            "another session currently holds the lease; inspect it with `metis work show <ID>`"
        }
        "work/not-leased" => {
            "the item does not have an active lease held by this session; inspect it with `metis work show <ID>`"
        }
        _ => {
            "inspect the error code and details above, or run `metis work status` to check space state"
        }
    }
}

// ---------------------------------------------------------------------------
// Dual-Mode Router
// ---------------------------------------------------------------------------

/// Filesystem paths needed by `WorkRouter`, resolved once by `main.rs`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WorkRuntimePaths {
    pub state_root: PathBuf,
    pub host_home: PathBuf,
    pub node_executable: PathBuf,
    pub bridge_entrypoint: PathBuf,
}

/// Which backend path served a `work/*` invocation.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WorkRoute {
    HostRpc,
    OfflineBridge,
}

/// Result of a routed `work/*` call.
#[derive(Clone, Debug, PartialEq)]
pub struct WorkCallOutcome {
    pub value: Value,
    pub route: WorkRoute,
}

/// Dual-mode router: prefers a live Host over authenticated unary RPC and
/// falls back to `work-cli-bridge.js` when no Host is running or reachable.
#[derive(Clone, Debug)]
pub struct WorkRouter {
    paths: WorkRuntimePaths,
    client_config: DshClientConfig,
    bridge_timeout: Duration,
}

impl WorkRouter {
    /// Construct a router with default RPC and bridge timeouts.
    #[must_use]
    pub fn new(paths: WorkRuntimePaths) -> Self {
        Self {
            paths,
            client_config: DshClientConfig::default(),
            bridge_timeout: DEFAULT_BRIDGE_TIMEOUT,
        }
    }

    /// Override the `DshClientConfig` used when probing a running Host.
    #[must_use]
    pub const fn with_client_config(mut self, config: DshClientConfig) -> Self {
        self.client_config = config;
        self
    }

    /// Override the execution deadline for the offline Node bridge subprocess.
    #[must_use]
    pub const fn with_bridge_timeout(mut self, timeout: Duration) -> Self {
        self.bridge_timeout = timeout;
        self
    }

    /// Dispatch a `work/*` request through a running Host if available,
    /// otherwise through the lightweight offline Node bridge.
    pub fn call(&self, method: &str, request: &Value) -> Result<WorkCallOutcome, WorkCliError> {
        if let Some(value) = self.try_host_rpc(method, request)? {
            Ok(WorkCallOutcome {
                value,
                route: WorkRoute::HostRpc,
            })
        } else {
            let value = self.call_offline_bridge(method, request)?;
            Ok(WorkCallOutcome {
                value,
                route: WorkRoute::OfflineBridge,
            })
        }
    }

    fn try_host_rpc(&self, method: &str, request: &Value) -> Result<Option<Value>, WorkCliError> {
        let lock_path = self.paths.state_root.join(HOST_LOCK_FILE_NAME);
        if !is_host_lock_held(&lock_path) {
            return Ok(None);
        }

        let Some(doc) = self.read_live_host_connection(&lock_path)? else {
            return Ok(None);
        };
        if !is_host_lock_held(&lock_path) {
            return Ok(None);
        }

        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|source| WorkCliError::Runtime {
                message: format!("failed to create async runtime for Host RPC: {source}"),
                help: "retry the command or verify OS thread/socket limits".to_owned(),
            })?;

        // Host was unreachable, refused connection, or had stale launch
        // credentials before our RPC ever executed -> fall back to bridge.
        let Ok(client) = runtime.block_on(DshClient::connect_rpc_only(
            &doc.auth_url,
            self.client_config,
        )) else {
            return Ok(None);
        };

        // Re-verify the published connection snapshot and lock before sending.
        if !connection_snapshot_is_current(&self.paths.host_home, &lock_path, &doc.published) {
            return Ok(None);
        }

        match runtime.block_on(client.work_rpc(method, request.clone())) {
            Ok(value) => Ok(Some(value)),
            // NEVER fall back on a structured domain error from the Host.
            Err(ClientError::Remote {
                code,
                message,
                details,
            }) => Err(WorkCliError::remote(code, message, details)),
            // Once the RPC was sent to an authenticated Host, surface transport/
            // timeout failures instead of silently re-executing on the bridge.
            Err(other) => Err(WorkCliError::Runtime {
                message: format!("Host RPC `{method}` failed: {other}"),
                help: "check Host health with `metis service status` or retry the command"
                    .to_owned(),
            }),
        }
    }

    fn read_live_host_connection(
        &self,
        lock_path: &Path,
    ) -> Result<Option<crate::headless::ConnectionDocument>, WorkCliError> {
        read_live_host_connection_with(
            &self.paths.host_home,
            || read_connection_document(&self.paths.host_home),
            |published| connection_snapshot_is_current(&self.paths.host_home, lock_path, published),
            || is_host_lock_held(lock_path),
        )
    }

    fn call_offline_bridge(&self, method: &str, request: &Value) -> Result<Value, WorkCliError> {
        if !self.paths.bridge_entrypoint.is_file() {
            return Err(WorkCliError::Bridge {
                message: format!(
                    "offline work bridge script not found at `{}`",
                    self.paths.bridge_entrypoint.display()
                ),
                help: "build `@metis/dsh-host` (`pnpm --filter @metis/dsh-host build`) or reinstall the complete Metis package"
                    .to_owned(),
            });
        }

        let state_root = self
            .paths
            .state_root
            .to_str()
            .ok_or_else(|| WorkCliError::Input {
                message: format!(
                    "state root path `{}` is not valid UTF-8",
                    self.paths.state_root.display()
                ),
                help: "specify a UTF-8 path via `--home` or `METIS_HOME`".to_owned(),
            })?;

        let payload = serde_json::to_vec(&json!({
            "stateRoot": state_root,
            "method": method,
            "request": request,
        }))
        .map_err(|source| WorkCliError::Bridge {
            message: format!("failed to serialize bridge request for `{method}`: {source}"),
            help: "verify all CLI argument values are valid UTF-8".to_owned(),
        })?;

        let output = run_bridge_process(
            &self.paths.node_executable,
            &self.paths.bridge_entrypoint,
            payload,
            self.bridge_timeout,
        )?;

        parse_bridge_response(method, &output)
    }
}

fn read_live_host_connection_with<FRead, FCurrent, FLock>(
    host_home: &Path,
    mut read_doc: FRead,
    mut snapshot_is_current: FCurrent,
    mut lock_is_held: FLock,
) -> Result<Option<crate::headless::ConnectionDocument>, WorkCliError>
where
    FRead: FnMut() -> Result<crate::headless::ConnectionDocument, ConnectionReadError>,
    FCurrent: FnMut(&[u8]) -> bool,
    FLock: FnMut() -> bool,
{
    // Retry at most once if `connection.json` rotates under a live lock so a
    // stale incompatible snapshot is never attributed to a successor Host.
    for _ in 0..2 {
        match read_doc() {
            Ok(doc) => return Ok(Some(doc)),
            Err(ConnectionReadError::NotFound) => return Ok(None),
            Err(ConnectionReadError::MissingProtocol {
                version,
                mode,
                published,
            }) => {
                if snapshot_is_current(&published) {
                    return Err(WorkCliError::Runtime {
                        message: format!(
                            "refusing offline fallback while a live legacy {} Host at `{}` (release {version}) holds the lock without a numeric protocol; this CLI requires protocol {SUPPORTED_HOST_PROTOCOL}",
                            host_mode_label(mode),
                            host_home.display(),
                        ),
                        help: incompatible_host_help(mode, None),
                    });
                }
                if !lock_is_held() {
                    return Ok(None);
                }
            }
            Err(ConnectionReadError::UnsupportedProtocol {
                protocol,
                version,
                mode,
                published,
            }) => {
                if snapshot_is_current(&published) {
                    return Err(WorkCliError::Runtime {
                        message: format!(
                            "refusing offline fallback while a live incompatible {} Host at `{}` uses protocol {protocol} (release {version}); this CLI supports protocol {SUPPORTED_HOST_PROTOCOL}",
                            host_mode_label(mode),
                            host_home.display(),
                        ),
                        help: incompatible_host_help(mode, Some(&protocol)),
                    });
                }
                if !lock_is_held() {
                    return Ok(None);
                }
            }
            Err(error) => {
                if !lock_is_held() {
                    return Ok(None);
                }
                return Err(WorkCliError::Runtime {
                    message: format!(
                        "refusing offline fallback while a live Host at `{}` holds the lock with unreadable connection metadata: {}",
                        host_home.display(),
                        error.reason(),
                    ),
                    help: "check Host health with `metis service status`, verify permissions and integrity of `connection.json`, or stop the running Host before retrying".to_owned(),
                });
            }
        }
    }

    if lock_is_held() {
        return Err(WorkCliError::Runtime {
            message: format!(
                "refusing offline fallback while a live Host at `{}` holds the lock and `connection.json` changed repeatedly before a compatible snapshot stabilized",
                host_home.display(),
            ),
            help: "retry the command once the Host finishes starting or restarting, or check Host health with `metis service status`".to_owned(),
        });
    }
    Ok(None)
}

fn host_mode_label(mode: HostMode) -> &'static str {
    match mode {
        HostMode::Service => "service",
        HostMode::Private => "private",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HostProtocolRelation {
    Older,
    Newer,
    Unknown,
}

fn classify_host_protocol(protocol: Option<&str>) -> HostProtocolRelation {
    match protocol {
        None => HostProtocolRelation::Older,
        Some(raw) => match raw
            .bytes()
            .all(|byte| byte.is_ascii_digit())
            .then(|| raw.parse::<u64>().ok())
            .flatten()
        {
            Some(found) if found < u64::from(SUPPORTED_HOST_PROTOCOL) => {
                HostProtocolRelation::Older
            }
            Some(found) if found > u64::from(SUPPORTED_HOST_PROTOCOL) => {
                HostProtocolRelation::Newer
            }
            _ => HostProtocolRelation::Unknown,
        },
    }
}

fn incompatible_host_help(mode: HostMode, protocol: Option<&str>) -> String {
    match (classify_host_protocol(protocol), mode) {
        (HostProtocolRelation::Newer, HostMode::Service) => {
            "upgrade this `metis` CLI to match the running service, or restart the service with a matching release (`metis service restart`)".to_owned()
        }
        (HostProtocolRelation::Older, HostMode::Service) => {
            "update and restart the running Metis service (`metis service install` then `metis service restart`), or stop it before running offline commands".to_owned()
        }
        (HostProtocolRelation::Unknown, HostMode::Service) => {
            "inspect the running Metis service (`metis service status`) and `connection.json`, then align or stop the service before retrying".to_owned()
        }
        (HostProtocolRelation::Newer, HostMode::Private) => {
            "use the newer `metis` CLI matching the running private Host, or close the Metis desktop that owns this private Host first".to_owned()
        }
        (HostProtocolRelation::Older, HostMode::Private) => {
            "close the old Metis desktop that owns this private Host and restart it with a matching Metis version".to_owned()
        }
        (HostProtocolRelation::Unknown, HostMode::Private) => {
            "inspect `connection.json` and the Metis desktop that owns this private Host, or close it before retrying".to_owned()
        }
    }
}

/// Probe whether the Host ownership lock is currently held by another process.
///
/// Opens the existing lock file with private-file validation, attempts a
/// non-blocking exclusive lock, and immediately releases it if free.
fn is_host_lock_held(lock_path: &Path) -> bool {
    let Ok(file) = open_existing_private_lock_file(lock_path, "the Host ownership lock") else {
        return false;
    };
    matches!(file.try_lock(), Err(TryLockError::WouldBlock))
}

fn connection_snapshot_is_current(host_home: &Path, lock_path: &Path, published: &[u8]) -> bool {
    read_connection_bytes(host_home).is_ok_and(|current| current == published)
        && is_host_lock_held(lock_path)
}

struct BridgeProcessOutput {
    exit_code: Option<i32>,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    stdout_truncated: bool,
}

fn run_bridge_process(
    node_executable: &Path,
    bridge_entrypoint: &Path,
    stdin_payload: Vec<u8>,
    timeout: Duration,
) -> Result<BridgeProcessOutput, WorkCliError> {
    let started = Instant::now();
    let mut command = Command::new(node_executable);
    command
        .arg(bridge_entrypoint)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;

        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn().map_err(|source| WorkCliError::Bridge {
        message: format!(
            "failed to spawn offline work bridge `{}` using `{}`: {source}",
            bridge_entrypoint.display(),
            node_executable.display()
        ),
        help: "verify Node.js is installed and matches `.node-version`".to_owned(),
    })?;

    let stdin = child.stdin.take().expect("piped stdin is available");
    let stdout = child.stdout.take().expect("piped stdout is available");
    let stderr = child.stderr.take().expect("piped stderr is available");

    // Write stdin on a dedicated thread so large payloads cannot deadlock with
    // stdout/stderr pipe buffers, and drop stdin to signal EOF cleanly.
    let writer = thread::spawn(move || {
        let mut stdin = stdin;
        let result = stdin.write_all(&stdin_payload).and_then(|()| stdin.flush());
        drop(stdin);
        result
    });
    let stdout_rx = spawn_bounded_reader(stdout, MAX_BRIDGE_STDOUT_BYTES);
    let stderr_rx = spawn_bounded_reader(stderr, MAX_BRIDGE_STDERR_BYTES);

    let exit_code = wait_child_bounded(&mut child, started, timeout)?;
    let stdout_res = recv_bounded(&stdout_rx, started, timeout)?;
    let stderr_res = recv_bounded(&stderr_rx, started, timeout)?;

    // Ignore BrokenPipe on stdin when the bridge exited early with an error
    // payload; stdout/stderr carries the actionable diagnostic.
    let _ = writer.join();

    Ok(BridgeProcessOutput {
        exit_code,
        stdout: stdout_res.bytes,
        stderr: stderr_res.bytes,
        stdout_truncated: stdout_res.truncated,
    })
}

struct BoundedBytes {
    bytes: Vec<u8>,
    truncated: bool,
}

fn spawn_bounded_reader(
    reader: impl io::Read + Send + 'static,
    limit: usize,
) -> Receiver<io::Result<BoundedBytes>> {
    let (tx, rx) = mpsc::channel();
    let _ = thread::spawn(move || {
        let mut buf = Vec::new();
        let res = reader
            .take((limit as u64).saturating_add(1))
            .read_to_end(&mut buf)
            .map(|_| {
                let truncated = buf.len() > limit;
                if truncated {
                    buf.truncate(limit);
                }
                BoundedBytes {
                    bytes: buf,
                    truncated,
                }
            });
        let _ = tx.send(res);
    });
    rx
}

fn wait_child_bounded(
    child: &mut Child,
    started: Instant,
    timeout: Duration,
) -> Result<Option<i32>, WorkCliError> {
    loop {
        if let Some(status) = child.try_wait().map_err(|source| WorkCliError::Bridge {
            message: format!("failed while waiting for offline work bridge: {source}"),
            help: "retry the command".to_owned(),
        })? {
            return Ok(status.code());
        }
        let elapsed = started.elapsed();
        if elapsed >= timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Err(WorkCliError::Bridge {
                message: format!("offline work bridge timed out after {}s", timeout.as_secs()),
                help: "check whether another process holds a long SQLite write lock on the ledger"
                    .to_owned(),
            });
        }
        thread::sleep(BRIDGE_POLL_INTERVAL.min(timeout.saturating_sub(elapsed)));
    }
}

fn recv_bounded(
    rx: &Receiver<io::Result<BoundedBytes>>,
    started: Instant,
    timeout: Duration,
) -> Result<BoundedBytes, WorkCliError> {
    loop {
        match rx.try_recv() {
            Ok(Ok(output)) => return Ok(output),
            Ok(Err(source)) => {
                return Err(WorkCliError::Bridge {
                    message: format!("failed to read offline work bridge output: {source}"),
                    help: "retry the command".to_owned(),
                });
            }
            Err(TryRecvError::Disconnected) => {
                return Err(WorkCliError::Bridge {
                    message: "offline work bridge output reader terminated unexpectedly".to_owned(),
                    help: "retry the command".to_owned(),
                });
            }
            Err(TryRecvError::Empty) => {
                let elapsed = started.elapsed();
                if elapsed >= timeout {
                    return Err(WorkCliError::Bridge {
                        message: format!(
                            "offline work bridge output stream timed out after {}s",
                            timeout.as_secs()
                        ),
                        help: "retry the command".to_owned(),
                    });
                }
                thread::sleep(BRIDGE_POLL_INTERVAL.min(timeout.saturating_sub(elapsed)));
            }
        }
    }
}

fn parse_bridge_response(
    method: &str,
    output: &BridgeProcessOutput,
) -> Result<Value, WorkCliError> {
    if output.stdout_truncated {
        return Err(WorkCliError::Bridge {
            message: format!(
                "offline work bridge response for `{method}` exceeded {MAX_BRIDGE_STDOUT_BYTES} bytes"
            ),
            help: "narrow the query with `--limit` or filters".to_owned(),
        });
    }

    let stdout_text = String::from_utf8_lossy(&output.stdout);
    let stderr_text = String::from_utf8_lossy(&output.stderr);
    let trimmed = stdout_text.trim();

    if trimmed.is_empty() {
        let exit = output
            .exit_code
            .map_or_else(|| "signal".to_owned(), |c| format!("exit code {c}"));
        let detail = if stderr_text.trim().is_empty() {
            "no output produced".to_owned()
        } else {
            format!("stderr: {}", stderr_text.trim())
        };
        return Err(WorkCliError::Bridge {
            message: format!("offline work bridge failed for `{method}` ({exit}; {detail})"),
            help: "verify Node.js matches `.node-version` and `@metis/dsh-host` is built"
                .to_owned(),
        });
    }

    let parsed: Value = serde_json::from_str(trimmed).map_err(|source| {
        let stderr_note = if stderr_text.trim().is_empty() {
            String::new()
        } else {
            format!("; stderr: {}", stderr_text.trim())
        };
        WorkCliError::Bridge {
            message: format!(
                "offline work bridge returned invalid JSON for `{method}`: {source}{stderr_note}"
            ),
            help: "inspect stderr or rebuild `@metis/dsh-host`".to_owned(),
        }
    })?;

    let Some(obj) = parsed.as_object() else {
        return Err(WorkCliError::Bridge {
            message: format!("offline work bridge returned non-object JSON for `{method}`"),
            help: "rebuild `@metis/dsh-host`".to_owned(),
        });
    };

    match obj.get("ok").and_then(Value::as_bool) {
        Some(true) => Ok(obj.get("value").cloned().unwrap_or(Value::Null)),
        Some(false) => {
            let err_obj = obj.get("error").and_then(Value::as_object);
            let code = err_obj
                .and_then(|e| e.get("code"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("work/unknown")
                .to_owned();
            let message = err_obj
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("work operation failed")
                .to_owned();
            let details = err_obj
                .and_then(|e| e.get("details"))
                .cloned()
                .unwrap_or_else(|| json!({}));
            Err(WorkCliError::remote(code, message, details))
        }
        None => Err(WorkCliError::Bridge {
            message: format!(
                "offline work bridge response omitted boolean `ok` field for `{method}`"
            ),
            help: "rebuild `@metis/dsh-host`".to_owned(),
        }),
    }
}

// ---------------------------------------------------------------------------
// Command Entry Point & Dispatch
// ---------------------------------------------------------------------------

/// Execute a parsed `metis work` invocation and write output to `out`.
pub fn run(
    args: WorkArgs,
    paths: WorkRuntimePaths,
    out: &mut impl io::Write,
) -> Result<(), WorkCliError> {
    let router = WorkRouter::new(paths);
    let current_dir = std::env::current_dir().map_err(|source| WorkCliError::Io {
        path: PathBuf::from("."),
        source,
    })?;
    run_with_router(args, &router, &current_dir, out)
}

/// Execute `metis work` with an explicit router and working directory.
pub fn run_with_router(
    args: WorkArgs,
    router: &WorkRouter,
    default_cwd: &Path,
    out: &mut impl io::Write,
) -> Result<(), WorkCliError> {
    let selector = SpaceSelectorInput::from_args(&args, default_cwd)?;
    let json_mode = args.json;

    match args.command.unwrap_or(WorkCommand::Status(StatusArgs {
        recent: DEFAULT_RECENT_DONE_LIMIT,
    })) {
        WorkCommand::Status(cmd) => {
            let mut req = selector.to_map();
            if cmd.recent > 0 {
                req.insert("recentDoneLimit".to_owned(), json!(cmd.recent));
            }
            let outcome = router.call("work/status", &Value::Object(req))?;
            write_output(out, json_mode, &outcome.value, render_status)
        }
        WorkCommand::Ls(cmd) => {
            let req = build_list_request(&selector, &cmd)?;
            let outcome = router.call("work/list", &req)?;
            let tree = cmd.tree;
            write_output(out, json_mode, &outcome.value, |value| {
                render_list(value, tree)
            })
        }
        WorkCommand::Show(cmd) => {
            let item_id = require_non_empty(&cmd.id, "item ID")?;
            let outcome = router.call("work/show", &json!({ "itemId": item_id }))?;
            write_output(out, json_mode, &outcome.value, render_show)
        }
        WorkCommand::Add(cmd) => {
            let req = build_add_request(&selector, &cmd)?;
            let outcome = router.call("work/add", &req)?;
            write_output(out, json_mode, &outcome.value, |v| {
                render_item_summary("Added", v)
            })
        }
        WorkCommand::Edit(cmd) => {
            let req = build_edit_request(&cmd)?;
            let outcome = router.call("work/edit", &req)?;
            write_output(out, json_mode, &outcome.value, |v| {
                render_item_summary("Updated", v)
            })
        }
        WorkCommand::Approve(cmd) => {
            let req = build_decision_request(&cmd)?;
            let outcome = router.call("work/approve", &req)?;
            write_output(out, json_mode, &outcome.value, |v| {
                render_item_summary("Approved", v)
            })
        }
        WorkCommand::Defer(cmd) => {
            let req = build_decision_request(&cmd)?;
            let outcome = router.call("work/defer", &req)?;
            write_output(out, json_mode, &outcome.value, |v| {
                render_item_summary("Deferred", v)
            })
        }
        WorkCommand::Drop(cmd) => {
            let req = build_decision_request(&cmd)?;
            let outcome = router.call("work/drop", &req)?;
            write_output(out, json_mode, &outcome.value, |v| {
                render_item_summary("Dropped", v)
            })
        }
        WorkCommand::Reopen(cmd) => {
            let item_id = require_non_empty(&cmd.id, "item ID")?;
            let reason = require_non_empty(&cmd.reason, "--reason")?;
            let outcome = router.call(
                "work/reopen",
                &json!({ "itemId": item_id, "reason": reason }),
            )?;
            write_output(out, json_mode, &outcome.value, |v| {
                render_item_summary("Reopened", v)
            })
        }
        WorkCommand::Review(cmd) => {
            let item_id = require_non_empty(&cmd.id, "item ID")?;
            let decision = if cmd.approve { "approve" } else { "reject" };
            let mut req = Map::new();
            req.insert("itemId".to_owned(), json!(item_id));
            req.insert("decision".to_owned(), json!(decision));
            if let Some(note) = cmd.note.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                req.insert("note".to_owned(), json!(note));
            }
            let outcome = router.call("work/review", &Value::Object(req))?;
            write_output(out, json_mode, &outcome.value, render_review)
        }
        WorkCommand::Batch(cmd) => run_batch(&cmd, &selector, router, json_mode, out),
        WorkCommand::Search(cmd) => {
            let req = build_search_request(&selector, &cmd)?;
            let outcome = router.call("work/search", &req)?;
            write_output(out, json_mode, &outcome.value, render_search)
        }
        WorkCommand::Export(cmd) => run_export(&cmd, &selector, router, json_mode, out),
        WorkCommand::Space(cmd) => run_space(cmd, &selector, router, json_mode, out),
    }
}

fn build_batch_request(
    selector: &SpaceSelectorInput,
    command: &BatchCommand,
) -> Result<(Value, Option<String>), WorkCliError> {
    match command {
        BatchCommand::Ls(cmd) => {
            let mut req = selector.to_map();
            req.insert("action".to_owned(), json!("list"));
            if !cmd.states.is_empty() {
                let states: Vec<&str> = cmd.states.iter().map(|s| s.as_str()).collect();
                req.insert("states".to_owned(), json!(states));
            }
            Ok((Value::Object(req), None))
        }
        BatchCommand::Show(cmd) => {
            let batch_id = require_non_empty(&cmd.batch_id, "batch ID")?.to_owned();
            Ok((
                json!({ "action": "get", "batchId": batch_id }),
                Some(batch_id),
            ))
        }
        BatchCommand::Create(cmd) => {
            let title = require_non_empty(&cmd.title, "batch title")?;
            let rationale = require_non_empty(&cmd.rationale, "--rationale")?;
            let approach = require_non_empty(&cmd.approach, "--approach")?;
            let mut req = selector.to_map();
            req.insert("action".to_owned(), json!("create"));
            req.insert("title".to_owned(), json!(title));
            req.insert("rationale".to_owned(), json!(rationale));
            req.insert("sharedApproach".to_owned(), json!(approach));
            if !cmd.items.is_empty() {
                req.insert("itemIds".to_owned(), json!(cmd.items));
            }
            Ok((Value::Object(req), None))
        }
        BatchCommand::Accept(cmd) => {
            let batch_id = require_non_empty(&cmd.batch_id, "batch ID")?;
            let mut req = Map::new();
            req.insert("action".to_owned(), json!("decide"));
            req.insert("batchId".to_owned(), json!(batch_id));
            req.insert("decision".to_owned(), json!("accept"));
            if !cmd.items.is_empty() {
                req.insert("itemIds".to_owned(), json!(cmd.items));
            }
            Ok((Value::Object(req), None))
        }
        BatchCommand::Complete(cmd) => {
            let batch_id = require_non_empty(&cmd.batch_id, "batch ID")?;
            Ok((
                json!({
                    "action": "decide",
                    "batchId": batch_id,
                    "decision": "complete",
                }),
                None,
            ))
        }
        BatchCommand::Dismiss(cmd) => {
            let batch_id = require_non_empty(&cmd.batch_id, "batch ID")?;
            Ok((
                json!({
                    "action": "decide",
                    "batchId": batch_id,
                    "decision": "dismiss",
                }),
                None,
            ))
        }
        BatchCommand::Assign(cmd) => {
            let batch_id = require_non_empty(&cmd.batch_id, "batch ID")?;
            Ok((
                json!({
                    "action": "assign",
                    "batchId": batch_id,
                    "itemIds": cmd.item_ids,
                }),
                None,
            ))
        }
    }
}

fn run_batch(
    args: &BatchArgs,
    selector: &SpaceSelectorInput,
    router: &WorkRouter,
    json_mode: bool,
    out: &mut impl io::Write,
) -> Result<(), WorkCliError> {
    let (req, missing_id_for_show) = build_batch_request(selector, &args.command)?;

    let outcome = router.call("work/batch", &req)?;
    if let Some(batch_id) = missing_id_for_show
        && !json_mode
        && outcome.value.get("batch").is_some_and(Value::is_null)
    {
        return Err(WorkCliError::remote(
            "work/not-found".to_owned(),
            format!("Batch \"{batch_id}\" not found"),
            json!({ "batchId": batch_id }),
        ));
    }

    write_output(out, json_mode, &outcome.value, render_batch)
}

fn run_export(
    cmd: &ExportArgs,
    selector: &SpaceSelectorInput,
    router: &WorkRouter,
    json_mode: bool,
    out: &mut impl io::Write,
) -> Result<(), WorkCliError> {
    let mut req = selector.to_map();
    req.insert("format".to_owned(), json!(cmd.format.as_str()));
    let outcome = router.call("work/export", &Value::Object(req))?;

    let content = outcome
        .value
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let space_id = outcome
        .value
        .get("spaceId")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let format = outcome
        .value
        .get("format")
        .and_then(Value::as_str)
        .unwrap_or_else(|| cmd.format.as_str());

    if let Some(output_path) = &cmd.output {
        if let Some(parent) = output_path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent).map_err(|source| WorkCliError::Io {
                path: parent.to_path_buf(),
                source,
            })?;
        }
        fs::write(output_path, content.as_bytes()).map_err(|source| WorkCliError::Io {
            path: output_path.clone(),
            source,
        })?;
        if json_mode {
            let summary = json!({
                "spaceId": space_id,
                "format": format,
                "outputPath": output_path.display().to_string(),
                "bytes": content.len(),
            });
            write_json(out, &summary)
        } else {
            writeln!(
                out,
                "Exported {format} for space {space_id} to {} ({} bytes)",
                output_path.display(),
                content.len()
            )
            .map_err(stdout_io_error)
        }
    } else if json_mode {
        write_json(out, &outcome.value)
    } else {
        write!(out, "{content}").map_err(stdout_io_error)?;
        if !content.ends_with('\n') {
            writeln!(out).map_err(stdout_io_error)?;
        }
        Ok(())
    }
}

fn run_space(
    args: SpaceArgs,
    selector: &SpaceSelectorInput,
    router: &WorkRouter,
    json_mode: bool,
    out: &mut impl io::Write,
) -> Result<(), WorkCliError> {
    let (req, missing_space_id) = match args.command {
        Some(SpaceCommand::Ls) => (json!({ "action": "list" }), None),
        Some(SpaceCommand::Show(cmd)) => {
            if let Some(id) = cmd.space_id {
                let id = require_non_empty(&id, "space ID")?.to_owned();
                (json!({ "action": "get", "spaceId": id }), Some(id))
            } else {
                let mut req = selector.to_map();
                req.insert("action".to_owned(), json!("resolve"));
                (Value::Object(req), None)
            }
        }
        Some(SpaceCommand::Resolve(cmd)) => {
            let mut req = selector.to_map();
            req.insert("action".to_owned(), json!("resolve"));
            if let Some(name) = cmd.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                req.insert("name".to_owned(), json!(name));
            }
            (Value::Object(req), None)
        }
        None => {
            let mut req = selector.to_map();
            req.insert("action".to_owned(), json!("resolve"));
            (Value::Object(req), None)
        }
    };

    let outcome = router.call("work/space", &req)?;
    if let Some(space_id) = missing_space_id
        && !json_mode
        && outcome.value.get("space").is_some_and(Value::is_null)
    {
        return Err(WorkCliError::remote(
            "work/space-not-found".to_owned(),
            format!("Space \"{space_id}\" not found"),
            json!({ "spaceId": space_id }),
        ));
    }

    write_output(out, json_mode, &outcome.value, render_space)
}

// ---------------------------------------------------------------------------
// Request Builders & Input Normalization
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Eq, PartialEq)]
enum SpaceSelectorInput {
    SpaceId(String),
    Global,
    Cwd(String),
}

impl SpaceSelectorInput {
    fn from_args(args: &WorkArgs, default_cwd: &Path) -> Result<Self, WorkCliError> {
        if let Some(space_id) = &args.space {
            let trimmed = require_non_empty(space_id, "--space")?;
            return Ok(Self::SpaceId(trimmed.to_owned()));
        }
        if args.global_space {
            return Ok(Self::Global);
        }
        let target_dir = args.cwd.as_deref().unwrap_or(default_cwd);
        let dir_str = target_dir.to_str().ok_or_else(|| WorkCliError::Input {
            message: format!(
                "working directory `{}` is not valid UTF-8",
                target_dir.display()
            ),
            help: "pass a UTF-8 directory with `--cwd` or specify `--space` / `--global`"
                .to_owned(),
        })?;
        Ok(Self::Cwd(dir_str.to_owned()))
    }

    fn to_map(&self) -> Map<String, Value> {
        let mut map = Map::new();
        match self {
            Self::SpaceId(id) => {
                map.insert("spaceId".to_owned(), json!(id));
            }
            Self::Global => {
                map.insert("global".to_owned(), json!(true));
            }
            Self::Cwd(cwd) => {
                map.insert("cwd".to_owned(), json!(cwd));
            }
        }
        map
    }
}

fn require_non_empty<'a>(raw: &'a str, label: &str) -> Result<&'a str, WorkCliError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(WorkCliError::Input {
            message: format!("{label} must not be empty"),
            help: format!("provide a non-empty value for {label}"),
        });
    }
    Ok(trimmed)
}

fn validate_positive_limit(
    limit: Option<usize>,
    flag: &str,
) -> Result<Option<usize>, WorkCliError> {
    if let Some(0) = limit {
        return Err(WorkCliError::Input {
            message: format!("{flag} must be a positive integer"),
            help: format!("pass `{flag} 1` or higher"),
        });
    }
    Ok(limit)
}

fn build_list_request(selector: &SpaceSelectorInput, cmd: &LsArgs) -> Result<Value, WorkCliError> {
    let mut req = selector.to_map();
    if cmd.states.is_empty() {
        if cmd.done || cmd.all {
            req.insert("includeDone".to_owned(), json!(true));
        }
        if cmd.all {
            req.insert("includeArchived".to_owned(), json!(true));
        }
    } else {
        let mut states: Vec<&str> = cmd.states.iter().map(|s| s.as_str()).collect();
        if (cmd.done || cmd.all) && !states.contains(&"done") {
            states.push("done");
        }
        if cmd.all {
            for archived in ["deferred", "dropped"] {
                if !states.contains(&archived) {
                    states.push(archived);
                }
            }
        }
        req.insert("states".to_owned(), json!(states));
    }
    if let Some(batch) = &cmd.batch {
        req.insert(
            "batchId".to_owned(),
            json!(require_non_empty(batch, "--batch")?),
        );
    }
    if let Some(kind) = cmd.kind {
        req.insert("kind".to_owned(), json!(kind.as_str()));
    }
    if let Some(limit) = validate_positive_limit(cmd.limit, "--limit")? {
        req.insert("limit".to_owned(), json!(limit));
    }
    Ok(Value::Object(req))
}

fn build_add_request(selector: &SpaceSelectorInput, cmd: &AddArgs) -> Result<Value, WorkCliError> {
    let title = require_non_empty(&cmd.title, "title")?;
    let kind = cmd.kind.unwrap_or(if cmd.parent.is_some() {
        ItemKindArg::Task
    } else {
        ItemKindArg::Goal
    });

    let mut req = selector.to_map();
    req.insert("title".to_owned(), json!(title));
    req.insert("kind".to_owned(), json!(kind.as_str()));

    if let Some(why) = &cmd.why {
        req.insert("why".to_owned(), json!(why.trim()));
    }
    if let Some(goal) = &cmd.goal {
        req.insert("goal".to_owned(), json!(goal.trim()));
    }
    if let Some(parent) = &cmd.parent {
        req.insert(
            "parentId".to_owned(),
            json!(require_non_empty(parent, "--parent")?),
        );
    }
    if let Some(review) = cmd.review {
        req.insert("reviewPolicy".to_owned(), json!(review.as_str()));
    }
    if let Some(priority) = cmd.priority {
        req.insert("priority".to_owned(), json!(priority.as_str()));
    }
    if !cmd.tags.is_empty() {
        req.insert("tags".to_owned(), json!(cmd.tags));
    }
    if !cmd.refs.is_empty() {
        let refs = parse_ref_specs(&cmd.refs)?;
        req.insert("refs".to_owned(), Value::Array(refs));
    }
    if !cmd.depends_on.is_empty() {
        req.insert("dependsOn".to_owned(), json!(cmd.depends_on));
    }
    if !cmd.related_to.is_empty() {
        req.insert("relatedTo".to_owned(), json!(cmd.related_to));
    }
    if let Some(batch) = &cmd.batch {
        req.insert(
            "batchId".to_owned(),
            json!(require_non_empty(batch, "--batch")?),
        );
    }
    if cmd.approve {
        req.insert("approve".to_owned(), json!(true));
    }
    Ok(Value::Object(req))
}

fn build_edit_request(cmd: &EditArgs) -> Result<Value, WorkCliError> {
    let item_id = require_non_empty(&cmd.id, "item ID")?;
    let mut req = Map::new();
    req.insert("itemId".to_owned(), json!(item_id));
    let mut changed = false;

    if let Some(title) = &cmd.title {
        req.insert(
            "title".to_owned(),
            json!(require_non_empty(title, "--title")?),
        );
        changed = true;
    }
    if let Some(why) = &cmd.why {
        req.insert("why".to_owned(), json!(why.trim()));
        changed = true;
    }
    if let Some(goal) = &cmd.goal {
        req.insert("goal".to_owned(), json!(goal.trim()));
        changed = true;
    }
    if let Some(review) = cmd.review {
        req.insert("reviewPolicy".to_owned(), json!(review.as_str()));
        changed = true;
    }
    if let Some(priority) = cmd.priority {
        req.insert("priority".to_owned(), json!(priority.as_str()));
        changed = true;
    }
    if !cmd.tags.is_empty() {
        req.insert("tags".to_owned(), json!(cmd.tags));
        changed = true;
    }
    if !cmd.refs.is_empty() {
        let refs = parse_ref_specs(&cmd.refs)?;
        req.insert("refs".to_owned(), Value::Array(refs));
        changed = true;
    }
    if !cmd.depends_on.is_empty() {
        req.insert("dependsOn".to_owned(), json!(cmd.depends_on));
        changed = true;
    }
    if !cmd.related_to.is_empty() {
        req.insert("relatedTo".to_owned(), json!(cmd.related_to));
        changed = true;
    }
    if let Some(batch) = &cmd.batch {
        req.insert(
            "batchId".to_owned(),
            json!(require_non_empty(batch, "--batch")?),
        );
        changed = true;
    } else if cmd.clear_batch {
        req.insert("batchId".to_owned(), Value::Null);
        changed = true;
    }

    if !changed {
        return Err(WorkCliError::Input {
            message: "no fields specified to edit".to_owned(),
            help: "pass at least one edit option such as `--title`, `--why`, `--goal`, `--review`, `--batch`, or `--clear-batch`"
                .to_owned(),
        });
    }
    Ok(Value::Object(req))
}

fn build_decision_request(cmd: &DecisionArgs) -> Result<Value, WorkCliError> {
    let item_id = require_non_empty(&cmd.id, "item ID")?;
    let mut req = Map::new();
    req.insert("itemId".to_owned(), json!(item_id));
    if let Some(reason) = cmd
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        req.insert("reason".to_owned(), json!(reason));
    }
    Ok(Value::Object(req))
}

fn build_search_request(
    selector: &SpaceSelectorInput,
    cmd: &SearchArgs,
) -> Result<Value, WorkCliError> {
    let query = require_non_empty(&cmd.query, "search query")?;
    let mut req = selector.to_map();
    req.insert("query".to_owned(), json!(query));

    if !cmd.states.is_empty() {
        let mut states: Vec<&str> = cmd.states.iter().map(|s| s.as_str()).collect();
        if (cmd.done || cmd.all) && !states.contains(&"done") {
            states.push("done");
        }
        if cmd.all {
            for archived in ["deferred", "dropped"] {
                if !states.contains(&archived) {
                    states.push(archived);
                }
            }
        }
        req.insert("states".to_owned(), json!(states));
    } else if !cmd.all {
        let mut states = vec!["inbox", "todo", "in_progress", "review"];
        if cmd.done {
            states.push("done");
        }
        req.insert("states".to_owned(), json!(states));
    }

    if let Some(limit) = validate_positive_limit(cmd.limit, "--limit")? {
        req.insert("limit".to_owned(), json!(limit));
    }
    Ok(Value::Object(req))
}

/// Parse `--ref` specs into `{ kind, target }` JSON objects.
///
/// Supports explicit `<kind>:<target>` (`file`, `doc`, `url`, `item`, `commit`),
/// bare `http://`/`https://` URLs, and bare file paths (defaulting to `file`).
fn parse_ref_specs(raw_refs: &[String]) -> Result<Vec<Value>, WorkCliError> {
    raw_refs.iter().map(|raw| parse_ref_spec(raw)).collect()
}

fn parse_ref_spec(raw: &str) -> Result<Value, WorkCliError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(WorkCliError::Input {
            message: "`--ref` must not be empty".to_owned(),
            help:
                "use `<kind>:<target>`, for example `file:src/main.rs` or `url:https://example.com`"
                    .to_owned(),
        });
    }

    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return Ok(json!({ "kind": "url", "target": trimmed }));
    }

    if let Some((prefix, rest)) = trimmed.split_once(':') {
        let lower = prefix.to_ascii_lowercase();
        if matches!(lower.as_str(), "file" | "doc" | "url" | "item" | "commit") {
            let target = rest.trim();
            if target.is_empty() {
                return Err(WorkCliError::Input {
                    message: format!("`--ref` target is empty after `{lower}:`"),
                    help: format!("provide a non-empty target, for example `{lower}:path/or/id`"),
                });
            }
            return Ok(json!({ "kind": lower, "target": target }));
        }
    }

    Ok(json!({ "kind": "file", "target": trimmed }))
}

// ---------------------------------------------------------------------------
// Output Formatting (JSON + Human)
// ---------------------------------------------------------------------------

fn stdout_io_error(source: io::Error) -> WorkCliError {
    WorkCliError::Io {
        path: PathBuf::from("<stdout>"),
        source,
    }
}

fn write_json(out: &mut impl io::Write, value: &Value) -> Result<(), WorkCliError> {
    let rendered = serde_json::to_string_pretty(value).map_err(|source| WorkCliError::Runtime {
        message: format!("failed to format JSON output: {source}"),
        help: "retry the command".to_owned(),
    })?;
    writeln!(out, "{rendered}").map_err(stdout_io_error)
}

fn write_output(
    out: &mut impl io::Write,
    json_mode: bool,
    value: &Value,
    render_human: impl FnOnce(&Value) -> String,
) -> Result<(), WorkCliError> {
    if json_mode {
        write_json(out, value)
    } else {
        let rendered = render_human(value);
        write!(out, "{rendered}").map_err(stdout_io_error)?;
        if !rendered.ends_with('\n') {
            writeln!(out).map_err(stdout_io_error)?;
        }
        Ok(())
    }
}

fn str_field<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn opt_str_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

fn u64_field(value: &Value, key: &str) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn str_list(value: &Value, key: &str) -> Vec<String> {
    value
        .get(key)
        .and_then(Value::as_array)
        .map_or_default(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
}

fn item_title(item: &Value) -> &str {
    item.get("intent")
        .and_then(|i| i.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("(untitled)")
}

fn item_review_policy(item: &Value) -> &str {
    item.get("intent")
        .and_then(|i| i.get("reviewPolicy"))
        .and_then(Value::as_str)
        .unwrap_or("auto")
}

fn format_item_badges(item: &Value) -> String {
    let mut badges = Vec::new();
    let blocked_by = str_list(item, "blockedBy");
    if !blocked_by.is_empty() {
        badges.push(format!("[blocked: {}]", blocked_by.join(", ")));
    }
    if item_review_policy(item) == "human" {
        badges.push("[human review]".to_owned());
    }
    if let Some(batch_id) = opt_str_field(item, "batchId") {
        badges.push(format!("[batch:{batch_id}]"));
    }
    if let Some(child_summary) = item.get("childSummary").filter(|v| v.is_object()) {
        let total = u64_field(child_summary, "total");
        let done = u64_field(child_summary, "done");
        if total > 0 {
            badges.push(format!("({done}/{total})"));
        }
    }
    badges.join(" ")
}

fn format_compact_item_line(item: &Value) -> String {
    let id = str_field(item, "id");
    let state = str_field(item, "state");
    let kind = str_field(item, "kind");
    let title = item_title(item);
    let badges = format_item_badges(item);
    if badges.is_empty() {
        format!("{id:<6} [{state:<11}] ({kind}) {title}")
    } else {
        format!("{id:<6} [{state:<11}] ({kind}) {badges} {title}")
    }
}

fn truncate_single_line(text: &str, max_chars: usize) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = collapsed.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{collected}...")
    } else {
        collected
    }
}

fn array_field<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value
        .get(key)
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice)
}

fn render_status(value: &Value) -> String {
    let mut out = String::new();
    render_status_header(&mut out, value);

    let needs_review = array_field(value, "needsReview");
    let inbox = array_field(value, "inbox");
    let in_progress = array_field(value, "inProgress");
    let ready_todo = array_field(value, "readyTodo");
    let blocked_todo = array_field(value, "blockedTodo");
    let suggested_batches = array_field(value, "suggestedBatches");
    let recent_done = array_field(value, "recentDone");

    let has_active = render_status_active_buckets(
        &mut out,
        needs_review,
        inbox,
        in_progress,
        ready_todo,
        blocked_todo,
        suggested_batches,
    );
    if !has_active {
        let _ = writeln!(out, "\nNo active work items in this space.");
    }

    if !recent_done.is_empty() {
        let _ = writeln!(out, "\nRecently Done ({}):", recent_done.len());
        for item in recent_done {
            let id = str_field(item, "id");
            let title = item_title(item);
            let _ = writeln!(out, "  {id:<6} {title}");
            if let Some(how) = item
                .get("latestDelivery")
                .and_then(|d| opt_str_field(d, "howToExperience"))
            {
                let _ = writeln!(out, "      experience: {}", truncate_single_line(how, 100));
            }
        }
    }

    let hints = build_status_next_steps(
        needs_review,
        inbox,
        suggested_batches,
        in_progress,
        ready_todo,
    );
    let _ = writeln!(out, "\nNext steps:");
    for hint in hints {
        let _ = writeln!(out, "  {hint}");
    }

    out
}

fn render_status_header(out: &mut String, value: &Value) {
    if let Some(space) = value.get("space") {
        let name = str_field(space, "name");
        let kind = str_field(space, "kind");
        let id = str_field(space, "id");
        let _ = writeln!(out, "Space: {name} ({kind}, {id})");
        if let Some(root) = opt_str_field(space, "rootPath") {
            if let Some(branch) = opt_str_field(space, "integrationBranch") {
                let _ = writeln!(out, "Root:  {root} (branch: {branch})");
            } else {
                let _ = writeln!(out, "Root:  {root}");
            }
        }
    }

    if let Some(counts) = value.get("counts") {
        let _ = writeln!(
            out,
            "Counts: review {} | inbox {} | in_progress {} | todo {} ({} ready, {} blocked) | done {} | deferred {} | dropped {}",
            u64_field(counts, "review"),
            u64_field(counts, "inbox"),
            u64_field(counts, "inProgress"),
            u64_field(counts, "todo"),
            u64_field(counts, "readyTodo"),
            u64_field(counts, "blockedTodo"),
            u64_field(counts, "done"),
            u64_field(counts, "deferred"),
            u64_field(counts, "dropped"),
        );
    }
}

fn render_status_active_buckets(
    out: &mut String,
    needs_review: &[Value],
    inbox: &[Value],
    in_progress: &[Value],
    ready_todo: &[Value],
    blocked_todo: &[Value],
    suggested_batches: &[Value],
) -> bool {
    if !needs_review.is_empty() {
        let _ = writeln!(out, "\nNeeds Review ({}):", needs_review.len());
        for item in needs_review {
            let _ = writeln!(out, "  {}", format_compact_item_line(item));
            if let Some(how) = item
                .get("latestDelivery")
                .and_then(|d| opt_str_field(d, "howToExperience"))
            {
                let _ = writeln!(out, "      experience: {}", truncate_single_line(how, 100));
            }
        }
    }

    if !inbox.is_empty() {
        let _ = writeln!(out, "\nInbox ({}):", inbox.len());
        for item in inbox {
            let _ = writeln!(out, "  {}", format_compact_item_line(item));
        }
    }

    if !in_progress.is_empty() {
        let _ = writeln!(out, "\nIn Progress ({}):", in_progress.len());
        for item in in_progress {
            let _ = writeln!(out, "  {}", format_compact_item_line(item));
            if let Some(actor) = item.get("lease").and_then(|l| opt_str_field(l, "actor")) {
                let _ = writeln!(out, "      lease: {actor}");
            }
            if let Some(summary) = item
                .get("latestHandoff")
                .and_then(|h| opt_str_field(h, "summary"))
            {
                let _ = writeln!(out, "      handoff: {}", truncate_single_line(summary, 100));
            }
        }
    }

    if !ready_todo.is_empty() || !blocked_todo.is_empty() {
        let _ = writeln!(
            out,
            "\nTodo ({} ready, {} blocked):",
            ready_todo.len(),
            blocked_todo.len()
        );
        for item in ready_todo {
            let _ = writeln!(out, "  {}", format_compact_item_line(item));
        }
        for item in blocked_todo {
            let _ = writeln!(out, "  {}", format_compact_item_line(item));
        }
    }

    if !suggested_batches.is_empty() {
        let _ = writeln!(out, "\nSuggested Batches ({}):", suggested_batches.len());
        for batch in suggested_batches {
            let id = str_field(batch, "id");
            let title = str_field(batch, "title");
            let count = batch
                .get("suggestedItemIds")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            let _ = writeln!(out, "  {id}  {title} ({count} suggested items)");
        }
    }

    !needs_review.is_empty()
        || !inbox.is_empty()
        || !in_progress.is_empty()
        || !ready_todo.is_empty()
        || !blocked_todo.is_empty()
        || !suggested_batches.is_empty()
}

fn build_status_next_steps(
    needs_review: &[Value],
    inbox: &[Value],
    suggested_batches: &[Value],
    in_progress: &[Value],
    ready_todo: &[Value],
) -> Vec<String> {
    let mut hints = Vec::new();
    if let Some(item) = needs_review.first() {
        let id = str_field(item, "id");
        hints.push(format!(
            "metis work show {id}                       # inspect delivery awaiting review"
        ));
        hints.push(format!(
            "metis work review {id} --approve           # accept delivery"
        ));
    }
    if let Some(item) = inbox.first() {
        let id = str_field(item, "id");
        hints.push(format!(
            "metis work approve {id}                    # move inbox item to todo"
        ));
    }
    if let Some(batch) = suggested_batches.first() {
        let id = str_field(batch, "id");
        hints.push(format!(
            "metis work batch accept {id}               # accept suggested batch"
        ));
    }
    if let Some(item) = in_progress.first() {
        let id = str_field(item, "id");
        hints.push(format!(
            "metis work show {id}                       # check in-progress item handoff"
        ));
    }
    if let Some(item) = ready_todo.first() {
        let id = str_field(item, "id");
        hints.push(format!(
            "metis work show {id}                       # inspect ready todo item"
        ));
    }
    if hints.is_empty() {
        hints.push(
            "metis work add \"<title>\" --why \"<reason>\" --goal \"<outcome>\" --approve"
                .to_owned(),
        );
    }
    hints.truncate(4);
    hints
}

fn render_list(value: &Value, tree: bool) -> String {
    let items = value.as_array().map_or(&[][..], Vec::as_slice);
    if items.is_empty() {
        return "No matching work items.\n".to_owned();
    }

    let mut out = String::new();
    if !tree {
        for item in items {
            let _ = writeln!(out, "{}", format_compact_item_line(item));
        }
        return out;
    }

    let present_ids: HashSet<&str> = items.iter().map(|i| str_field(i, "id")).collect();
    let mut children_by_parent: HashMap<&str, Vec<&Value>> = HashMap::new();
    let mut roots: Vec<&Value> = Vec::new();

    for item in items {
        if let Some(parent_id) = opt_str_field(item, "parentId")
            && present_ids.contains(parent_id)
        {
            children_by_parent.entry(parent_id).or_default().push(item);
            continue;
        }
        roots.push(item);
    }

    for root in roots {
        let line = format_compact_item_line(root);
        if let Some(orphan_parent) = opt_str_field(root, "parentId") {
            let _ = writeln!(out, "{line} (parent: {orphan_parent})");
        } else {
            let _ = writeln!(out, "{line}");
        }
        let root_id = str_field(root, "id");
        if let Some(children) = children_by_parent.get(root_id) {
            let last_idx = children.len().saturating_sub(1);
            for (idx, child) in children.iter().enumerate() {
                let branch = if idx == last_idx { "└─" } else { "├─" };
                let _ = writeln!(out, "  {branch} {}", format_compact_item_line(child));
            }
        }
    }

    out
}

fn render_show(value: &Value) -> String {
    let mut out = String::new();
    let item = value.get("item").unwrap_or(value);
    let children = value
        .get("children")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let handoffs = value
        .get("handoffs")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let deliveries = value
        .get("deliveries")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let artifacts = value
        .get("artifacts")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice);
    let batch = value.get("batch").filter(|v| v.is_object());

    render_show_intent(&mut out, item, batch, children);
    render_show_plan(&mut out, item);
    render_show_handoffs(&mut out, handoffs);
    render_show_deliveries(&mut out, deliveries, artifacts);

    out
}

fn render_show_intent(out: &mut String, item: &Value, batch: Option<&Value>, children: &[Value]) {
    let id = str_field(item, "id");
    let title = item_title(item);
    let _ = writeln!(out, "{id}  {title}");
    let _ = writeln!(out, "=== Intent ===");

    let state = str_field(item, "state");
    let kind = str_field(item, "kind");
    let space_id = str_field(item, "spaceId");
    let review = item_review_policy(item);
    let _ = writeln!(
        out,
        "Kind: {kind} | State: {state} | Review: {review} | Space: {space_id}"
    );

    if let Some(reason) = opt_str_field(item, "stateReason") {
        let _ = writeln!(out, "State reason: {reason}");
    }
    if let Some(priority) = item
        .get("intent")
        .and_then(|i| opt_str_field(i, "priority"))
    {
        let _ = writeln!(out, "Priority: {priority}");
    }
    if let Some(parent_id) = opt_str_field(item, "parentId") {
        let _ = writeln!(out, "Parent: {parent_id}");
    }
    if let Some(batch_obj) = batch {
        let _ = writeln!(
            out,
            "Batch: {} ({}, {})",
            str_field(batch_obj, "id"),
            str_field(batch_obj, "title"),
            str_field(batch_obj, "state")
        );
    } else if let Some(batch_id) = opt_str_field(item, "batchId") {
        let _ = writeln!(out, "Batch: {batch_id}");
    }

    let blocked_by = str_list(item, "blockedBy");
    if !blocked_by.is_empty() {
        let _ = writeln!(out, "Blocked by: {}", blocked_by.join(", "));
    }
    let depends_on = str_list(item, "dependsOn");
    if !depends_on.is_empty() {
        let _ = writeln!(out, "Depends on: {}", depends_on.join(", "));
    }
    let related_to = str_list(item, "relatedTo");
    if !related_to.is_empty() {
        let _ = writeln!(out, "Related to: {}", related_to.join(", "));
    }
    if let Some(tags) = item.get("intent").map(|i| str_list(i, "tags"))
        && !tags.is_empty()
    {
        let _ = writeln!(out, "Tags: {}", tags.join(", "));
    }
    if let Some(lease) = item.get("lease").filter(|v| v.is_object()) {
        let _ = writeln!(
            out,
            "Lease: actor={} expires={}",
            str_field(lease, "actor"),
            str_field(lease, "expiresAt")
        );
    }

    if let Some(why) = item.get("intent").and_then(|i| opt_str_field(i, "why")) {
        let _ = writeln!(out, "Why: {why}");
    }
    if let Some(goal) = item.get("intent").and_then(|i| opt_str_field(i, "goal")) {
        let _ = writeln!(out, "Goal: {goal}");
    }
    if let Some(refs) = item
        .get("intent")
        .and_then(|i| i.get("refs"))
        .and_then(Value::as_array)
        && !refs.is_empty()
    {
        let _ = writeln!(out, "Refs:");
        for r in refs {
            let r_kind = str_field(r, "kind");
            let target = str_field(r, "target");
            if let Some(label) = opt_str_field(r, "label") {
                let _ = writeln!(out, "  - {r_kind}: {target} ({label})");
            } else {
                let _ = writeln!(out, "  - {r_kind}: {target}");
            }
        }
    }
    if !children.is_empty() {
        let _ = writeln!(out, "Children ({}):", children.len());
        for child in children {
            let _ = writeln!(out, "  - {}", format_compact_item_line(child));
        }
    }
}

fn format_verification_spec(spec: &Value) -> String {
    match str_field(spec, "kind") {
        "none" | "" => "none".to_owned(),
        "command" => {
            let run = str_field(spec, "run");
            format!("command `{run}`")
        }
        "artifact" => {
            let names = str_list(spec, "requiredNames");
            let min_count = spec.get("minCount").and_then(Value::as_u64);
            let mut parts = vec!["artifact".to_owned()];
            if !names.is_empty() {
                parts.push(format!("required=[{}]", names.join(", ")));
            }
            if let Some(min) = min_count {
                parts.push(format!("minCount={min}"));
            }
            parts.join(" ")
        }
        "git" => {
            let mut parts = vec!["git".to_owned()];
            if let Some(cmd) = opt_str_field(spec, "command") {
                parts.push(format!("command=`{cmd}`"));
            }
            if spec.get("isolated").and_then(Value::as_bool) == Some(true) {
                parts.push("isolated=true".to_owned());
            }
            parts.join(" ")
        }
        other => other.to_owned(),
    }
}

fn render_show_plan(out: &mut String, item: &Value) {
    let _ = writeln!(out, "\n=== Plan ===");
    if let Some(verification) = item.get("verification").filter(|v| v.is_object()) {
        let _ = writeln!(
            out,
            "Verification: {}",
            format_verification_spec(verification)
        );
    }
    let Some(plan) = item.get("plan").filter(|v| v.is_object()) else {
        let _ = writeln!(out, "(no plan recorded)");
        return;
    };

    if let Some(summary) = opt_str_field(plan, "summary") {
        let _ = writeln!(out, "Summary: {summary}");
    }
    if let Some(size) = opt_str_field(plan, "estimatedSize") {
        let _ = writeln!(out, "Estimated scale: {size}");
    }
    let scope = str_list(plan, "expectedScope");
    if !scope.is_empty() {
        let _ = writeln!(out, "Expected scope: {}", scope.join(", "));
    }
    if let Some(steps) = plan.get("steps").and_then(Value::as_array)
        && !steps.is_empty()
    {
        let _ = writeln!(out, "Steps:");
        for step in steps {
            let mark = if step.get("done").and_then(Value::as_bool) == Some(true) {
                "x"
            } else {
                " "
            };
            let _ = writeln!(out, "  [{mark}] {}", str_field(step, "text"));
        }
    }
    if let Some(plan_ver) = plan.get("verification").filter(|v| v.is_object()) {
        let _ = writeln!(
            out,
            "Plan verification: {}",
            format_verification_spec(plan_ver)
        );
    }
    let updated_by = str_field(plan, "updatedBy");
    let updated_at = str_field(plan, "updatedAt");
    if !updated_by.is_empty() || !updated_at.is_empty() {
        let _ = writeln!(out, "Updated: {updated_at} by {updated_by}");
    }
}

fn render_show_handoffs(out: &mut String, handoffs: &[Value]) {
    let _ = writeln!(out, "\n=== Handoff ===");
    if handoffs.is_empty() {
        let _ = writeln!(out, "(no handoffs recorded)");
        return;
    }

    for entry in handoffs {
        let kind = str_field(entry, "kind");
        let created_at = str_field(entry, "createdAt");
        let actor = str_field(entry, "actor");
        let _ = writeln!(out, "[{kind}] {created_at} ({actor})");
        if let Some(summary) = opt_str_field(entry, "summary") {
            let _ = writeln!(out, "  Summary: {summary}");
        }
        let decisions = str_list(entry, "decisions");
        if !decisions.is_empty() {
            let _ = writeln!(out, "  Decisions: {}", decisions.join("; "));
        }
        let pitfalls = str_list(entry, "pitfalls");
        if !pitfalls.is_empty() {
            let _ = writeln!(out, "  Pitfalls: {}", pitfalls.join("; "));
        }
        if let Some(next_step) = opt_str_field(entry, "nextStep") {
            let _ = writeln!(out, "  Next step: {next_step}");
        }
        let changed = str_list(entry, "changedPaths");
        if !changed.is_empty() {
            let _ = writeln!(out, "  Changed paths: {}", changed.join(", "));
        }
    }
}

fn render_show_deliveries(out: &mut String, deliveries: &[Value], artifacts: &[Value]) {
    let _ = writeln!(out, "\n=== Delivery ===");
    if deliveries.is_empty() {
        let _ = writeln!(out, "(no deliveries recorded)");
    } else {
        let artifacts_by_id: HashMap<&str, &Value> = artifacts
            .iter()
            .filter_map(|a| opt_str_field(a, "id").map(|id| (id, a)))
            .collect();

        for delivery in deliveries {
            let attempt = u64_field(delivery, "attempt");
            let status = str_field(delivery, "status");
            let actor = str_field(delivery, "actor");
            let created_at = str_field(delivery, "createdAt");
            let _ = writeln!(
                out,
                "Attempt #{attempt} [{status}] by {actor} at {created_at}"
            );
            if let Some(summary) = opt_str_field(delivery, "summary") {
                let _ = writeln!(out, "  Summary: {summary}");
            }
            if let Some(how) = opt_str_field(delivery, "howToExperience") {
                let _ = writeln!(out, "  How to experience:");
                for line in how.lines() {
                    let _ = writeln!(out, "    {line}");
                }
            }
            if let Some(ver) = delivery.get("verification").filter(|v| v.is_object()) {
                let v_status = str_field(ver, "status");
                let v_kind = str_field(ver, "kind");
                let duration_ms = u64_field(ver, "durationMs");
                let _ = writeln!(
                    out,
                    "  Verification: {v_status} ({v_kind}, {duration_ms}ms)"
                );
                if let Some(summary) = opt_str_field(ver, "outputSummary") {
                    let _ = writeln!(out, "    {}", truncate_single_line(summary, 140));
                }
            }
            if let Some(reviewed_by) = opt_str_field(delivery, "reviewedBy") {
                if let Some(note) = opt_str_field(delivery, "reviewNote") {
                    let _ = writeln!(out, "  Review by {reviewed_by}: {note}");
                } else {
                    let _ = writeln!(out, "  Reviewed by: {reviewed_by}");
                }
            }
            let art_ids = str_list(delivery, "artifactIds");
            if !art_ids.is_empty() {
                let _ = writeln!(out, "  Artifacts:");
                for art_id in art_ids {
                    if let Some(art) = artifacts_by_id.get(art_id.as_str()) {
                        let _ = writeln!(out, "    - {}", format_artifact_line(art));
                    } else {
                        let _ = writeln!(out, "    - {art_id}");
                    }
                }
            }
        }
    }

    let standalone_artifacts: Vec<&Value> = artifacts
        .iter()
        .filter(|a| opt_str_field(a, "deliveryId").is_none())
        .collect();
    if !standalone_artifacts.is_empty() {
        let _ = writeln!(out, "Item artifacts:");
        for art in standalone_artifacts {
            let _ = writeln!(out, "  - {}", format_artifact_line(art));
        }
    }
}

fn format_artifact_line(art: &Value) -> String {
    let name = str_field(art, "name");
    let mime = str_field(art, "mimeType");
    let bytes = u64_field(art, "sizeBytes");
    let sha = str_field(art, "sha256");
    let sha_prefix: String = sha.chars().take(12).collect();
    format!("{name} ({mime}, {bytes} B, sha256:{sha_prefix})")
}

fn render_item_summary(verb: &str, value: &Value) -> String {
    let id = str_field(value, "id");
    let state = str_field(value, "state");
    let kind = str_field(value, "kind");
    let title = item_title(value);
    format!("{verb} {id} [{state}] ({kind}) {title}\n")
}

fn render_review(value: &Value) -> String {
    let mut out = String::new();
    if let Some(item) = value.get("item") {
        let _ = write!(out, "{}", render_item_summary("Reviewed", item));
    }
    if let Some(delivery) = value.get("delivery") {
        let attempt = u64_field(delivery, "attempt");
        let status = str_field(delivery, "status");
        let _ = writeln!(out, "Delivery #{attempt}: {status}");
        if let Some(note) = opt_str_field(delivery, "reviewNote") {
            let _ = writeln!(out, "Note: {note}");
        }
    }
    out
}

fn render_batch(value: &Value) -> String {
    let mut out = String::new();
    let action = str_field(value, "action");
    match action {
        "list" => {
            let batches = value
                .get("batches")
                .and_then(Value::as_array)
                .map_or(&[][..], Vec::as_slice);
            if batches.is_empty() {
                return "No batches in this space.\n".to_owned();
            }
            for batch in batches {
                let _ = writeln!(
                    out,
                    "{}  [{:<9}] {}",
                    str_field(batch, "id"),
                    str_field(batch, "state"),
                    str_field(batch, "title")
                );
            }
        }
        "assign" => {
            let items = value
                .get("items")
                .and_then(Value::as_array)
                .map_or(&[][..], Vec::as_slice);
            let _ = writeln!(out, "Assigned {} item(s):", items.len());
            for item in items {
                let _ = writeln!(out, "  {}", format_compact_item_line(item));
            }
        }
        _ => {
            if let Some(batch) = value.get("batch").filter(|v| v.is_object()) {
                let _ = writeln!(
                    out,
                    "{}  [{}] {}",
                    str_field(batch, "id"),
                    str_field(batch, "state"),
                    str_field(batch, "title")
                );
                if let Some(rationale) = opt_str_field(batch, "rationale") {
                    let _ = writeln!(out, "Rationale: {rationale}");
                }
                if let Some(approach) = opt_str_field(batch, "sharedApproach") {
                    let _ = writeln!(out, "Approach:  {approach}");
                }
                let suggested = str_list(batch, "suggestedItemIds");
                if !suggested.is_empty() {
                    let _ = writeln!(out, "Suggested items: {}", suggested.join(", "));
                }
            } else {
                let _ = writeln!(out, "Batch not found.");
            }
        }
    }
    out
}

fn render_search(value: &Value) -> String {
    let hits = value.as_array().map_or(&[][..], Vec::as_slice);
    if hits.is_empty() {
        return "No matching work items.\n".to_owned();
    }
    let mut out = String::new();
    for hit in hits {
        if let Some(item) = hit.get("item") {
            let matched = str_list(hit, "matchedIn");
            let matched_badge = if matched.is_empty() {
                String::new()
            } else {
                format!(" [matched: {}]", matched.join(", "))
            };
            let _ = writeln!(out, "{}{matched_badge}", format_compact_item_line(item));
        }
        if let Some(snippet) = opt_str_field(hit, "snippet") {
            let _ = writeln!(out, "    {}", truncate_single_line(snippet, 120));
        }
    }
    out
}

fn render_space(value: &Value) -> String {
    let mut out = String::new();
    match str_field(value, "action") {
        "list" => {
            let spaces = value
                .get("spaces")
                .and_then(Value::as_array)
                .map_or(&[][..], Vec::as_slice);
            if spaces.is_empty() {
                return "No registered work spaces.\n".to_owned();
            }
            for space in spaces {
                let id = str_field(space, "id");
                let kind = str_field(space, "kind");
                let name = str_field(space, "name");
                let root = opt_str_field(space, "rootPath").unwrap_or("-");
                let _ = writeln!(out, "{id:<18} [{kind:<9}] {name} ({root})");
            }
        }
        _ => {
            if let Some(space) = value.get("space").filter(|v| v.is_object()) {
                let _ = writeln!(
                    out,
                    "Space: {} ({}, {})",
                    str_field(space, "name"),
                    str_field(space, "kind"),
                    str_field(space, "id")
                );
                if let Some(root) = opt_str_field(space, "rootPath") {
                    let _ = writeln!(out, "Root:  {root}");
                }
                if let Some(common) = opt_str_field(space, "gitCommonDir") {
                    let _ = writeln!(out, "Git:   {common}");
                }
                if let Some(branch) = opt_str_field(space, "integrationBranch") {
                    let _ = writeln!(out, "Branch: {branch}");
                }
            } else {
                let _ = writeln!(out, "Space not found.");
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    use std::sync::atomic::{AtomicU64, Ordering};

    #[derive(Debug, Parser)]
    struct TestCli {
        #[command(flatten)]
        work: WorkArgs,
    }

    fn parse(args: &[&str]) -> WorkArgs {
        let mut tokens = vec!["work"];
        tokens.extend_from_slice(args);
        TestCli::try_parse_from(tokens)
            .expect("valid work args")
            .work
    }

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "metis-work-cli-unit-{}-{}-{seq}",
                std::process::id(),
                tag
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).expect("create unit temp dir");
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn cli_parses_global_flags_before_and_after_subcommands() {
        let default_cmd = parse(&["--json", "--global"]);
        assert!(default_cmd.json);
        assert!(default_cmd.global_space);
        assert!(default_cmd.command.is_none());

        let after = parse(&["status", "--recent", "3", "--json", "--space", "git-abc"]);
        assert!(after.json);
        assert_eq!(after.space.as_deref(), Some("git-abc"));
        assert!(matches!(
            after.command,
            Some(WorkCommand::Status(StatusArgs { recent: 3 }))
        ));

        let add = parse(&[
            "add",
            "Ship CLI",
            "--why",
            "Owner workflow",
            "--goal",
            "Dual-mode CLI",
            "--review",
            "human",
            "--ref",
            "file:src/main.rs",
            "--depends-on",
            "G-1",
            "--approve",
            "--json",
        ]);
        assert!(add.json);
        let Some(WorkCommand::Add(add_args)) = add.command else {
            panic!("expected Add");
        };
        assert_eq!(add_args.title, "Ship CLI");
        assert!(add_args.approve);
        assert_eq!(add_args.review, Some(ReviewPolicyArg::Human));
        assert_eq!(add_args.refs, vec!["file:src/main.rs"]);
        assert_eq!(add_args.depends_on, vec!["G-1"]);
    }

    #[test]
    fn ref_spec_parser_handles_explicit_kinds_urls_and_paths() {
        assert_eq!(
            parse_ref_spec("file:crates/metis/src/main.rs").unwrap(),
            json!({ "kind": "file", "target": "crates/metis/src/main.rs" })
        );
        assert_eq!(
            parse_ref_spec("doc:docs/work/README.md").unwrap(),
            json!({ "kind": "doc", "target": "docs/work/README.md" })
        );
        assert_eq!(
            parse_ref_spec("url:https://example.com/a?x=1").unwrap(),
            json!({ "kind": "url", "target": "https://example.com/a?x=1" })
        );
        assert_eq!(
            parse_ref_spec("https://example.com/direct").unwrap(),
            json!({ "kind": "url", "target": "https://example.com/direct" })
        );
        assert_eq!(
            parse_ref_spec("item:G-1").unwrap(),
            json!({ "kind": "item", "target": "G-1" })
        );
        assert_eq!(
            parse_ref_spec("commit:deadbeef").unwrap(),
            json!({ "kind": "commit", "target": "deadbeef" })
        );
        assert_eq!(
            parse_ref_spec("src/lib.rs").unwrap(),
            json!({ "kind": "file", "target": "src/lib.rs" })
        );
        assert!(parse_ref_spec("file:   ").is_err());
        assert!(parse_ref_spec("   ").is_err());
    }

    #[test]
    fn add_request_defaults_kind_to_goal_or_task_when_parent_given() {
        let selector = SpaceSelectorInput::Global;
        let goal_args = parse(&["add", "Top Goal"]);
        let Some(WorkCommand::Add(goal_cmd)) = goal_args.command else {
            panic!("expected Add");
        };
        let goal_req = build_add_request(&selector, &goal_cmd).unwrap();
        assert_eq!(goal_req["kind"], "goal");
        assert_eq!(goal_req["global"], true);

        let task_args = parse(&["add", "Leaf Task", "--parent", "G-1"]);
        let Some(WorkCommand::Add(task_cmd)) = task_args.command else {
            panic!("expected Add");
        };
        let task_req = build_add_request(&selector, &task_cmd).unwrap();
        assert_eq!(task_req["kind"], "task");
        assert_eq!(task_req["parentId"], "G-1");
    }

    #[test]
    fn edit_request_rejects_empty_patch_and_supports_clear_batch() {
        let empty = parse(&["edit", "G-1"]);
        let Some(WorkCommand::Edit(empty_cmd)) = empty.command else {
            panic!("expected Edit");
        };
        assert!(matches!(
            build_edit_request(&empty_cmd),
            Err(WorkCliError::Input { .. })
        ));

        let clear = parse(&["edit", "G-1", "--clear-batch"]);
        let Some(WorkCommand::Edit(clear_cmd)) = clear.command else {
            panic!("expected Edit");
        };
        let req = build_edit_request(&clear_cmd).unwrap();
        assert_eq!(req["itemId"], "G-1");
        assert!(req["batchId"].is_null());
    }

    #[test]
    fn remote_error_preserves_code_message_and_details_in_human_and_json() {
        let err = WorkCliError::remote(
            "work/not-found".to_owned(),
            "Item \"T-404\" not found".to_owned(),
            json!({ "itemId": "T-404" }),
        );
        let display = err.to_string();
        assert!(display.contains("[work/not-found]"));
        assert!(display.contains("T-404"));
        assert!(display.contains("Details:"));

        let json_payload = err.to_error_json();
        assert_eq!(json_payload["ok"], false);
        assert_eq!(json_payload["error"]["code"], "work/not-found");
        assert_eq!(json_payload["error"]["details"]["itemId"], "T-404");
    }

    #[test]
    fn parse_bridge_response_handles_ok_remote_error_and_malformed_output() {
        let ok = parse_bridge_response(
            "work/status",
            &BridgeProcessOutput {
                exit_code: Some(0),
                stdout: br#"{"ok":true,"value":{"counts":{"todo":1}}}"#.to_vec(),
                stderr: Vec::new(),
                stdout_truncated: false,
            },
        )
        .unwrap();
        assert_eq!(ok["counts"]["todo"], 1);

        let err = parse_bridge_response(
            "work/show",
            &BridgeProcessOutput {
                exit_code: Some(0),
                stdout: br#"{"ok":false,"error":{"code":"work/not-found","message":"missing","details":{"itemId":"T-9"}}}"#.to_vec(),
                stderr: Vec::new(),
                stdout_truncated: false,
            },
        )
        .unwrap_err();
        match err {
            WorkCliError::Remote {
                code,
                message,
                details,
                ..
            } => {
                assert_eq!(code, "work/not-found");
                assert_eq!(message, "missing");
                assert_eq!(details["itemId"], "T-9");
            }
            other => panic!("expected Remote error, got {other:?}"),
        }

        let bad = parse_bridge_response(
            "work/status",
            &BridgeProcessOutput {
                exit_code: Some(1),
                stdout: Vec::new(),
                stderr: b"boom".to_vec(),
                stdout_truncated: false,
            },
        )
        .unwrap_err();
        assert!(matches!(bad, WorkCliError::Bridge { .. }));
        assert!(bad.to_string().contains("boom"));
    }

    #[test]
    fn render_list_tree_indents_children_under_goals() {
        let items = json!([
            {
                "id": "G-1",
                "kind": "goal",
                "parentId": null,
                "batchId": "B-1",
                "state": "todo",
                "blockedBy": [],
                "childSummary": { "total": 2, "done": 1 },
                "intent": { "title": "Parent Goal", "reviewPolicy": "human" }
            },
            {
                "id": "T-1",
                "kind": "task",
                "parentId": "G-1",
                "batchId": null,
                "state": "done",
                "blockedBy": [],
                "intent": { "title": "First Child", "reviewPolicy": "auto" }
            },
            {
                "id": "T-2",
                "kind": "task",
                "parentId": "G-1",
                "batchId": null,
                "state": "todo",
                "blockedBy": ["T-1"],
                "intent": { "title": "Second Child", "reviewPolicy": "auto" }
            }
        ]);
        let rendered = render_list(&items, true);
        assert!(rendered.contains("G-1"));
        assert!(rendered.contains("[human review]"));
        assert!(rendered.contains("[batch:B-1]"));
        assert!(rendered.contains("(1/2)"));
        assert!(rendered.contains("  ├─ T-1"));
        assert!(rendered.contains("  └─ T-2"));
        assert!(rendered.contains("[blocked: T-1]"));
    }

    #[test]
    fn render_show_outputs_all_four_sections() {
        let detail = json!({
            "item": {
                "id": "G-1",
                "spaceId": "git-1234567890ab",
                "kind": "goal",
                "parentId": null,
                "batchId": "B-1",
                "state": "review",
                "stateReason": null,
                "dependsOn": [],
                "relatedTo": ["T-5"],
                "blockedBy": [],
                "intent": {
                    "title": "Build CLI",
                    "why": "Fast owner triage",
                    "goal": "Ship metis work",
                    "reviewPolicy": "human",
                    "refs": [{ "kind": "file", "target": "crates/metis/src/work_cli.rs" }],
                    "tags": ["cli"]
                },
                "verification": { "kind": "command", "run": "cargo test" },
                "plan": {
                    "summary": "Implement router and renderers",
                    "estimatedSize": "medium",
                    "expectedScope": ["crates/metis/src/work_cli.rs"],
                    "steps": [{ "text": "Write router", "done": true }],
                    "updatedBy": "agent",
                    "updatedAt": "2026-12-08T10:00:00Z"
                }
            },
            "children": [],
            "batch": { "id": "B-1", "title": "CLI Batch", "state": "active" },
            "handoffs": [
                {
                    "id": "ho_1",
                    "kind": "handoff",
                    "actor": "agent",
                    "summary": "Router implemented",
                    "decisions": ["Dual-mode RPC first"],
                    "pitfalls": ["Never spawn private host"],
                    "nextStep": "Add tests",
                    "changedPaths": ["crates/metis/src/work_cli.rs"],
                    "createdAt": "2026-12-08T11:00:00Z"
                },
                {
                    "id": "ho_2",
                    "kind": "turn_trace",
                    "actor": "agent",
                    "summary": "Auto trace",
                    "decisions": [],
                    "pitfalls": [],
                    "nextStep": null,
                    "changedPaths": [],
                    "createdAt": "2026-12-08T11:05:00Z"
                }
            ],
            "deliveries": [
                {
                    "id": "del_1",
                    "attempt": 1,
                    "actor": "agent",
                    "status": "needs_review",
                    "summary": "CLI ready",
                    "howToExperience": "Run `metis work status` in any git repo.",
                    "artifactIds": ["art_1"],
                    "verification": {
                        "status": "passed",
                        "kind": "command",
                        "durationMs": 420,
                        "outputSummary": "all green"
                    },
                    "createdAt": "2026-12-08T12:00:00Z"
                }
            ],
            "artifacts": [
                {
                    "id": "art_1",
                    "deliveryId": "del_1",
                    "name": "demo.txt",
                    "mimeType": "text/plain",
                    "sizeBytes": 42,
                    "sha256": "abcdef0123456789abcdef"
                }
            ]
        });

        let rendered = render_show(&detail);
        assert!(rendered.contains("=== Intent ==="));
        assert!(rendered.contains("=== Plan ==="));
        assert!(rendered.contains("=== Handoff ==="));
        assert!(rendered.contains("=== Delivery ==="));
        assert!(rendered.contains("[handoff]"));
        assert!(rendered.contains("[turn_trace]"));
        assert!(rendered.contains("How to experience:"));
        assert!(rendered.contains("Run `metis work status` in any git repo."));
        assert!(rendered.contains("demo.txt (text/plain, 42 B, sha256:abcdef012345)"));
    }

    #[test]
    fn render_status_highlights_attention_buckets_recent_done_and_next_steps() {
        let overview = json!({
            "space": {
                "id": "git-1234567890ab",
                "kind": "git",
                "name": "metis",
                "rootPath": "/tmp/metis",
                "integrationBranch": "main"
            },
            "counts": {
                "review": 1,
                "inbox": 1,
                "inProgress": 0,
                "todo": 2,
                "readyTodo": 1,
                "blockedTodo": 1,
                "done": 3,
                "deferred": 0,
                "dropped": 0
            },
            "needsReview": [{
                "id": "T-1",
                "kind": "task",
                "state": "review",
                "blockedBy": [],
                "intent": { "title": "Check delivery", "reviewPolicy": "human" },
                "latestDelivery": { "howToExperience": "Open the CLI and run status" }
            }],
            "inbox": [{
                "id": "G-2",
                "kind": "goal",
                "state": "inbox",
                "blockedBy": [],
                "intent": { "title": "Triage me", "reviewPolicy": "auto" }
            }],
            "inProgress": [],
            "readyTodo": [{
                "id": "T-3",
                "kind": "task",
                "state": "todo",
                "blockedBy": [],
                "intent": { "title": "Ready work", "reviewPolicy": "auto" }
            }],
            "blockedTodo": [{
                "id": "T-4",
                "kind": "task",
                "state": "todo",
                "blockedBy": ["T-3"],
                "intent": { "title": "Waiting work", "reviewPolicy": "auto" }
            }],
            "suggestedBatches": [],
            "recentDone": [{
                "id": "T-0",
                "kind": "task",
                "state": "done",
                "blockedBy": [],
                "intent": { "title": "Done task", "reviewPolicy": "auto" },
                "latestDelivery": { "howToExperience": "Try `metis work ls`" }
            }]
        });

        let rendered = render_status(&overview);
        assert!(rendered.contains("Space: metis (git, git-1234567890ab)"));
        assert!(rendered.contains("Needs Review (1):"));
        assert!(rendered.contains("Inbox (1):"));
        assert!(rendered.contains("Todo (1 ready, 1 blocked):"));
        assert!(rendered.contains("[blocked: T-3]"));
        assert!(rendered.contains("Recently Done (1):"));
        assert!(rendered.contains("Try `metis work ls`"));
        assert!(rendered.contains("metis work review T-1 --approve"));
        assert!(rendered.contains("metis work approve G-2"));
    }

    #[test]
    fn batch_complete_parses_builds_decide_request_and_renders_completed_batch() {
        let parsed = parse(&["batch", "complete", "B-7", "--json"]);
        assert!(parsed.json);
        let Some(WorkCommand::Batch(batch_args)) = parsed.command else {
            panic!("expected Batch");
        };
        assert!(matches!(
            &batch_args.command,
            BatchCommand::Complete(BatchCompleteArgs { batch_id }) if batch_id == "B-7"
        ));

        let (req, show_id) =
            build_batch_request(&SpaceSelectorInput::Global, &batch_args.command).unwrap();
        assert!(show_id.is_none());
        assert_eq!(
            req,
            json!({
                "action": "decide",
                "batchId": "B-7",
                "decision": "complete",
            })
        );

        let blank = BatchCommand::Complete(BatchCompleteArgs {
            batch_id: "   ".to_owned(),
        });
        assert!(matches!(
            build_batch_request(&SpaceSelectorInput::Global, &blank),
            Err(WorkCliError::Input { .. })
        ));

        let rendered = render_batch(&json!({
            "action": "decide",
            "batch": {
                "id": "B-7",
                "state": "completed",
                "title": "CLI Wave",
                "rationale": "Shared work_cli polish",
                "sharedApproach": "Single cohesive PR"
            }
        }));
        assert!(rendered.contains("B-7  [completed] CLI Wave"));
        assert!(rendered.contains("Rationale: Shared work_cli polish"));
        assert!(rendered.contains("Approach:  Single cohesive PR"));
    }

    fn write_private_file(path: &Path, bytes: &[u8]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent dir");
        }
        fs::write(path, bytes).expect("write private file");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            fs::set_permissions(path, fs::Permissions::from_mode(0o600))
                .expect("chmod 0600 private file");
        }
    }

    fn hold_private_host_lock(state_root: &Path) -> fs::File {
        fs::create_dir_all(state_root).expect("create state root");
        let lock_path = state_root.join(HOST_LOCK_FILE_NAME);
        let mut opts = fs::OpenOptions::new();
        opts.read(true).write(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            opts.mode(0o600);
        }
        let file = opts.open(&lock_path).expect("open host.lock");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o600))
                .expect("chmod 0600 host.lock");
        }
        file.try_lock().expect("acquire exclusive host.lock");
        file
    }

    #[test]
    fn router_does_not_probe_host_when_lock_is_absent_and_reports_missing_bridge() {
        let dir = TempDir::new("missing-bridge");
        let router = WorkRouter::new(WorkRuntimePaths {
            state_root: dir.0.clone(),
            host_home: dir.0.join("host"),
            node_executable: PathBuf::from("node"),
            bridge_entrypoint: dir.0.join("does-not-exist.js"),
        });

        let err = router
            .call("work/status", &json!({ "global": true }))
            .unwrap_err();
        assert!(matches!(err, WorkCliError::Bridge { .. }));
        assert!(err.to_string().contains("does-not-exist.js"));
    }

    fn write_connection_payload(
        path: &Path,
        protocol: Option<u64>,
        version: &str,
        mode: &str,
        secret_token: &str,
    ) {
        let mut obj = Map::new();
        obj.insert("webUrl".to_owned(), json!("http://127.0.0.1:1234/"));
        obj.insert(
            "authUrl".to_owned(),
            json!(format!(
                "http://127.0.0.1:1234/connect?token={secret_token}"
            )),
        );
        if let Some(proto) = protocol {
            obj.insert("controlAddress".to_owned(), json!("127.0.0.1:12345"));
            obj.insert("protocol".to_owned(), json!(proto));
        }
        obj.insert("version".to_owned(), json!(version));
        obj.insert("pid".to_owned(), json!(std::process::id()));
        obj.insert("instance".to_owned(), json!(1));
        obj.insert("mode".to_owned(), json!(mode));
        obj.insert("startedAt".to_owned(), json!(1_700_000_000_000_u64));
        write_private_file(path, Value::Object(obj).to_string().as_bytes());
    }

    #[test]
    fn router_fails_closed_on_live_host_protocol_mismatch_and_corrupt_metadata() {
        let dir = TempDir::new("host-protocol-mismatch");
        let host_home = dir.0.join("host");
        let connection_path = host_home.join(crate::headless::CONNECTION_FILE_NAME);
        let router = WorkRouter::new(WorkRuntimePaths {
            state_root: dir.0.clone(),
            host_home,
            node_executable: PathBuf::from("node"),
            bridge_entrypoint: dir.0.join("does-not-exist.js"),
        });
        let secret_token = "super-secret-launch-token";

        // 1. Live lock held + missing connection.json still falls back to offline bridge.
        let lock = hold_private_host_lock(&dir.0);
        let missing_conn_err = router
            .call("work/status", &json!({ "global": true }))
            .unwrap_err();
        assert!(matches!(missing_conn_err, WorkCliError::Bridge { .. }));

        // 2. Live lock held + unsupported protocol fails closed without invoking bridge or leaking token.
        write_connection_payload(&connection_path, Some(99), "9.9.9", "service", secret_token);
        let unsupported_err = router
            .call("work/status", &json!({ "global": true }))
            .unwrap_err();
        assert!(matches!(unsupported_err, WorkCliError::Runtime { .. }));
        let unsupported_msg = unsupported_err.to_string();
        assert!(unsupported_msg.contains("protocol 99"), "{unsupported_msg}");
        assert!(
            unsupported_msg.contains(&format!("protocol {SUPPORTED_HOST_PROTOCOL}")),
            "{unsupported_msg}"
        );
        assert!(!unsupported_msg.contains(secret_token));

        // 3. Live lock held + legacy Host without protocol field fails closed.
        write_connection_payload(&connection_path, None, "0.1.0", "private", secret_token);
        let legacy_err = router
            .call("work/status", &json!({ "global": true }))
            .unwrap_err();
        assert!(matches!(legacy_err, WorkCliError::Runtime { .. }));
        assert!(legacy_err.to_string().contains("legacy private Host"));
        assert!(!legacy_err.to_string().contains(secret_token));

        // 4. Live lock held + non-numeric protocol fails closed with neutral inspection advice.
        let non_numeric_payload = json!({
            "webUrl": "http://127.0.0.1:1234/",
            "authUrl": format!("http://127.0.0.1:1234/connect?token={secret_token}"),
            "controlAddress": "127.0.0.1:12345",
            "protocol": "v2-beta",
            "version": "2.0.0-beta",
            "pid": std::process::id(),
            "instance": 1,
            "mode": "service",
            "startedAt": 1_700_000_000_000_u64,
        });
        write_private_file(&connection_path, non_numeric_payload.to_string().as_bytes());
        let non_numeric_err = router
            .call("work/status", &json!({ "global": true }))
            .unwrap_err();
        match &non_numeric_err {
            WorkCliError::Runtime { message, help } => {
                assert!(message.contains("protocol non-numeric"), "{message}");
                assert!(!message.contains(secret_token));
                assert!(help.contains("inspect the running Metis service"), "{help}");
                assert!(!help.contains("update and restart"), "{help}");
                assert!(!help.contains("upgrade this"), "{help}");
            }
            other => panic!("expected Runtime error, got {other:?}"),
        }

        // 5. Live lock held + corrupt connection.json fails closed.
        write_private_file(&connection_path, b"{not-valid-json");
        let corrupt_err = router
            .call("work/status", &json!({ "global": true }))
            .unwrap_err();
        assert!(matches!(corrupt_err, WorkCliError::Runtime { .. }));
        assert!(
            corrupt_err
                .to_string()
                .contains("unreadable connection metadata")
        );

        // 6. Once lock is released, stale incompatible connection.json falls back cleanly to offline bridge.
        write_connection_payload(&connection_path, Some(99), "9.9.9", "service", secret_token);
        drop(lock);
        let offline_err = router
            .call("work/status", &json!({ "global": true }))
            .unwrap_err();
        assert!(matches!(offline_err, WorkCliError::Bridge { .. }));
    }

    #[test]
    fn incompatible_host_help_distinguishes_older_newer_and_unknown_protocols() {
        let older_service = incompatible_host_help(HostMode::Service, None);
        assert!(
            older_service.contains("update and restart"),
            "{older_service}"
        );
        let older_numeric = incompatible_host_help(HostMode::Private, Some("0"));
        assert!(
            older_numeric.contains("old Metis desktop"),
            "{older_numeric}"
        );

        let newer_service = incompatible_host_help(HostMode::Service, Some("99"));
        assert!(
            newer_service.contains("upgrade this `metis` CLI"),
            "{newer_service}"
        );
        let newer_private = incompatible_host_help(HostMode::Private, Some("99"));
        assert!(
            newer_private.contains("newer `metis` CLI"),
            "{newer_private}"
        );

        for raw in ["non-numeric", "", "1.5", "-1"] {
            let svc_help = incompatible_host_help(HostMode::Service, Some(raw));
            assert!(
                svc_help.contains("inspect the running Metis service"),
                "raw={raw}: {svc_help}"
            );
            assert!(
                !svc_help.contains("update and restart"),
                "raw={raw}: {svc_help}"
            );
            assert!(!svc_help.contains("upgrade this"), "raw={raw}: {svc_help}");

            let priv_help = incompatible_host_help(HostMode::Private, Some(raw));
            assert!(
                priv_help.contains("inspect `connection.json`"),
                "raw={raw}: {priv_help}"
            );
            assert!(!priv_help.contains("old Metis"), "raw={raw}: {priv_help}");
            assert!(
                !priv_help.contains("newer `metis`"),
                "raw={raw}: {priv_help}"
            );
        }
    }

    #[test]
    fn read_live_host_connection_fails_closed_after_repeated_rotation_while_lock_held() {
        let host_home = Path::new("/tmp/metis-host-rotation-test");
        let make_err = || {
            Err(ConnectionReadError::UnsupportedProtocol {
                protocol: "99".to_owned(),
                version: crate::session_transport::ReleaseVersion::from("9.9.9"),
                mode: HostMode::Service,
                published: b"snapshot".to_vec(),
            })
        };

        // Both attempts see rotating incompatible snapshots while the lock stays held -> fail closed.
        let held_err =
            read_live_host_connection_with(host_home, make_err, |_| false, || true).unwrap_err();
        assert!(
            matches!(held_err, WorkCliError::Runtime { ref message, .. } if message.contains("changed repeatedly")),
            "unexpected error: {held_err:?}"
        );

        // If the lock is released right as the second unstable read finishes -> allow offline fallback.
        let mut lock_checks = 0_usize;
        let released = read_live_host_connection_with(
            host_home,
            make_err,
            |_| false,
            || {
                lock_checks += 1;
                // True during loop iterations 1 & 2, then false on post-loop re-check.
                lock_checks <= 2
            },
        )
        .expect("free lock should allow offline fallback");
        assert!(released.is_none());
        assert_eq!(lock_checks, 3);
    }
}
