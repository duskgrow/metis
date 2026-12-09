//! Real-Host coverage for the asynchronous Session transport: ordered frames,
//! `$events` approvals, command failures, and connection closure.

mod support;

use std::{
    fs,
    process::Command,
    time::{Duration, Instant, UNIX_EPOCH},
};

use metis::{
    client::{
        ApprovalOutcome, ApprovalRequest, AttachmentErrorReason, ClientError, CommandDescriptor,
        CommandExecuteOutcome, CommandExecuteResponse, CommandSubmitAttachment, DshClientConfig,
        FileReferenceKind, HostEvent, ModelRoute, ModelSelection, PERMISSION_PRESET_CUSTOM,
        PermissionSelection, PromptMode, PromptPart, SessionProjections, UploadedAttachment,
        parse_file_attachment_ref, parse_image_attachment_ref, parse_permission_selection,
    },
    journal::SessionJournal,
    runtime::DshSupervisor,
    session_transport::{
        LocalSession, LocalSessionConfig, SessionTransport, TransportCommand, TransportEvent,
        WorkspaceDiffMode,
    },
};
use serde_json::{Value, json};
use support::{
    TestDirectory, approval_runtime_config, fixture_runtime_config, real_dsh_entrypoint,
    runtime_config,
};
use tokio::sync::mpsc;

const WAIT: Duration = Duration::from_secs(30);

struct TransportFixture {
    // Held for cleanup; the Session id is only needed during setup.
    _directory: TestDirectory,
    local: LocalSession,
    transport: SessionTransport,
    events: mpsc::Receiver<TransportEvent>,
}

fn approval_transport(name: &str) -> TransportFixture {
    let directory = TestDirectory::new(name);
    start_transport(directory, true)
}

fn start_transport(directory: TestDirectory, approval_fixture: bool) -> TransportFixture {
    // Product cold start owns project opening and Session creation; transport
    // tests start from that same prepared state rather than duplicating setup.
    let local = LocalSession::start(
        &DshSupervisor::system(),
        &LocalSessionConfig::local_path(
            if approval_fixture {
                approval_runtime_config(&directory)
            } else {
                runtime_config(&directory, real_dsh_entrypoint())
            },
            &directory.path,
            DshClientConfig::default(),
            UNIX_EPOCH,
        )
        .expect("UTF-8 test directory"),
    )
    .expect("prepare local project Session");
    assert_ne!(local.session_id().expect("initial session"), "");
    let mut transport = local.spawn_transport().expect("initial session transport");
    let events = transport.take_events().expect("take transport events");
    TransportFixture {
        _directory: directory,
        local,
        transport,
        events,
    }
}

fn run_artifacts(home: &std::path::Path) -> Vec<fs::DirEntry> {
    fs::read_dir(home)
        .expect("read ephemeral parent")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect ephemeral entries")
        .into_iter()
        .filter(|entry| {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            name.starts_with("run-") || name.starts_with(".run-")
        })
        .collect()
}

fn next_event(
    events: &mut mpsc::Receiver<TransportEvent>,
    wake: &mut mpsc::Receiver<()>,
    what: &str,
) -> TransportEvent {
    let deadline = Instant::now() + WAIT;
    loop {
        if let Ok(event) = events.try_recv() {
            return event;
        }
        if wake.try_recv().is_err() {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
    }
}

fn expect_connected(fixture: &mut TransportFixture) {
    // The wake must arrive with the first event; polling events alone would
    // not catch a missing wake signal.
    let deadline = Instant::now() + WAIT;
    loop {
        match fixture.transport.wake().try_recv() {
            Ok(()) => break,
            Err(mpsc::error::TryRecvError::Empty) => {
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(mpsc::error::TryRecvError::Disconnected) => {
                panic!("wake channel closed before Connected")
            }
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for connect wake"
        );
    }
    match next_event(&mut fixture.events, fixture.transport.wake(), "Connected") {
        TransportEvent::Connected { client_id } => assert_ne!(client_id, ""),
        other => panic!("expected Connected, got {other:?}"),
    }
}

fn next_follow_frame(
    events: &mut mpsc::Receiver<TransportEvent>,
    wake: &mut mpsc::Receiver<()>,
    predicate: impl Fn(&serde_json::Value) -> bool,
    what: &str,
) {
    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline {
        match next_event(events, wake, what) {
            TransportEvent::FollowFrame(frame) if predicate(&frame) => return,
            TransportEvent::CommandFailed {
                operation, error, ..
            } => {
                panic!("{operation} failed while waiting for {what}: {error}");
            }
            TransportEvent::Closed { reason } => {
                panic!("transport closed while waiting for {what}: {reason:?}");
            }
            _ => {}
        }
    }
    panic!("timed out waiting for {what}");
}

fn wait_until(mut predicate: impl FnMut() -> bool, what: &str) {
    let deadline = Instant::now() + WAIT;
    while !predicate() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[test]
fn real_host_git_diff_round_trips_success_and_project_errors() {
    let directory = TestDirectory::new("git-diff-transport");
    let git = |args: &[&str]| {
        let output = Command::new("git")
            .args(["--no-pager", "--no-optional-locks"])
            .args(args)
            .current_dir(&directory.path)
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .expect("run Git fixture command");
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    git(&["init", "--quiet"]);
    git(&["config", "user.name", "Metis Git Diff Test"]);
    git(&["config", "user.email", "metis@example.invalid"]);
    fs::write(directory.path.join("tracked.txt"), "before\n").expect("write tracked file");
    git(&["add", "tracked.txt"]);
    git(&["commit", "--quiet", "-m", "initial"]);
    fs::write(directory.path.join("tracked.txt"), "after\n").expect("modify tracked file");

    let mut fixture = start_transport(directory, false);
    expect_connected(&mut fixture);
    next_follow_frame(
        &mut fixture.events,
        fixture.transport.wake(),
        |frame| frame.get("type").and_then(serde_json::Value::as_str) == Some("snapshot"),
        "the opening snapshot",
    );
    let project_id = fixture.local.project().expect("project").project_id.clone();
    fixture
        .transport
        .commands()
        .try_send(TransportCommand::GitDiff {
            request_id: 11,
            project_id: project_id.clone(),
        })
        .expect("request the project diff");
    loop {
        match next_event(
            &mut fixture.events,
            fixture.transport.wake(),
            "Git diff result",
        ) {
            TransportEvent::GitDiff {
                request_id: 11,
                result: Ok(patch),
            } => {
                assert!(patch.contains("diff --git a/tracked.txt b/tracked.txt"));
                assert!(patch.contains("-before"));
                assert!(patch.contains("+after"));
                break;
            }
            TransportEvent::GitDiff { request_id, result } => {
                panic!("unexpected diff result for {request_id}: {result:?}");
            }
            TransportEvent::CommandFailed {
                operation, error, ..
            } => panic!("{operation} failed: {error}"),
            TransportEvent::Closed { reason } => panic!("transport closed: {reason:?}"),
            _ => {}
        }
    }

    fixture
        .transport
        .commands()
        .try_send(TransportCommand::GitDiff {
            request_id: 12,
            project_id: "missing-project".to_owned(),
        })
        .expect("request an invalid project diff");
    loop {
        match next_event(
            &mut fixture.events,
            fixture.transport.wake(),
            "Git diff error",
        ) {
            TransportEvent::GitDiff {
                request_id: 12,
                result: Err(_),
            } => break,
            TransportEvent::GitDiff { request_id, result } => {
                panic!("unexpected diff result for {request_id}: {result:?}");
            }
            TransportEvent::Closed { reason } => panic!("transport closed: {reason:?}"),
            _ => {}
        }
    }
    fixture.transport.close_and_join();
    fixture.local.shutdown().expect("stop Git Diff Host");
}

#[test]
fn durable_home_survives_success_and_startup_failure() {
    let directory = TestDirectory::new("durable-home-retention");
    let root = directory.path.join("state");
    let home = root.join("host");
    let mut runtime = runtime_config(&directory, real_dsh_entrypoint());
    runtime.home.clone_from(&home);
    let config = LocalSessionConfig::local_path(
        runtime,
        &directory.path,
        DshClientConfig::default(),
        UNIX_EPOCH,
    )
    .expect("UTF-8 test directory");
    let connection = home.join(metis::headless::CONNECTION_FILE_NAME);
    let mut local = LocalSession::start_ephemeral(&DshSupervisor::system(), &config)
        .expect("start private Host");
    assert!(connection.is_file());
    assert!(run_artifacts(&home).is_empty());
    let durable = home.join("host-profile").join("package.json");
    assert!(durable.is_file());

    local.shutdown().expect("stop private Host");
    assert!(home.is_dir());
    assert!(durable.is_file());
    assert!(!connection.exists());
    drop(local);
    assert!(home.is_dir());
    assert!(durable.is_file());

    let mut missing_runtime = runtime_config(&directory, real_dsh_entrypoint());
    missing_runtime.home.clone_from(&home);
    missing_runtime.metis_executable = directory.path.join("missing-metis");
    let mut missing_config = config;
    *missing_config.local_runtime_mut().expect("local runtime") = missing_runtime;
    assert!(LocalSession::start_ephemeral(&DshSupervisor::system(), &missing_config).is_err());
    assert!(home.is_dir());
    assert!(durable.is_file());
    assert!(!connection.exists());
    assert!(run_artifacts(&home).is_empty());
}

#[test]
#[allow(clippy::too_many_lines)] // One linear real-Host scenario stays readable as a whole.
fn prompt_approval_and_failure_round_trip_through_real_host() {
    let mut fixture = approval_transport("session-transport");
    expect_connected(&mut fixture);
    next_follow_frame(
        &mut fixture.events,
        fixture.transport.wake(),
        |frame| frame.get("type").and_then(serde_json::Value::as_str) == Some("snapshot"),
        "the opening snapshot",
    );

    let commands = fixture.transport.commands();
    commands
        .try_send(TransportCommand::Prompt {
            request_id: "metis-transport-test-prompt-1".to_owned(),
            mode: metis::client::PromptMode::Queue,
            text: "METIS_TEST_APPROVAL verify the working directory".to_owned(),
        })
        .expect("record prompt intent");
    let approval = loop {
        match next_event(
            &mut fixture.events,
            fixture.transport.wake(),
            "live approval request",
        ) {
            TransportEvent::Host(HostEvent::Approval(request)) => break request,
            TransportEvent::CommandFailed {
                operation, error, ..
            } => {
                panic!("{operation} failed before the approval arrived: {error}");
            }
            TransportEvent::Closed { reason } => {
                panic!("transport closed before the approval arrived: {reason:?}");
            }
            _ => {}
        }
    };

    // A foreign generation is rejected locally and reported honestly instead
    // of being acknowledged as a Host decision.
    let mut forged: ApprovalRequest = approval.clone();
    forged.client_id = "foreign-generation".to_owned();
    commands
        .try_send(TransportCommand::Answer {
            request: forged,
            outcome: ApprovalOutcome::Rejected,
        })
        .expect("record forged answer");
    loop {
        match next_event(
            &mut fixture.events,
            fixture.transport.wake(),
            "forged answer failure",
        ) {
            TransportEvent::CommandFailed {
                operation: "$events/result",
                error: ClientError::Protocol(message),
                ..
            } => {
                assert!(message.contains("generation"), "local rejection: {message}");
                break;
            }
            TransportEvent::CommandFailed {
                operation, error, ..
            } => {
                panic!("unexpected {operation} failure: {error}");
            }
            TransportEvent::Closed { reason } => {
                panic!("transport closed before the forged answer failure: {reason:?}");
            }
            _ => {}
        }
    }

    commands
        .try_send(TransportCommand::Answer {
            request: approval,
            outcome: ApprovalOutcome::AllowedOnce,
        })
        .expect("record real answer");
    // The fixture logs the resolution; durable decision frames are covered by
    // the projection tests, so no particular follow frame is assumed here.
    let deadline = Instant::now() + WAIT;
    loop {
        while let Ok(event) = fixture.events.try_recv() {
            match event {
                TransportEvent::CommandFailed {
                    operation, error, ..
                } => {
                    panic!("{operation} failed after the real answer: {error}");
                }
                TransportEvent::Closed { reason } => {
                    panic!("transport closed after the real answer: {reason:?}");
                }
                _ => {}
            }
        }
        if fixture
            .local
            .runtime()
            .output_snapshot()
            .contains("[metis-test] approval resolved")
        {
            break;
        }
        if Instant::now() >= deadline {
            for line in fixture
                .local
                .runtime()
                .output_snapshot()
                .lines()
                .filter(|line| line.contains("[metis-test]"))
                .collect::<Vec<_>>()
            {
                eprintln!("{line}");
            }
            panic!("approval fixture did not resolve after the real answer");
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    fixture
        .local
        .shutdown()
        .expect("stop approval fixture Host");
    loop {
        if let TransportEvent::Closed { .. } = next_event(
            &mut fixture.events,
            fixture.transport.wake(),
            "Closed after Host stop",
        ) {
            break;
        }
    }
    drop(fixture.events);
    fixture.transport.close_and_join();
}

#[test]
fn close_and_join_finishes_without_draining_events() {
    let mut fixture = approval_transport("transport-close-backpressure");
    expect_connected(&mut fixture);
    fixture
        .transport
        .commands()
        .try_send(TransportCommand::Prompt {
            request_id: "metis-transport-test-prompt-close".to_owned(),
            mode: metis::client::PromptMode::Queue,
            text: "METIS_TEST_APPROVAL keep events flowing".to_owned(),
        })
        .expect("record prompt intent");
    // Let the approval flow produce events without draining the queue.
    std::thread::sleep(Duration::from_millis(300));
    let started = Instant::now();
    fixture.transport.close_and_join();
    assert!(
        started.elapsed() < WAIT,
        "close_and_join must interrupt backpressured publishes"
    );
}

#[test]
fn drop_signals_close_and_the_thread_exits() {
    let mut fixture = approval_transport("transport-drop-close");
    expect_connected(&mut fixture);
    let thread = fixture.transport.thread().expect("take thread handle");
    drop(fixture.transport);
    wait_until(|| thread.is_finished(), "transport thread exit after drop");
    thread.join().expect("join transport thread");
}

#[test]
fn unreachable_host_reports_closed_instead_of_panicking() {
    // Bind and release a loopback port so the target is very likely closed.
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .expect("bind probe port")
        .local_addr()
        .expect("probe address")
        .port();
    let auth_url = format!("http://127.0.0.1:{port}/connect?token=unreachable");
    let mut transport = SessionTransport::spawn(
        &auth_url,
        "session-1",
        DshClientConfig {
            request_timeout: Duration::from_secs(2),
            stream_open_timeout: Duration::from_secs(2),
        },
    );
    let mut events = transport.take_events().expect("take transport events");
    match next_event(&mut events, transport.wake(), "Closed for unreachable Host") {
        TransportEvent::Closed {
            reason: Some(error),
        } => {
            assert!(
                !format!("{error}").contains("unreachable"),
                "error must not echo the auth token"
            );
        }
        other => panic!("expected Closed with a reason, got {other:?}"),
    }
    drop(events);
    transport.close_and_join();
}

#[test]
#[allow(clippy::too_many_lines)] // End-to-end real-Host projection RPC and stream scenario.
fn real_host_projections_rpc_and_observe_stream_sync_baseline_and_updates() {
    let directory = TestDirectory::new("projections-transport");
    let local = LocalSession::start(
        &DshSupervisor::system(),
        &LocalSessionConfig::local_path(
            fixture_runtime_config(&directory, "model-fixture.js"),
            &directory.path,
            DshClientConfig::default(),
            UNIX_EPOCH,
        )
        .expect("UTF-8 test directory"),
    )
    .expect("prepare local project Session with model fixture");
    let session_id = local.session_id().expect("initial session").to_owned();
    let project_client = local.project_client();

    // Direct `session/projections` RPC and `session/observeProjections` stream coverage.
    let async_runtime = tokio::runtime::Runtime::new().expect("create async test runtime");
    async_runtime.block_on(async {
        let client = project_client
            .connect_client()
            .await
            .expect("connect projection probe client");

        let missing = client
            .session_projections("missing-session-for-projections-test")
            .await
            .expect("query missing session projections");
        assert_eq!(missing, None, "absent Session must return null -> None");

        let mut direct_stream = client
            .observe_projections(&session_id)
            .await
            .expect("open session/observeProjections and verify ready frame");
        let initial = client
            .session_projections(&session_id)
            .await
            .expect("query initial session projections")
            .expect("live Session projections present");
        let SessionProjections::Sequenced(initial_baseline) = initial else {
            panic!("expected Sequenced projections for live Session, got {initial:?}");
        };
        assert!(initial_baseline.as_of_seq >= -1);

        // Renaming the Session commits a durable title event and emits a live projection update.
        client
            .rename_session(&session_id, "Slice 1B Title")
            .await
            .expect("rename Session");
        let deadline = Instant::now() + WAIT;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for direct observeProjections title update"
            );
            let update = tokio::time::timeout(remaining, direct_stream.next())
                .await
                .expect("direct observeProjections next within deadline")
                .expect("direct observeProjections frame ok")
                .expect("direct observeProjections stream open");
            if update.seq <= initial_baseline.as_of_seq {
                continue;
            }
            if update
                .changes
                .iter()
                .any(|change| change.key == "title" && change.val == json!("Slice 1B Title"))
            {
                break;
            }
        }
        direct_stream.cancel();
        client.close().await.expect("close probe client");
    });

    // End-to-end `SessionTransport` baseline sync (`ready` -> `session/projections`) and
    // strictly monotonic incremental `ProjectionUpdated` events across a real turn.
    let mut transport = local.spawn_transport().expect("initial session transport");
    let events = transport.take_events().expect("take transport events");
    let mut fixture = TransportFixture {
        _directory: directory,
        local,
        transport,
        events,
    };
    expect_connected(&mut fixture);

    let mut follow_as_of_seq: Option<i64> = None;
    let mut synced_baseline = None;
    let init_deadline = Instant::now() + WAIT;
    while follow_as_of_seq.is_none() || synced_baseline.is_none() {
        assert!(
            Instant::now() < init_deadline,
            "timed out waiting for follow snapshot and ProjectionsSnapshot"
        );
        match next_event(
            &mut fixture.events,
            fixture.transport.wake(),
            "follow snapshot and synced projections baseline",
        ) {
            TransportEvent::FollowFrame(frame)
                if frame.get("type").and_then(Value::as_str) == Some("snapshot") =>
            {
                follow_as_of_seq = frame
                    .get("projections")
                    .and_then(|p| p.get("asOfSeq"))
                    .and_then(Value::as_i64);
                assert!(
                    follow_as_of_seq.is_some(),
                    "follow snapshot must carry projections.asOfSeq: {frame}"
                );
            }
            TransportEvent::ProjectionsSnapshot(SessionProjections::Sequenced(baseline)) => {
                assert_eq!(
                    baseline.values.get("title"),
                    Some(&json!("Slice 1B Title")),
                    "synced baseline must include previously committed title"
                );
                synced_baseline = Some(baseline);
            }
            TransportEvent::ProjectionObserveStatus(status) => {
                panic!("unexpected projection observe status on real Host: {status:?}");
            }
            TransportEvent::Closed { reason } => {
                panic!("transport closed during baseline sync: {reason:?}");
            }
            _ => {}
        }
    }
    let follow_as_of_seq = follow_as_of_seq.expect("follow snapshot asOfSeq");
    let synced_baseline = synced_baseline.expect("synced projections baseline");
    assert!(
        synced_baseline.as_of_seq >= follow_as_of_seq,
        "synced baseline cursor ({}) must not lag follow snapshot ({follow_as_of_seq})",
        synced_baseline.as_of_seq
    );

    // Select the fixture model and execute one turn so `modelSelection`, `sessionStats`,
    // `tokenUsage`, `contextPressure`, and `contextBreakdown` projections emit live updates.
    fixture
        .transport
        .select_model(ModelSelection {
            route: ModelRoute {
                provider: "metis-model-reasoning".to_owned(),
                model: "metis-shared".to_owned(),
            },
            effort: Some("high".to_owned()),
        })
        .expect("enqueue SelectModel");
    fixture
        .transport
        .prompt_with_mode(
            "metis-projections-prompt-1".to_owned(),
            "report token usage through projections".to_owned(),
            PromptMode::Queue,
        )
        .expect("enqueue Prompt");

    let mut last_seq = synced_baseline.as_of_seq;
    let mut saw_model_selection = false;
    let mut observed_session_stats: Option<Value> = None;
    let mut observed_token_usage: Option<Value> = None;
    let mut observed_context_pressure: Option<Value> = None;
    let mut observed_context_breakdown: Option<Value> = None;
    let update_deadline = Instant::now() + WAIT;
    while !(saw_model_selection
        && observed_session_stats.is_some()
        && observed_token_usage.is_some()
        && observed_context_pressure.is_some()
        && observed_context_breakdown.is_some())
    {
        assert!(
            Instant::now() < update_deadline,
            "timed out waiting for projection updates (model={saw_model_selection}, sessionStats={observed_session_stats:?}, tokenUsage={observed_token_usage:?}, contextPressure={observed_context_pressure:?}, contextBreakdown={observed_context_breakdown:?})"
        );
        match next_event(
            &mut fixture.events,
            fixture.transport.wake(),
            "live projection updates",
        ) {
            TransportEvent::ProjectionUpdated(update) => {
                assert!(
                    update.seq > last_seq,
                    "projection updates must be strictly monotonic: got {} after {last_seq}",
                    update.seq
                );
                last_seq = update.seq;
                for change in update.changes {
                    match change.key.as_str() {
                        "modelSelection" => saw_model_selection = true,
                        "sessionStats"
                            if change.val.get("turns").and_then(Value::as_u64) == Some(1)
                                && change.val.get("steps").and_then(Value::as_u64) == Some(1) =>
                        {
                            observed_session_stats = Some(change.val);
                        }
                        "tokenUsage"
                            if change
                                .val
                                .get("uncachedInputTokens")
                                .and_then(Value::as_u64)
                                == Some(12)
                                && change.val.get("outputTokens").and_then(Value::as_u64)
                                    == Some(8) =>
                        {
                            observed_token_usage = Some(change.val);
                        }
                        "contextPressure"
                            if change.val.get("contextWindow").and_then(Value::as_u64)
                                == Some(128_000)
                                && change.val.get("pressureTokens").and_then(Value::as_u64)
                                    == Some(12) =>
                        {
                            observed_context_pressure = Some(change.val);
                        }
                        "contextBreakdown"
                            if change
                                .val
                                .get("messageTokens")
                                .and_then(Value::as_u64)
                                .is_some_and(|tokens| tokens > 0) =>
                        {
                            observed_context_breakdown = Some(change.val);
                        }
                        _ => {}
                    }
                }
            }
            TransportEvent::ProjectionObserveStatus(status) => {
                panic!("projection observation ended unexpectedly: {status:?}");
            }
            TransportEvent::CommandFailed {
                operation, error, ..
            } => panic!("{operation} failed during projection test: {error}"),
            TransportEvent::Closed { reason } => {
                panic!("transport closed during projection test: {reason:?}");
            }
            _ => {}
        }
    }

    let after = fixture
        .local
        .project_client()
        .session_projections(&session_id)
        .expect("read post-turn session/projections via LocalProjectClient")
        .expect("post-turn projections present");
    let SessionProjections::Sequenced(after_baseline) = after else {
        panic!("expected Sequenced post-turn projections, got {after:?}");
    };
    assert!(
        after_baseline.as_of_seq >= last_seq,
        "post-turn baseline cursor ({}) must cover last observed update ({last_seq})",
        after_baseline.as_of_seq
    );
    let session_stats = after_baseline
        .values
        .get("sessionStats")
        .expect("post-turn projections must include sessionStats");
    assert_eq!(session_stats.get("turns").and_then(Value::as_u64), Some(1));
    assert_eq!(session_stats.get("steps").and_then(Value::as_u64), Some(1));
    assert_eq!(
        session_stats.get("ttftSteps").and_then(Value::as_u64),
        Some(1)
    );
    assert_eq!(
        session_stats.get("decodeTokens").and_then(Value::as_u64),
        Some(8)
    );
    for timing_key in ["llmMs", "toolMs", "ttftMs", "decodeMs"] {
        assert!(
            session_stats
                .get(timing_key)
                .and_then(Value::as_f64)
                .is_some_and(|ms| ms.is_finite() && ms >= 0.0),
            "expected finite non-negative {timing_key} in sessionStats: {session_stats}"
        );
    }
    assert_eq!(
        after_baseline.values.get("tokenUsage"),
        observed_token_usage.as_ref()
    );
    assert_eq!(
        after_baseline.values.get("contextPressure"),
        observed_context_pressure.as_ref()
    );
    let context_breakdown = after_baseline
        .values
        .get("contextBreakdown")
        .expect("post-turn projections must include contextBreakdown");
    assert!(
        context_breakdown
            .get("systemTokens")
            .and_then(Value::as_u64)
            .is_some(),
        "expected non-negative systemTokens in contextBreakdown: {context_breakdown}"
    );
    assert!(
        context_breakdown
            .get("toolsTokens")
            .and_then(Value::as_u64)
            .is_some(),
        "expected non-negative toolsTokens in contextBreakdown: {context_breakdown}"
    );
    assert!(
        context_breakdown
            .get("messageTokens")
            .and_then(Value::as_u64)
            .is_some_and(|tokens| tokens > 0),
        "expected positive messageTokens in contextBreakdown: {context_breakdown}"
    );

    drop(fixture.events);
    fixture.transport.close_and_join();
    fixture
        .local
        .shutdown()
        .expect("stop projections test Host");
}

fn wait_for_permissions_snapshot(
    events: &mut mpsc::Receiver<TransportEvent>,
    wake: &mut mpsc::Receiver<()>,
    what: &str,
) -> PermissionSelection {
    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline {
        match next_event(events, wake, what) {
            TransportEvent::ProjectionsSnapshot(snapshot) => {
                return snapshot
                    .permission_selection()
                    .expect("parse permissions projection")
                    .expect("permissions projection present on real Host");
            }
            TransportEvent::ProjectionObserveStatus(status) => {
                panic!(
                    "projection observation ended unexpectedly while waiting for {what}: {status:?}"
                );
            }
            TransportEvent::Closed { reason } => {
                panic!("transport closed while waiting for {what}: {reason:?}");
            }
            _ => {}
        }
    }
    panic!("timed out waiting for {what}");
}

fn wait_for_permissions_update(
    events: &mut mpsc::Receiver<TransportEvent>,
    wake: &mut mpsc::Receiver<()>,
    expected_preset: &str,
    expected_request_id: Option<u64>,
    what: &str,
) {
    let deadline = Instant::now() + WAIT;
    let mut saw_result = expected_request_id.is_none();
    let mut saw_projection = false;
    while !(saw_result && saw_projection) {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {what} (saw_result={saw_result}, saw_projection={saw_projection})"
        );
        match next_event(events, wake, what) {
            TransportEvent::PermissionPresetResult {
                request_id,
                preset,
                result,
            } => {
                assert_eq!(Some(request_id), expected_request_id);
                assert_eq!(preset, expected_preset);
                result.unwrap_or_else(|error| {
                    panic!("permission preset switch to {expected_preset} failed: {error}")
                });
                saw_result = true;
            }
            TransportEvent::ProjectionUpdated(update) => {
                for change in update.changes {
                    if change.key == "permissions" {
                        let selection = parse_permission_selection(&change.val)
                            .expect("parse live permissions projection update");
                        if selection.current_value == expected_preset {
                            saw_projection = true;
                        }
                    }
                }
            }
            TransportEvent::ProjectionObserveStatus(status) => {
                panic!(
                    "projection observation ended unexpectedly while waiting for {what}: {status:?}"
                );
            }
            TransportEvent::Closed { reason } => {
                panic!("transport closed while waiting for {what}: {reason:?}");
            }
            _ => {}
        }
    }
}

fn assert_invalid_permission_presets_rejected(fixture: &mut TransportFixture) {
    for invalid in [
        "",
        "read-only\n/compact",
        "read-only /compact",
        PERMISSION_PRESET_CUSTOM,
    ] {
        assert!(
            matches!(
                fixture.transport.set_permission_preset(99, invalid),
                Err(ClientError::Protocol(_))
            ),
            "expected local rejection for invalid preset {invalid:?}"
        );
    }

    // Raw command channel also enforces validation in the worker without invoking Host RPC.
    fixture
        .transport
        .commands()
        .blocking_send(TransportCommand::SetPermissionPreset {
            request_id: 100,
            preset: "read-only /compact".to_owned(),
        })
        .expect("send raw malformed SetPermissionPreset");
    let deadline = Instant::now() + WAIT;
    loop {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for malformed preset rejection"
        );
        if let TransportEvent::PermissionPresetResult {
            request_id,
            preset,
            result,
        } = next_event(
            &mut fixture.events,
            fixture.transport.wake(),
            "malformed preset rejection",
        ) {
            assert_eq!(request_id, 100);
            assert_eq!(preset, "read-only /compact");
            assert!(matches!(result, Err(ClientError::Protocol(_))));
            break;
        }
    }

    // Unknown valid-syntax preset is rejected by the Host `/permission` handler without mutating state.
    fixture
        .transport
        .set_permission_preset(101, "nonexistent-preset")
        .expect("enqueue unknown preset");
    let deadline = Instant::now() + WAIT;
    loop {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for unknown preset rejection"
        );
        if let TransportEvent::PermissionPresetResult {
            request_id,
            preset,
            result,
        } = next_event(
            &mut fixture.events,
            fixture.transport.wake(),
            "unknown preset rejection",
        ) {
            assert_eq!(request_id, 101);
            assert_eq!(preset, "nonexistent-preset");
            assert!(
                matches!(result, Err(ClientError::Remote { ref code, .. }) if code == "permission/rejected"),
                "expected permission/rejected remote error, got {result:?}"
            );
            break;
        }
    }
}

#[test]
fn real_host_permission_presets_catalog_switch_and_cross_client_sync() {
    let directory = TestDirectory::new("permission-presets-transport");
    let mut primary = start_transport(directory, false);
    let session_id = primary
        .local
        .session_id()
        .expect("initial session")
        .to_owned();
    let project_client = primary.local.project_client();

    let catalog = project_client
        .permission_presets_catalog()
        .expect("read permissionPresets/catalog from real Host");
    assert_eq!(catalog.default_preset, "workspace-write");
    let expected = vec!["read-only", "workspace-write", "danger-full-access"];
    let option_values: Vec<&str> = catalog
        .options
        .iter()
        .map(|opt| opt.value.as_str())
        .collect();
    let default_values: Vec<&str> = catalog
        .default_options
        .iter()
        .map(|opt| opt.value.as_str())
        .collect();
    assert_eq!(option_values, expected);
    assert_eq!(default_values, expected);
    assert!(catalog.is_selectable("read-only"));
    assert!(catalog.is_selectable("workspace-write"));
    assert!(catalog.is_selectable("danger-full-access"));
    assert!(!catalog.is_selectable(PERMISSION_PRESET_CUSTOM));

    let unary_initial = project_client
        .session_projections(&session_id)
        .expect("read initial session/projections")
        .expect("initial projections present")
        .permission_selection()
        .expect("parse initial permissions projection")
        .expect("permissions key present");
    assert_eq!(unary_initial.current_value, "workspace-write");
    assert!(!unary_initial.is_custom());

    expect_connected(&mut primary);
    let primary_initial = wait_for_permissions_snapshot(
        &mut primary.events,
        primary.transport.wake(),
        "primary initial permissions snapshot",
    );
    assert_eq!(primary_initial.current_value, "workspace-write");

    // Attach a second concurrent client transport observing the same session.
    let mut peer_transport = project_client.spawn_transport(&session_id);
    let mut peer_events = peer_transport.take_events().expect("take peer events");
    match next_event(&mut peer_events, peer_transport.wake(), "peer Connected") {
        TransportEvent::Connected { client_id } => assert_ne!(client_id, ""),
        other => panic!("expected peer Connected, got {other:?}"),
    }
    let peer_initial = wait_for_permissions_snapshot(
        &mut peer_events,
        peer_transport.wake(),
        "peer initial permissions snapshot",
    );
    assert_eq!(peer_initial.current_value, "workspace-write");

    for (idx, next_preset) in ["read-only", "workspace-write"].into_iter().enumerate() {
        let request_id = (idx + 1) as u64;
        primary
            .transport
            .set_permission_preset(request_id, next_preset)
            .expect("enqueue permission preset switch");
        wait_for_permissions_update(
            &mut primary.events,
            primary.transport.wake(),
            next_preset,
            Some(request_id),
            "primary permission update",
        );
        wait_for_permissions_update(
            &mut peer_events,
            peer_transport.wake(),
            next_preset,
            None,
            "peer permission cross-client sync",
        );
    }

    assert_invalid_permission_presets_rejected(&mut primary);

    let final_selection = project_client
        .session_projections(&session_id)
        .expect("read final session/projections")
        .expect("final projections present")
        .permission_selection()
        .expect("parse final permissions projection")
        .expect("final permissions key present");
    assert_eq!(final_selection.current_value, "workspace-write");

    drop(peer_events);
    peer_transport.close_and_join();
    drop(primary.events);
    primary.transport.close_and_join();
    primary
        .local
        .shutdown()
        .expect("stop permission presets test Host");
}

fn find_command<'a>(commands: &'a [CommandDescriptor], name: &str) -> &'a CommandDescriptor {
    commands
        .iter()
        .find(|descriptor| descriptor.name == name)
        .unwrap_or_else(|| panic!("expected built-in command `{name}` in {commands:?}"))
}

fn assert_builtin_command_descriptors(commands: &[CommandDescriptor]) {
    let compact = find_command(commands, "compact");
    assert_eq!(
        compact.definition_id.as_deref(),
        Some("@deepseek-ai/dsh-command-compact")
    );
    assert_ne!(compact.description, "");
    assert!(!compact.accepts_attachments());

    let feedback = find_command(commands, "feedback");
    assert_eq!(
        feedback.definition_id.as_deref(),
        Some("@deepseek-ai/dsh-command-feedback")
    );
    assert_eq!(
        feedback.input.as_ref().map(|input| input.hint.as_str()),
        Some("<text>")
    );
    assert!(!feedback.accepts_attachments());

    let goal = find_command(commands, "goal");
    assert_eq!(
        goal.definition_id.as_deref(),
        Some("@deepseek-ai/dsh-command-goal")
    );
    assert!(
        goal.input
            .as_ref()
            .is_some_and(|input| !input.hint.is_empty() && input.attachments),
        "expected /goal to advertise input hint and attachments=true: {goal:?}"
    );
    assert!(goal.accepts_attachments());

    let permission = find_command(commands, "permission");
    assert_eq!(
        permission.definition_id.as_deref(),
        Some("@deepseek-ai/dsh-permission-presets")
    );
    assert_eq!(
        permission.input.as_ref().map(|input| input.hint.as_str()),
        Some("<preset>")
    );
    assert!(!permission.accepts_attachments());

    let plan = find_command(commands, "plan");
    assert_eq!(
        plan.definition_id.as_deref(),
        Some("@deepseek-ai/dsh-plan-mode")
    );
    assert!(
        plan.input
            .as_ref()
            .is_some_and(|input| !input.hint.is_empty() && input.attachments),
        "expected /plan to advertise input hint and attachments=true: {plan:?}"
    );
    assert!(plan.accepts_attachments());
}

fn collect_follow_events(frame: &Value, into: &mut Vec<Value>) {
    match frame.get("type").and_then(Value::as_str) {
        Some("event") => {
            if let Some(event) = frame.get("event") {
                into.push(event.clone());
            }
        }
        Some("events") => {
            if let Some(events) = frame.get("events").and_then(Value::as_array) {
                into.extend(events.iter().cloned());
            }
        }
        _ => {}
    }
}

#[test]
#[allow(clippy::too_many_lines)]
fn real_host_slash_command_list_execute_and_follow_events() {
    let directory = TestDirectory::new("slash-command-transport");
    let mut fixture = start_transport(directory, false);
    let session_id = fixture
        .local
        .session_id()
        .expect("initial session")
        .to_owned();
    let project_client = fixture.local.project_client();

    expect_connected(&mut fixture);
    next_follow_frame(
        &mut fixture.events,
        fixture.transport.wake(),
        |frame| frame.get("type").and_then(Value::as_str) == Some("snapshot"),
        "opening follow snapshot",
    );

    // 1. Unary `LocalProjectClient::list_commands` against real Host.
    let unary_commands = project_client
        .list_commands(&session_id)
        .expect("list_commands against real Host");
    assert_builtin_command_descriptors(&unary_commands);

    // 2. Transport `RefreshCommands` emits `TransportEvent::CommandsCatalog` matching unary list.
    fixture
        .transport
        .refresh_commands()
        .expect("enqueue RefreshCommands");
    let deadline = Instant::now() + WAIT;
    let transport_commands = loop {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for CommandsCatalog"
        );
        match next_event(
            &mut fixture.events,
            fixture.transport.wake(),
            "CommandsCatalog",
        ) {
            TransportEvent::CommandsCatalog(Ok(commands)) => break commands,
            TransportEvent::CommandsCatalog(Err(error)) => {
                panic!("CommandsCatalog failed on real Host: {error}");
            }
            TransportEvent::Closed { reason } => {
                panic!("transport closed while waiting for CommandsCatalog: {reason:?}");
            }
            _ => {}
        }
    };
    assert_eq!(transport_commands, unary_commands);

    // 3. Execute `/permission` (valid query), `/permission invalid-nonexistent` (handler error),
    //    and `/nonexistent-cmd` (unmatched), and collect both `CommandExecuted` receipts and
    //    durable `command/run` + `command/done` events from `session/follow`.
    fixture
        .transport
        .execute_command(1, "/permission", Vec::new())
        .expect("enqueue /permission");
    fixture
        .transport
        .execute_command(2, "/permission invalid-nonexistent", Vec::new())
        .expect("enqueue /permission invalid-nonexistent");
    fixture
        .transport
        .execute_command(3, "/nonexistent-cmd", Vec::new())
        .expect("enqueue /nonexistent-cmd");

    let mut query_command_id: Option<String> = None;
    let mut error_command_id: Option<String> = None;
    let mut saw_not_matched = false;
    let mut follow_events: Vec<Value> = Vec::new();

    let exec_deadline = Instant::now() + WAIT;
    loop {
        let have_receipts =
            query_command_id.is_some() && error_command_id.is_some() && saw_not_matched;
        let have_lifecycle = query_command_id.as_ref().is_some_and(|id| {
            follow_events.iter().any(|ev| {
                ev.get("type").and_then(Value::as_str) == Some("command/run")
                    && ev.pointer("/data/commandId").and_then(Value::as_str) == Some(id.as_str())
            }) && follow_events.iter().any(|ev| {
                ev.get("type").and_then(Value::as_str) == Some("command/done")
                    && ev.pointer("/data/commandId").and_then(Value::as_str) == Some(id.as_str())
            })
        }) && error_command_id.as_ref().is_some_and(|id| {
            follow_events.iter().any(|ev| {
                ev.get("type").and_then(Value::as_str) == Some("command/run")
                    && ev.pointer("/data/commandId").and_then(Value::as_str) == Some(id.as_str())
            }) && follow_events.iter().any(|ev| {
                ev.get("type").and_then(Value::as_str) == Some("command/done")
                    && ev.pointer("/data/commandId").and_then(Value::as_str) == Some(id.as_str())
            })
        });
        if have_receipts && have_lifecycle {
            break;
        }
        assert!(
            Instant::now() < exec_deadline,
            "timed out waiting for slash command receipts and follow lifecycle events (query={query_command_id:?}, error={error_command_id:?}, not_matched={saw_not_matched}, follow_events={follow_events:?})"
        );
        match next_event(
            &mut fixture.events,
            fixture.transport.wake(),
            "slash command receipt or follow event",
        ) {
            TransportEvent::CommandExecuted {
                request_id: 1,
                line,
                result,
            } => {
                assert_eq!(line, "/permission");
                match result.expect("/permission RPC ok") {
                    CommandExecuteResponse::Matched {
                        command_id,
                        result: CommandExecuteOutcome::Success { text, .. },
                    } => {
                        assert_ne!(command_id, "");
                        assert!(
                            text.as_deref()
                                .is_some_and(|body| body.contains("workspace-write")),
                            "expected /permission query output to include active preset, got {text:?}"
                        );
                        query_command_id = Some(command_id);
                    }
                    other => panic!("expected Matched Success for /permission, got {other:?}"),
                }
            }
            TransportEvent::CommandExecuted {
                request_id: 2,
                line,
                result,
            } => {
                assert_eq!(line, "/permission invalid-nonexistent");
                match result.expect("/permission invalid-nonexistent RPC ok") {
                    CommandExecuteResponse::Matched {
                        command_id,
                        result: CommandExecuteOutcome::Error { text },
                    } => {
                        assert_ne!(command_id, "");
                        assert_ne!(text, "");
                        error_command_id = Some(command_id);
                    }
                    other => panic!(
                        "expected Matched Error for /permission invalid-nonexistent, got {other:?}"
                    ),
                }
            }
            TransportEvent::CommandExecuted {
                request_id: 3,
                line,
                result,
            } => {
                assert_eq!(line, "/nonexistent-cmd");
                assert_eq!(
                    result.expect("/nonexistent-cmd RPC ok"),
                    CommandExecuteResponse::NotMatched
                );
                saw_not_matched = true;
            }
            TransportEvent::FollowFrame(frame) => {
                collect_follow_events(&frame, &mut follow_events);
            }
            TransportEvent::Closed { reason } => {
                panic!("transport closed during slash command test: {reason:?}");
            }
            _ => {}
        }
    }

    let query_id = query_command_id.expect("query command_id");
    let error_id = error_command_id.expect("error command_id");
    let query_done = follow_events
        .iter()
        .find(|ev| {
            ev.get("type").and_then(Value::as_str) == Some("command/done")
                && ev.pointer("/data/commandId").and_then(Value::as_str) == Some(query_id.as_str())
        })
        .expect("query command/done event");
    assert_eq!(
        query_done.pointer("/data/kind").and_then(Value::as_str),
        Some("success")
    );
    let error_done = follow_events
        .iter()
        .find(|ev| {
            ev.get("type").and_then(Value::as_str) == Some("command/done")
                && ev.pointer("/data/commandId").and_then(Value::as_str) == Some(error_id.as_str())
        })
        .expect("error command/done event");
    assert_eq!(
        error_done.pointer("/data/kind").and_then(Value::as_str),
        Some("error")
    );
    // Admission misses (`/nonexistent-cmd`) log no lifecycle events.
    assert!(
        !follow_events.iter().any(|ev| {
            ev.get("type").and_then(Value::as_str) == Some("command/run")
                && ev.pointer("/data/name").and_then(Value::as_str) == Some("nonexistent-cmd")
        }),
        "unmatched slash command must not append command/run: {follow_events:?}"
    );

    drop(fixture.events);
    fixture.transport.close_and_join();
    fixture
        .local
        .shutdown()
        .expect("stop slash command test Host");
}

const COMPACTION_TRANSPORT_FIXTURE_JS: &str = r#"import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const provider = "metis-compact-fixture";
const model = { id: "metis-compact-model", name: "Metis Compact Fixture", inputModalities: ["text"] };
const turnHoldMarker = "METIS_COMPACT_TURN_HOLD";
const turnReleaseFile = "metis-compact-turn.release";
const summaryHoldFile = "metis-compact-summary.hold";
const summaryStartedFile = "metis-compact-summary.started";

class CompactionFixtureAdapter {
  constructor(sessionCwd) {
    this.sessionCwd = sessionCwd;
    this.compactionCount = 0;
  }

  providerInfo(id) {
    return { id, name: "Metis Compact Fixture" };
  }

  providerRetryPolicy() {
    return undefined;
  }

  imageRequestPricing() {
    return undefined;
  }

  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes };
  }

  async listModels(providerId) {
    return [{ provider: providerId, ...model }];
  }

  async resolveModel(providerId, modelId, signal) {
    signal?.throwIfAborted();
    if (modelId !== model.id) throw new Error(`Unknown fixture model: ${modelId}`);
    return {
      provider: providerId,
      ...model,
      context: { contextWindow: 100_000 },
    };
  }

  async prepareCall(providerId, modelId, signal) {
    return {
      model: await this.resolveModel(providerId, modelId, signal),
      stream: (options) => this.stream(options),
    };
  }

  async *stream(options) {
    const { signal } = options;
    signal?.throwIfAborted();
    if (options.purpose === "compaction") {
      const cwd = this.sessionCwd(options.sessionId);
      if (cwd && existsSync(join(cwd, summaryHoldFile))) {
        writeFileSync(join(cwd, summaryStartedFile), "held");
        while (existsSync(join(cwd, summaryHoldFile))) {
          await delay(25, undefined, { signal });
        }
      }
      signal?.throwIfAborted();
      this.compactionCount += 1;
      const summary = `## Summary\n- Transport compaction checkpoint #${this.compactionCount}.`;
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text: summary };
      yield { type: "block-end", index: 0, block: { type: "text", text: summary } };
      yield { type: "usage", usage: { inputTokens: 100, outputTokens: 16, totalTokens: 116 } };
      yield { type: "finish", reason: { kind: "stop" } };
      return;
    }
    if (options.purpose !== undefined) {
      yield { type: "finish", reason: { kind: "stop" } };
      return;
    }
    const user = options.messages.findLast(
      (message) => message.role === "user" && message.source?.kind === "user",
    );
    const prompt = user?.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n") ?? "";
    const firstLine = prompt.split("\n")[0] ?? "";
    const filler = "deterministic-transport-detail ".repeat(80);
    const text = `Fixture reply for: ${firstLine}\n\n${filler}`;
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text };
    if (prompt.includes(turnHoldMarker)) {
      const cwd = this.sessionCwd(options.sessionId);
      if (cwd) {
        const releasePath = join(cwd, turnReleaseFile);
        while (!existsSync(releasePath)) {
          await delay(25, undefined, { signal });
        }
      }
    }
    signal?.throwIfAborted();
    yield { type: "block-end", index: 0, block: { type: "text", text } };
    yield { type: "usage", usage: { inputTokens: 320, outputTokens: 280, totalTokens: 600 } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

export const inject = ["llm", "sessions"];

export function apply(ctx) {
  ctx.llm.registerAdapter(
    [provider],
    new CompactionFixtureAdapter((sessionId) => ctx.sessions.get(sessionId)?.header.cwd),
  );
}
"#;

fn start_compaction_fixture_transport(directory: TestDirectory) -> TransportFixture {
    let mut runtime = runtime_config(&directory, real_dsh_entrypoint());
    fs::create_dir_all(&runtime.home).expect("create compaction fixture DSH_HOME");
    let fixture_js = directory.write(
        "compaction-transport-fixture.mjs",
        COMPACTION_TRANSPORT_FIXTURE_JS,
    );
    let patch = json!([
        { "id": "llm-deepseek", "disabled": true },
        { "id": "llm-deepseek-account", "disabled": true },
        { "id": "llm-pi-ai", "disabled": true },
        { "id": "session-title-llm", "disabled": true },
        { "id": "agent-default-model", "config": {
            "provider": "metis-compact-fixture", "model": "metis-compact-model"
        } },
        { "id": "compaction-basic", "config": {
            "modelPolicies": [
                {
                    "provider": "metis-compact-fixture",
                    "model": "metis-compact-model",
                    "thresholdRatio": 0.25,
                    "headroomTokens": 500,
                    "retainTokens": 20_000,
                    "maxTokens": 500,
                    "compactionRetries": 0
                }
            ]
        } },
        { "insert": [{ "id": "metis-test-compaction-model", "name": fixture_js }] }
    ]);
    fs::write(runtime.home.join("cordis.patch.yml"), patch.to_string())
        .expect("write compaction fixture cordis.patch.yml");
    runtime.startup_timeout = WAIT;

    let local = LocalSession::start(
        &DshSupervisor::system(),
        &LocalSessionConfig::local_path(
            runtime,
            &directory.path,
            DshClientConfig::default(),
            UNIX_EPOCH,
        )
        .expect("UTF-8 test directory"),
    )
    .expect("prepare local compaction fixture Session");
    let mut transport = local.spawn_transport().expect("initial session transport");
    let events = transport.take_events().expect("take transport events");
    TransportFixture {
        _directory: directory,
        local,
        transport,
        events,
    }
}

#[test]
#[allow(clippy::too_many_lines)] // End-to-end real-Host compaction transport scenario: no-op, busy, cancel, two passes with startSeq > endSeq, and session/events pagination.
fn real_host_compaction_manual_compact_busy_cancel_and_pagination() {
    let directory = TestDirectory::new("compaction-transport");
    let project_dir = directory.path.clone();
    let mut fixture = start_compaction_fixture_transport(directory);
    let session_id = fixture
        .local
        .session_id()
        .expect("initial session")
        .to_owned();
    let project_client = fixture.local.project_client();

    expect_connected(&mut fixture);
    next_follow_frame(
        &mut fixture.events,
        fixture.transport.wake(),
        |frame| frame.get("type").and_then(Value::as_str) == Some("snapshot"),
        "opening follow snapshot",
    );

    let mut follow_events: Vec<Value> = Vec::new();
    let await_command = |fixture: &mut TransportFixture,
                         follow_events: &mut Vec<Value>,
                         expected_request_id: u64|
     -> metis::client::ClientResult<CommandExecuteResponse> {
        let deadline = Instant::now() + WAIT;
        loop {
            assert!(
                Instant::now() < deadline,
                "timed out waiting for CommandExecuted request_id={expected_request_id}"
            );
            match next_event(
                &mut fixture.events,
                fixture.transport.wake(),
                "CommandExecuted receipt",
            ) {
                TransportEvent::CommandExecuted {
                    request_id, result, ..
                } if request_id == expected_request_id => return result,
                TransportEvent::FollowFrame(frame) => collect_follow_events(&frame, follow_events),
                TransportEvent::Closed { reason } => {
                    panic!("transport closed during compaction command: {reason:?}");
                }
                _ => {}
            }
        }
    };

    let await_follow_predicate =
        |fixture: &mut TransportFixture,
         follow_events: &mut Vec<Value>,
         what: &str,
         predicate: &dyn Fn(&[Value]) -> bool| {
            let deadline = Instant::now() + WAIT;
            while !predicate(follow_events) {
                assert!(Instant::now() < deadline, "timed out waiting for {what}");
                match next_event(&mut fixture.events, fixture.transport.wake(), what) {
                    TransportEvent::FollowFrame(frame) => {
                        collect_follow_events(&frame, follow_events);
                    }
                    TransportEvent::Closed { reason } => {
                        panic!("transport closed while waiting for {what}: {reason:?}");
                    }
                    _ => {}
                }
            }
        };

    // 1. Fresh Session: `/compact` returns "No compactable history yet." and zero compaction events.
    fixture
        .transport
        .execute_command(1, "/compact", Vec::new())
        .expect("enqueue initial /compact");
    match await_command(&mut fixture, &mut follow_events, 1).expect("initial /compact ok") {
        CommandExecuteResponse::Matched {
            result:
                CommandExecuteOutcome::Success {
                    text,
                    source_event_seq,
                },
            ..
        } => {
            assert_eq!(text.as_deref(), Some("No compactable history yet."));
            assert_eq!(source_event_seq, None);
        }
        other => panic!("expected Matched Success no-op, got {other:?}"),
    }
    assert!(
        !follow_events.iter().any(|ev| {
            ev.get("type")
                .and_then(Value::as_str)
                .is_some_and(|kind| kind.starts_with("compaction/"))
        }),
        "no-op /compact must not append compaction/* events"
    );

    // 2. Held turn: `/compact` while turn is running returns Host busy error cleanly.
    let turn_filler = "transport-history-payload ".repeat(80);
    fixture
        .transport
        .prompt_with_mode(
            "turn-1-held",
            format!("METIS_COMPACT_TURN_HOLD TURN_1\n{turn_filler}"),
            PromptMode::Queue,
        )
        .expect("enqueue held turn 1");
    await_follow_predicate(&mut fixture, &mut follow_events, "turn 1 start", &|evs| {
        evs.iter()
            .any(|ev| ev.get("type").and_then(Value::as_str) == Some("turn/start"))
    });
    fixture
        .transport
        .execute_command(2, "/compact", Vec::new())
        .expect("enqueue busy /compact");
    match await_command(&mut fixture, &mut follow_events, 2).expect("busy /compact RPC ok") {
        CommandExecuteResponse::Matched {
            result: CommandExecuteOutcome::Error { text },
            ..
        } => {
            assert!(
                text.contains("active compaction, or the agent is not idle"),
                "expected Host busy error copy, got {text:?}"
            );
        }
        other => panic!("expected Matched Error for busy /compact, got {other:?}"),
    }
    fs::write(project_dir.join("metis-compact-turn.release"), "go").expect("release held turn 1");
    await_follow_predicate(&mut fixture, &mut follow_events, "turn 1 end", &|evs| {
        evs.iter()
            .filter(|ev| ev.get("type").and_then(Value::as_str) == Some("turn/end"))
            .count()
            >= 1
    });

    // 3. Turn 2 so history is compactable.
    fixture
        .transport
        .prompt_with_mode(
            "turn-2",
            format!("TRANSPORT_TURN_2\n{turn_filler}"),
            PromptMode::Queue,
        )
        .expect("enqueue turn 2");
    await_follow_predicate(&mut fixture, &mut follow_events, "turn 2 end", &|evs| {
        evs.iter()
            .filter(|ev| ev.get("type").and_then(Value::as_str) == Some("turn/end"))
            .count()
            >= 2
    });

    // 4. Cancel an in-flight `/compact` via `cancel_command` while summarization is held.
    let summary_hold = project_dir.join("metis-compact-summary.hold");
    let summary_started = project_dir.join("metis-compact-summary.started");
    fs::write(&summary_hold, "hold").expect("arm summary hold");
    fixture
        .transport
        .execute_command(3, "/compact", Vec::new())
        .expect("enqueue cancellable /compact");
    let started_deadline = Instant::now() + WAIT;
    while !summary_started.exists() {
        assert!(
            Instant::now() < started_deadline,
            "timed out waiting for held compaction summary call to start"
        );
        if let Ok(TransportEvent::FollowFrame(frame)) = fixture.events.try_recv() {
            collect_follow_events(&frame, &mut follow_events);
        } else {
            std::thread::sleep(Duration::from_millis(25));
        }
    }
    fixture
        .transport
        .cancel_command(3)
        .expect("cancel in-flight /compact");
    let cancel_result = await_command(&mut fixture, &mut follow_events, 3);
    let _ = fs::remove_file(&summary_hold);
    match cancel_result {
        Err(ref err) if err.is_cancelled() => {}
        Ok(CommandExecuteResponse::Matched {
            result: CommandExecuteOutcome::Error { ref text },
            ..
        }) if text.contains("cancelled") => {}
        other => panic!("expected cancelled outcome for /compact, got {other:?}"),
    }
    await_follow_predicate(
        &mut fixture,
        &mut follow_events,
        "cancelled compaction/end",
        &|evs| {
            evs.iter().any(|ev| {
                ev.get("type").and_then(Value::as_str) == Some("compaction/end")
                    && ev.pointer("/data/error").is_some()
            })
        },
    );
    // `compaction/end` is emitted before dsh finishes `sessions.flush()` and
    // transitions `runMaintenance` back to `idle`; wait for `idle` before the next `/compact`.
    let async_runtime = tokio::runtime::Runtime::new().expect("create async probe runtime");
    let probe_client = async_runtime.block_on(async {
        let client = project_client
            .connect_client()
            .await
            .expect("connect compaction probe client");
        client
            .wait(&session_id, WAIT)
            .await
            .expect("wait for idle after cancelled /compact");
        client
    });

    // 5. Real manual `/compact` #1 succeeds cleanly with sourceCommandId linking.
    fixture
        .transport
        .execute_command(4, "/compact", Vec::new())
        .expect("enqueue first real /compact");
    let (cmd1_id, summary_seq_1) =
        match await_command(&mut fixture, &mut follow_events, 4).expect("first real /compact ok") {
            CommandExecuteResponse::Matched {
                command_id,
                result:
                    CommandExecuteOutcome::Success {
                        text: Some(text),
                        source_event_seq: Some(summary_seq),
                    },
            } => {
                assert!(text.starts_with("Compacted "), "unexpected text: {text:?}");
                (command_id, summary_seq)
            }
            other => panic!("expected Matched Success for first real /compact, got {other:?}"),
        };
    await_follow_predicate(
        &mut fixture,
        &mut follow_events,
        "first compaction lifecycle events",
        &|evs| {
            evs.iter().any(|ev| {
                ev.get("type").and_then(Value::as_str) == Some("compaction/end")
                    && ev.pointer("/data/sourceCommandId").and_then(Value::as_str)
                        == Some(cmd1_id.as_str())
                    && ev.pointer("/data/error").is_none()
            })
        },
    );
    assert!(follow_events.iter().any(|ev| {
        ev.get("type").and_then(Value::as_str) == Some("compaction/summary")
            && ev.get("seq").and_then(Value::as_i64) == Some(summary_seq_1)
            && ev.pointer("/data/sourceCommandId").and_then(Value::as_str) == Some(cmd1_id.as_str())
    }));
    assert!(follow_events.iter().any(|ev| {
        ev.get("type").and_then(Value::as_str) == Some("user/message")
            && ev.pointer("/data/source/kind").and_then(Value::as_str) == Some("compact-checkpoint")
            && ev
                .pointer("/data/source/sourceCommandId")
                .and_then(Value::as_str)
                == Some(cmd1_id.as_str())
    }));

    // 6. Run Turn 3 (large prompt) + Turn 4 so Turn 4's pre-step compaction replaces
    //    `[checkpoint1, asst2]` with `surfaceOp.startSeq > surfaceOp.endSeq`, then run
    //    a second manual `/compact` on top.
    let pressure_payload = "context-segment ".repeat(6_500);
    fixture
        .transport
        .prompt_with_mode(
            "turn-3",
            format!("TRANSPORT_TURN_3\n{pressure_payload}"),
            PromptMode::Queue,
        )
        .expect("enqueue turn 3");
    await_follow_predicate(&mut fixture, &mut follow_events, "turn 3 end", &|evs| {
        evs.iter()
            .filter(|ev| ev.get("type").and_then(Value::as_str) == Some("turn/end"))
            .count()
            >= 3
    });
    fixture
        .transport
        .prompt_with_mode(
            "turn-4",
            format!("TRANSPORT_TURN_4\n{turn_filler}"),
            PromptMode::Queue,
        )
        .expect("enqueue turn 4");
    await_follow_predicate(&mut fixture, &mut follow_events, "turn 4 end", &|evs| {
        evs.iter()
            .filter(|ev| ev.get("type").and_then(Value::as_str) == Some("turn/end"))
            .count()
            >= 4
    });

    fixture
        .transport
        .execute_command(5, "/compact", Vec::new())
        .expect("enqueue second real /compact");
    let cmd2_id = match await_command(&mut fixture, &mut follow_events, 5)
        .expect("second real /compact ok")
    {
        CommandExecuteResponse::Matched {
            command_id,
            result:
                CommandExecuteOutcome::Success {
                    text: Some(text),
                    source_event_seq: Some(_),
                },
        } => {
            assert!(text.starts_with("Compacted "), "unexpected text: {text:?}");
            command_id
        }
        other => panic!("expected Matched Success for second real /compact, got {other:?}"),
    };
    await_follow_predicate(
        &mut fixture,
        &mut follow_events,
        "second compaction/end",
        &|evs| {
            evs.iter().any(|ev| {
                ev.get("type").and_then(Value::as_str) == Some("compaction/end")
                    && ev.pointer("/data/sourceCommandId").and_then(Value::as_str)
                        == Some(cmd2_id.as_str())
                    && ev.pointer("/data/error").is_none()
            })
        },
    );
    assert!(
        follow_events.iter().any(|ev| {
            ev.get("type").and_then(Value::as_str) == Some("user/message")
                && ev.pointer("/data/source/kind").and_then(Value::as_str)
                    == Some("compact-checkpoint")
                && ev
                    .pointer("/surfaceOp/startSeq")
                    .and_then(Value::as_i64)
                    .zip(ev.pointer("/surfaceOp/endSeq").and_then(Value::as_i64))
                    .is_some_and(|(start_seq, end_seq)| start_seq > end_seq)
        }),
        "expected a durable compact-checkpoint with surfaceOp.startSeq > surfaceOp.endSeq"
    );

    // 7. Paginate from the probe DshClient with `follow_with_limit(1)` + `session_page` (`session/events`)
    //    and verify contiguous recovery of full pre-compaction history and compaction records.
    async_runtime.block_on(async {
        let mut follow = probe_client
            .follow_with_limit(&session_id, 1)
            .await
            .expect("open limited follow stream");
        let snapshot_frame = loop {
            let frame = tokio::time::timeout(WAIT, follow.next())
                .await
                .expect("snapshot within deadline")
                .expect("follow frame ok")
                .expect("follow stream open");
            if frame.get("type").and_then(Value::as_str) == Some("snapshot") {
                break frame;
            }
        };
        assert_eq!(snapshot_frame["hasMore"], true);
        let mut journal = SessionJournal::new(&session_id);
        let mut history = journal
            .apply(&snapshot_frame)
            .expect("apply limited snapshot")
            .into_events();
        let cursor = journal.cursor().expect("cursor");
        while journal.has_more() {
            let before = journal.window_start();
            let page = probe_client
                .session_page(&session_id, cursor, before)
                .await
                .expect("fetch older session_page");
            let older = journal.prepend_page(&page).expect("prepend older page");
            history.splice(0..0, older);
        }
        assert_eq!(
            history
                .iter()
                .map(|ev| ev["seq"].as_i64().expect("seq"))
                .collect::<Vec<_>>(),
            (0..=cursor).collect::<Vec<_>>()
        );
        assert!(history.iter().any(|ev| {
            ev.get("type").and_then(Value::as_str) == Some("user/message")
                && ev
                    .pointer("/data/content/0/text")
                    .and_then(Value::as_str)
                    .is_some_and(|text| text.contains("TURN_1"))
        }));
        assert!(history.iter().any(|ev| {
            ev.get("type").and_then(Value::as_str) == Some("user/message")
                && ev
                    .pointer("/data/content/0/text")
                    .and_then(Value::as_str)
                    .is_some_and(|text| text.contains("TRANSPORT_TURN_2"))
        }));
        assert!(history.iter().any(|ev| {
            ev.get("type").and_then(Value::as_str) == Some("compaction/summary")
                && ev.pointer("/data/sourceCommandId").and_then(Value::as_str)
                    == Some(cmd1_id.as_str())
        }));
        assert!(history.iter().any(|ev| {
            ev.get("type").and_then(Value::as_str) == Some("compaction/summary")
                && ev.pointer("/data/sourceCommandId").and_then(Value::as_str)
                    == Some(cmd2_id.as_str())
        }));
        follow.cancel();
        probe_client
            .close()
            .await
            .expect("close compaction probe client");
    });

    drop(fixture.events);
    fixture.transport.close_and_join();
    fixture
        .local
        .shutdown()
        .expect("stop compaction transport test Host");
}

// Valid 1x1 RGBA PNG (70 bytes).
const TINY_PNG_BYTES: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78, 0xDA, 0x63, 0x64, 0xF8, 0xCF, 0x50,
    0x0F, 0x00, 0x03, 0x86, 0x01, 0x80, 0x5A, 0x34, 0x7D, 0x6B, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
    0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
];

const ATTACHMENT_TRANSPORT_FIXTURE_JS: &str = r#"const provider = "metis-attach-fixture";
const model = {
  id: "metis-attach-vision",
  name: "Metis Attachment Vision Fixture",
  inputModalities: ["text", "image"],
};

class AttachmentFixtureAdapter {
  providerInfo(id) {
    return { id, name: "Metis Attachment Fixture" };
  }

  providerRetryPolicy() {
    return undefined;
  }

  imageRequestPricing() {
    return undefined;
  }

  imageRequestTarget(_provider, _model, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes };
  }

  async listModels(providerId) {
    return [{ provider: providerId, ...model }];
  }

  async resolveModel(providerId, modelId, signal) {
    signal?.throwIfAborted();
    if (modelId !== model.id) throw new Error(`Unknown fixture model: ${modelId}`);
    return {
      provider: providerId,
      ...model,
      context: { contextWindow: 128_000 },
    };
  }

  async prepareCall(providerId, modelId, signal) {
    return {
      model: await this.resolveModel(providerId, modelId, signal),
      stream: (options) => this.stream(options),
    };
  }

  async *stream(options) {
    const { signal } = options;
    signal?.throwIfAborted();
    if (options.purpose !== undefined) {
      yield { type: "finish", reason: { kind: "stop" } };
      return;
    }
    const text = "Attachment fixture acknowledged.";
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text };
    yield { type: "block-end", index: 0, block: { type: "text", text } };
    yield { type: "usage", usage: { inputTokens: 16, outputTokens: 6, totalTokens: 22 } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

export const inject = ["llm"];

export function apply(ctx) {
  ctx.llm.registerAdapter([provider], new AttachmentFixtureAdapter());
}
"#;

fn start_attachment_fixture_transport(directory: TestDirectory) -> TransportFixture {
    let mut runtime = runtime_config(&directory, real_dsh_entrypoint());
    fs::create_dir_all(&runtime.home).expect("create attachment fixture DSH_HOME");
    let fixture_js = directory.write(
        "attachment-transport-fixture.mjs",
        ATTACHMENT_TRANSPORT_FIXTURE_JS,
    );
    let patch = json!([
        { "id": "llm-deepseek", "disabled": true },
        { "id": "llm-deepseek-account", "disabled": true },
        { "id": "llm-pi-ai", "disabled": true },
        { "id": "session-title-llm", "disabled": true },
        { "id": "agent-default-model", "config": {
            "provider": "metis-attach-fixture", "model": "metis-attach-vision"
        } },
        { "insert": [{ "id": "metis-test-attachment-model", "name": fixture_js }] }
    ]);
    fs::write(runtime.home.join("cordis.patch.yml"), patch.to_string())
        .expect("write attachment fixture cordis.patch.yml");
    runtime.startup_timeout = WAIT;

    let local = LocalSession::start(
        &DshSupervisor::system(),
        &LocalSessionConfig::local_path(
            runtime,
            &directory.path,
            DshClientConfig::default(),
            UNIX_EPOCH,
        )
        .expect("UTF-8 test directory"),
    )
    .expect("prepare local attachment fixture Session");
    let mut transport = local.spawn_transport().expect("initial session transport");
    let events = transport.take_events().expect("take transport events");
    TransportFixture {
        _directory: directory,
        local,
        transport,
        events,
    }
}

#[test]
#[allow(clippy::too_many_lines)] // End-to-end real-Host attachment scenario: imageLimits, fileReferences/list, binary uploads, multipart prompts, durable blocks, image readback, and slash-command attachments.
fn real_host_attachment_upload_prompt_readback_limits_and_file_references() {
    let directory = TestDirectory::new("attachment-transport");
    let nested_dir = directory.path.join("src/nested");
    fs::create_dir_all(&nested_dir).expect("create workspace nested dir");
    fs::write(nested_dir.join("guide.txt"), "workspace reference guide\n")
        .expect("write workspace guide.txt");
    let upload_source_path = directory.write("upload-source.txt", "uploaded file payload\n");

    let mut fixture = start_attachment_fixture_transport(directory);
    let session_id = fixture
        .local
        .session_id()
        .expect("initial session")
        .to_owned();
    let project_client = fixture.local.project_client();

    expect_connected(&mut fixture);

    // 1. Wait for both opening follow snapshot and synced ProjectionsSnapshot with imageLimits.
    let mut saw_snapshot = false;
    let mut image_limits = None;
    let init_deadline = Instant::now() + WAIT;
    while !saw_snapshot || image_limits.is_none() {
        assert!(
            Instant::now() < init_deadline,
            "timed out waiting for snapshot and imageLimits projection"
        );
        match next_event(
            &mut fixture.events,
            fixture.transport.wake(),
            "opening snapshot and ProjectionsSnapshot",
        ) {
            TransportEvent::FollowFrame(frame)
                if frame.get("type").and_then(Value::as_str) == Some("snapshot") =>
            {
                saw_snapshot = true;
            }
            TransportEvent::ProjectionsSnapshot(projections) => {
                image_limits = projections
                    .image_limits()
                    .expect("parse real Host imageLimits projection");
            }
            TransportEvent::Closed { reason } => {
                panic!("transport closed during attachment setup: {reason:?}");
            }
            _ => {}
        }
    }
    let limits = image_limits.expect("real Host must project imageLimits");
    assert!(
        limits.media_types.iter().any(|media| media == "image/png"),
        "expected image/png in imageLimits: {limits:?}"
    );
    assert!(limits.max_image_bytes > 0);
    assert!(limits.max_images_per_message > 0);
    assert!(limits.max_message_image_bytes >= limits.max_image_bytes);
    assert!(limits.max_image_pixels > 0);
    assert!(limits.max_image_dimension > 0);

    let async_runtime = tokio::runtime::Runtime::new().expect("create async test runtime");

    // 2. Query `fileReferences/list` via LocalProjectClient and verify real file + directory.
    let references = async_runtime
        .block_on(project_client.list_file_references(&session_id, "src"))
        .expect("list_file_references against real Host");
    assert!(
        references
            .iter()
            .any(|candidate| candidate.kind == FileReferenceKind::Directory
                && (candidate.path == "src" || candidate.path == "src/nested")),
        "expected directory candidate under src, got {references:?}"
    );
    assert!(
        references
            .iter()
            .any(|candidate| candidate.kind == FileReferenceKind::File
                && candidate.path == "src/nested/guide.txt"),
        "expected src/nested/guide.txt file candidate, got {references:?}"
    );

    // 3. Reject unsupported image MIME types with typed AttachmentErrorReason on HostConfigError.
    let unsupported_err = async_runtime
        .block_on(project_client.upload_file_bytes(
            &session_id,
            Some("bad.svg"),
            Some("image/svg+xml"),
            b"<svg/>".to_vec(),
        ))
        .expect_err("image/svg+xml must be rejected by real Host");
    assert_eq!(
        unsupported_err.attachment_error_reason(),
        Some(AttachmentErrorReason::UnsupportedImageType),
        "unexpected upload error: {unsupported_err:?}"
    );

    // 4. Upload a local file by path, submit a multipart prompt, and verify durable `user/message` `file` block.
    let uploaded_file = async_runtime
        .block_on(project_client.upload_file_path(&session_id, &upload_source_path, None, None))
        .expect("upload_file_path against real Host");
    let UploadedAttachment::File(file_receipt) = uploaded_file else {
        panic!("expected File receipt for plain file upload, got {uploaded_file:?}");
    };
    assert_eq!(file_receipt.file.name, "upload-source.txt");
    assert_eq!(
        file_receipt.file.bytes,
        u64::try_from("uploaded file payload\n".len()).expect("len fits u64")
    );

    fixture
        .transport
        .prompt_parts_with_mode(
            "attach-file-prompt-1",
            vec![
                PromptPart::Text("Inspect uploaded file".to_owned()),
                PromptPart::File {
                    receipt_id: file_receipt.receipt_id.clone(),
                },
            ],
            PromptMode::Queue,
        )
        .expect("enqueue file multipart prompt");

    let mut file_prompt_accepted = false;
    let mut durable_file_ref = None;
    let mut follow_events: Vec<Value> = Vec::new();
    let file_turn_deadline = Instant::now() + WAIT;
    while !file_prompt_accepted || durable_file_ref.is_none() {
        assert!(
            Instant::now() < file_turn_deadline,
            "timed out waiting for file prompt acceptance and durable user/message file block"
        );
        match next_event(
            &mut fixture.events,
            fixture.transport.wake(),
            "file prompt acceptance and durable file block",
        ) {
            TransportEvent::PromptAccepted { request_id }
                if request_id == "attach-file-prompt-1" =>
            {
                file_prompt_accepted = true;
            }
            TransportEvent::CommandFailed {
                operation,
                error,
                request_id,
            } => {
                panic!("{operation} ({request_id:?}) failed during file prompt: {error}");
            }
            TransportEvent::FollowFrame(frame) => {
                let start_idx = follow_events.len();
                collect_follow_events(&frame, &mut follow_events);
                for ev in &follow_events[start_idx..] {
                    if ev.get("type").and_then(Value::as_str) != Some("user/message") {
                        continue;
                    }
                    if let Some(parts) = ev.pointer("/data/content").and_then(Value::as_array) {
                        for part in parts {
                            if part.get("type").and_then(Value::as_str) == Some("file") {
                                let attachment = part
                                    .get("attachment")
                                    .expect("durable file attachment object");
                                let parsed = parse_file_attachment_ref(attachment)
                                    .expect("parse durable file block");
                                if parsed.attachment_id == file_receipt.file.attachment_id {
                                    durable_file_ref = Some(parsed);
                                }
                            }
                        }
                    }
                }
            }
            TransportEvent::Closed { reason } => {
                panic!("transport closed during file prompt: {reason:?}");
            }
            _ => {}
        }
    }
    assert_eq!(
        durable_file_ref.expect("durable file ref"),
        file_receipt.file
    );

    // 5. Upload a valid 1x1 PNG, submit it in a multipart prompt, and verify `session/attachment` readback.
    let uploaded_image = async_runtime
        .block_on(project_client.upload_file_bytes(
            &session_id,
            Some("pixel.png"),
            Some("image/png"),
            TINY_PNG_BYTES.to_vec(),
        ))
        .expect("upload PNG via upload_file_bytes");
    let UploadedAttachment::Image(image_receipt) = uploaded_image else {
        panic!("expected Image receipt for PNG upload, got {uploaded_image:?}");
    };
    assert_eq!(image_receipt.image.media_type, "image/png");
    assert_eq!(image_receipt.image.width, 1);
    assert_eq!(image_receipt.image.height, 1);
    assert_eq!(image_receipt.image.name.as_deref(), Some("pixel.png"));

    fixture
        .transport
        .prompt_parts_with_mode(
            "attach-image-prompt-2",
            vec![
                PromptPart::Text("Inspect uploaded PNG".to_owned()),
                PromptPart::File {
                    receipt_id: image_receipt.receipt_id.clone(),
                },
            ],
            PromptMode::Queue,
        )
        .expect("enqueue image multipart prompt");

    let mut image_prompt_accepted = false;
    let mut durable_image_ref = None;
    let image_turn_deadline = Instant::now() + WAIT;
    while !image_prompt_accepted || durable_image_ref.is_none() {
        assert!(
            Instant::now() < image_turn_deadline,
            "timed out waiting for image prompt acceptance and durable user/message image block"
        );
        match next_event(
            &mut fixture.events,
            fixture.transport.wake(),
            "image prompt acceptance and durable image block",
        ) {
            TransportEvent::PromptAccepted { request_id }
                if request_id == "attach-image-prompt-2" =>
            {
                image_prompt_accepted = true;
            }
            TransportEvent::CommandFailed {
                operation,
                error,
                request_id,
            } => {
                panic!("{operation} ({request_id:?}) failed during image prompt: {error}");
            }
            TransportEvent::FollowFrame(frame) => {
                let start_idx = follow_events.len();
                collect_follow_events(&frame, &mut follow_events);
                for ev in &follow_events[start_idx..] {
                    if ev.get("type").and_then(Value::as_str) != Some("user/message") {
                        continue;
                    }
                    if let Some(parts) = ev.pointer("/data/content").and_then(Value::as_array) {
                        for part in parts {
                            if part.get("type").and_then(Value::as_str) == Some("image") {
                                let attachment = part
                                    .get("attachment")
                                    .expect("durable image attachment object");
                                let parsed = parse_image_attachment_ref(attachment)
                                    .expect("parse durable image block");
                                if parsed.attachment_id == image_receipt.image.attachment_id {
                                    durable_image_ref = Some(parsed);
                                }
                            }
                        }
                    }
                }
            }
            TransportEvent::Closed { reason } => {
                panic!("transport closed during image prompt: {reason:?}");
            }
            _ => {}
        }
    }
    let durable_image_ref = durable_image_ref.expect("durable image ref");
    let readback = async_runtime
        .block_on(project_client.session_attachment(&session_id, &durable_image_ref))
        .expect("session_attachment readback for stored PNG");
    assert_eq!(readback.attachment, durable_image_ref);
    assert_eq!(
        u64::try_from(readback.bytes.len()).expect("len fits u64"),
        durable_image_ref.bytes
    );
    assert!(
        readback.bytes.starts_with(&TINY_PNG_BYTES[..8]),
        "expected decoded PNG header bytes, got {:?}",
        &readback.bytes[..readback.bytes.len().min(8)]
    );

    // 6. Verify `commands/execute` with `submittedAttachments`: accepted on `/goal`, rejected on `/compact`.
    let goal_upload = async_runtime
        .block_on(project_client.upload_file_bytes(
            &session_id,
            Some("goal-spec.md"),
            None,
            b"Goal specification attachment\n".to_vec(),
        ))
        .expect("upload /goal attachment");
    let compact_upload = async_runtime
        .block_on(project_client.upload_file_bytes(
            &session_id,
            Some("compact-rejected.txt"),
            None,
            b"Should be rejected on /compact\n".to_vec(),
        ))
        .expect("upload /compact attachment");

    fixture
        .transport
        .execute_command(
            101,
            "/goal review attached spec",
            vec![CommandSubmitAttachment::File {
                receipt_id: goal_upload.receipt_id().to_owned(),
            }],
        )
        .expect("enqueue /goal with attachment");
    fixture
        .transport
        .execute_command(
            102,
            "/compact",
            vec![CommandSubmitAttachment::File {
                receipt_id: compact_upload.receipt_id().to_owned(),
            }],
        )
        .expect("enqueue /compact with attachment");

    let mut goal_result = None;
    let mut compact_result = None;
    let cmd_deadline = Instant::now() + WAIT;
    while goal_result.is_none() || compact_result.is_none() {
        assert!(
            Instant::now() < cmd_deadline,
            "timed out waiting for /goal and /compact attachment command results"
        );
        match next_event(
            &mut fixture.events,
            fixture.transport.wake(),
            "slash command attachment results",
        ) {
            TransportEvent::CommandExecuted {
                request_id: 101,
                result,
                ..
            } => {
                goal_result = Some(result);
            }
            TransportEvent::CommandExecuted {
                request_id: 102,
                result,
                ..
            } => {
                compact_result = Some(result);
            }
            TransportEvent::Closed { reason } => {
                panic!("transport closed during slash command attachment check: {reason:?}");
            }
            _ => {}
        }
    }
    match goal_result.expect("/goal result").expect("/goal RPC ok") {
        CommandExecuteResponse::Matched {
            command_id,
            result: CommandExecuteOutcome::Success { .. },
        } => {
            assert_ne!(command_id, "");
        }
        other => panic!("expected /goal with attachment to succeed, got {other:?}"),
    }
    match compact_result.expect("/compact result") {
        Ok(CommandExecuteResponse::Matched {
            result: CommandExecuteOutcome::Error { text },
            ..
        }) => {
            assert_ne!(text, "");
        }
        Err(ClientError::Remote { code, .. }) => {
            assert_ne!(code, "");
        }
        other => panic!("expected /compact with attachment to be rejected, got {other:?}"),
    }

    drop(fixture.events);
    fixture.transport.close_and_join();
    fixture
        .local
        .shutdown()
        .expect("stop attachment transport test Host");
}

#[test]
#[allow(clippy::too_many_lines)]
fn real_host_diff_budget_fallback_per_file_diff_untracked_and_project_read_preview() {
    const LIMIT_BYTES: u64 = 524_288;
    const LIMIT_BYTES_USIZE: usize = 524_288;

    let host_dir = TestDirectory::new("diff-budget-host");
    let repo_dir = TestDirectory::new("diff-budget-repo");
    let git = |args: &[&str]| {
        let output = Command::new("git")
            .args(["--no-pager", "--no-optional-locks"])
            .args(args)
            .current_dir(&repo_dir.path)
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .expect("run Git fixture command");
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    git(&["init", "--quiet"]);
    git(&["config", "user.name", "Metis Diff Budget Test"]);
    git(&["config", "user.email", "metis@example.invalid"]);
    fs::write(
        repo_dir.path.join("small.rs"),
        "fn main() {\n    println!(\"v1\");\n}\n",
    )
    .expect("write initial small.rs");
    fs::write(repo_dir.path.join("huge.txt"), "seed\n").expect("write initial huge.txt");
    git(&["add", "small.rs", "huge.txt"]);
    git(&["commit", "--quiet", "-m", "initial"]);

    // 1. Small modified tracked file.
    fs::write(
        repo_dir.path.join("small.rs"),
        "fn main() {\n    println!(\"v2\");\n}\n",
    )
    .expect("modify small.rs");
    // 2. Oversized modified tracked file (> 512 KiB) blowing whole-repo git/diff budget.
    let huge_tracked_line = "tracked-0123456789abcdef0123456789abcdef0123456789abcdef0123456\n";
    let huge_tracked_body = huge_tracked_line.repeat(10_000);
    assert!(huge_tracked_body.len() > LIMIT_BYTES_USIZE);
    fs::write(repo_dir.path.join("huge.txt"), &huge_tracked_body).expect("modify huge.txt");
    // 3. Small untracked text file.
    fs::write(
        repo_dir.path.join("new_note.md"),
        "# New Note\nHello from untracked file\n",
    )
    .expect("write new_note.md");
    // 4. Oversized untracked text file (> 512 KiB).
    let huge_untracked_line = "untracked-0123456789abcdef0123456789abcdef0123456789abcdef01234\n";
    let huge_untracked_body = huge_untracked_line.repeat(10_000);
    assert!(huge_untracked_body.len() > LIMIT_BYTES_USIZE);
    fs::write(
        repo_dir.path.join("big_untracked.txt"),
        &huge_untracked_body,
    )
    .expect("write big_untracked.txt");
    // 5. Untracked binary file with NUL bytes.
    let binary_payload = vec![0x89, b'P', b'N', b'G', 0x00, 0x01, 0x02, 0x03, 0x00, 0xff];
    fs::write(repo_dir.path.join("blob.bin"), &binary_payload).expect("write blob.bin");

    let mut local = LocalSession::start(
        &DshSupervisor::system(),
        &LocalSessionConfig::local_path(
            runtime_config(&host_dir, real_dsh_entrypoint()),
            &repo_dir.path,
            DshClientConfig::default(),
            UNIX_EPOCH,
        )
        .expect("UTF-8 repo path"),
    )
    .expect("prepare real Host session for diff budget test");
    let project_id = local.project().expect("initial project").project_id.clone();
    let project_client = local.project_client();
    let async_runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build async runtime");

    async_runtime.block_on(async {
        let client = project_client
            .connect_client()
            .await
            .expect("connect direct DshClient");

        // 1. Whole-repo git/diff returns structured git/budget-exceeded (512 KiB limit).
        let whole_diff_err = client
            .git_diff(&project_id)
            .await
            .expect_err("whole-repo git/diff should exceed 512 KiB budget");
        let diff_budget = whole_diff_err
            .text_budget_error()
            .expect("whole-repo git/diff must parse as TextBudgetError");
        assert_eq!(diff_budget.limit_bytes, LIMIT_BYTES);
        assert_eq!(diff_budget.operation.as_deref(), Some("diff"));

        // 2. workspace_diff_overview degrades cleanly to BudgetFallback with all 5 status entries.
        let overview = project_client
            .workspace_diff_overview(&project_id)
            .await
            .expect("workspace_diff_overview should succeed via BudgetFallback");
        assert!(
            matches!(
                overview.mode,
                WorkspaceDiffMode::BudgetFallback {
                    limit_bytes: LIMIT_BYTES,
                    ..
                }
            ),
            "expected BudgetFallback with 512 KiB limit, got {:?}",
            overview.mode
        );
        let find_entry = |path: &str| {
            overview
                .entries
                .iter()
                .find(|entry| entry.path == path)
                .unwrap_or_else(|| {
                    panic!(
                        "missing {path:?} in workspace_diff_overview entries: {:?}",
                        overview.entries
                    )
                })
        };
        assert!(!find_entry("small.rs").is_untracked());
        assert!(!find_entry("huge.txt").is_untracked());
        assert!(find_entry("new_note.md").is_untracked());
        assert!(find_entry("big_untracked.txt").is_untracked());
        assert!(find_entry("blob.bin").is_untracked());

        // 3. Per-file diff on small modified tracked file is full and untruncated.
        let small_diff = project_client
            .git_diff_file(&project_id, "small.rs", true)
            .await
            .expect("per-file diff for small.rs");
        assert!(!small_diff.truncated);
        assert!(!small_diff.binary);
        assert!(!small_diff.untracked);
        assert!(
            small_diff
                .patch
                .contains("diff --git a/small.rs b/small.rs")
        );
        assert!(
            small_diff.patch.contains("-\t") || small_diff.patch.contains("-    println!(\"v1\")")
        );
        assert!(small_diff.patch.contains("+    println!(\"v2\")"));

        // 4. Per-file diff on huge tracked file returns valid UTF-8 truncated patch within limit.
        let huge_diff = project_client
            .git_diff_file(&project_id, "huge.txt", true)
            .await
            .expect("truncated per-file diff for huge.txt");
        assert!(huge_diff.truncated);
        assert!(!huge_diff.binary);
        assert!(!huge_diff.untracked);
        assert!(huge_diff.patch.len() <= LIMIT_BYTES_USIZE);
        assert!(huge_diff.patch.contains("diff --git a/huge.txt b/huge.txt"));
        assert_eq!(huge_diff.limit_bytes, Some(LIMIT_BYTES));

        // 5. Per-file diff on small untracked file synthesizes valid unified new-file patch.
        let untracked_small = project_client
            .git_diff_file(&project_id, "new_note.md", true)
            .await
            .expect("synthesized diff for new_note.md");
        assert!(untracked_small.untracked);
        assert!(!untracked_small.truncated);
        assert!(!untracked_small.binary);
        assert!(untracked_small.patch.contains("--- /dev/null"));
        assert!(untracked_small.patch.contains("+++ b/new_note.md"));
        assert!(untracked_small.patch.contains("+# New Note"));
        assert!(untracked_small.patch.contains("+Hello from untracked file"));

        // 6. Per-file diff on huge untracked file returns truncated new-file patch.
        let untracked_large = project_client
            .git_diff_file(&project_id, "big_untracked.txt", true)
            .await
            .expect("truncated diff for big_untracked.txt");
        assert!(untracked_large.untracked);
        assert!(untracked_large.truncated);
        assert!(!untracked_large.binary);
        assert!(untracked_large.patch.len() <= LIMIT_BYTES_USIZE);
        assert!(untracked_large.patch.contains("+++ b/big_untracked.txt"));
        assert_eq!(untracked_large.limit_bytes, Some(LIMIT_BYTES));

        // 7. Per-file diff on untracked binary file returns binary metadata and empty patch.
        let untracked_binary = project_client
            .git_diff_file(&project_id, "blob.bin", true)
            .await
            .expect("binary diff metadata for blob.bin");
        assert!(untracked_binary.binary);
        assert!(untracked_binary.untracked);
        assert_eq!(untracked_binary.patch, "");
        assert_eq!(
            untracked_binary.total_bytes,
            Some(u64::try_from(binary_payload.len()).expect("len fits u64"))
        );

        // 8. Unbounded project/read on >512 KiB file returns text_budget_error; preview succeeds.
        let read_err = client
            .read_project_file(&project_id, "huge.txt")
            .await
            .expect_err("unbounded read_project_file should exceed budget");
        let read_budget = read_err
            .text_budget_error()
            .expect("read_project_file overflow must parse as TextBudgetError");
        assert_eq!(read_budget.limit_bytes, LIMIT_BYTES);
        assert_eq!(read_budget.path.as_deref(), Some("huge.txt"));
        assert!(
            read_budget
                .actual_bytes
                .is_some_and(|actual| actual > LIMIT_BYTES)
        );

        let preview = project_client
            .read_project_file_preview(&project_id, "huge.txt", Some(4096))
            .await
            .expect("bounded project/read preview");
        assert!(preview.truncated);
        assert!(!preview.binary);
        assert_eq!(preview.limit_bytes, 4096);
        assert!(preview.total_bytes > LIMIT_BYTES);
        assert!(preview.content.len() <= 4096);
        assert!(preview.content.starts_with(huge_tracked_line));

        let _ = client.close().await;
    });

    local
        .shutdown()
        .expect("stop diff budget integration test Host");
}
